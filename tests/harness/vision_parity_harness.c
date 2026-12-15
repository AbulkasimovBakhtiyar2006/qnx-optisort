/*
 * Test harness for qnx/src/vision.c (parity test against web/js/cv_pipeline.js).
 *
 * vision.c is #included, not linked, so the harness can call its static segment_and_classify()
 * and run_gate() directly and read ALL blobs (the VISION event only reports the first 6).
 * Everything the controller normally provides (clock, link, scheduler, GPIO, dataset dump) is stubbed.
 *
 * Input file (little endian):  u32 nframes, then per frame
 *     u8 live, u8 gate, u16 0, u32 seq, 160*100*4 bytes RGBA
 * Output: one JSON line per frame (see the printf calls).
 *
 * Build:  cc -I qnx/src tests/harness/vision_parity_harness.c -lpthread -lm
 */
#include "vision.c" /* must stay first: it defines _POSIX_C_SOURCE */

static const belt_geometry_t kGeo = {
    .belt_speed_m_s = 2.4,
    .nozzle_x_m = {0.0, 0.15, 0.68, 1.21},
    .cam_left_x_m = -1.10,
    .cam_span_x_m = 0.80,
    .gate_px = 98.0,
    .sensor_x_m = -0.61,
};

#define MAX_CAP 64
typedef struct {
    int      item_id, nozzle;
    char     material[24];
    uint64_t target_ns;
    char     origin[24];
} sched_rec_t;

static sched_rec_t g_sched[MAX_CAP];
static int         g_nsched = 0;
static char        g_event_lines[MAX_CAP][640];
static int         g_nevents = 0;
static char        g_vision_line[4096];

/* ---- stubs for everything vision.c expects from the rest of the controller ---- */
uint64_t monotonic_ns(void) { return 5000000000ULL; }
void optisort_name_thread(const char *name) { (void)name; }
void optisort_set_prio(int policy, int prio) { (void)policy; (void)prio; }
void belt_geometry_get(belt_geometry_t *out) { *out = kGeo; }
void hw_servo_point(int nozzle) { (void)nozzle; }

void send_json_line(const char *line) {
    if (strstr(line, "\"event\":\"VISION\"")) {
        snprintf(g_vision_line, sizeof(g_vision_line), "%s", line);
    } else if (strstr(line, "\"event\":\"SORT_SCHEDULED\"")) {
        if (g_nevents < MAX_CAP) snprintf(g_event_lines[g_nevents++], sizeof(g_event_lines[0]), "%s", line);
    }
}

int schedule_sort_abs(int item_id, const char *material, int nozzle, uint64_t target_ns, const char *origin) {
    if (g_nsched < MAX_CAP) {
        sched_rec_t *r = &g_sched[g_nsched++];
        r->item_id = item_id;
        r->nozzle = nozzle;
        snprintf(r->material, sizeof(r->material), "%s", material);
        r->target_ns = target_ns;
        snprintf(r->origin, sizeof(r->origin), "%s", origin ? origin : "");
    }
    return 0;
}

bool frame_dump_begin(uint32_t seq, int num_blobs) { (void)seq; (void)num_blobs; return false; }
void frame_dump_full(const uint8_t *rgba, int w, int h, uint32_t seq) { (void)rgba; (void)w; (void)h; (void)seq; }
void frame_dump_blob(const uint8_t *rgba, int w, int h, int x0, int y0, int x1, int y1,
                     const char *material, uint32_t seq, int idx) {
    (void)rgba; (void)w; (void)h; (void)x0; (void)y0; (void)x1; (void)y1; (void)material; (void)seq; (void)idx;
}
int frame_dump_status_json(char *buf, size_t n) { if (n) buf[0] = '\0'; return 0; }

static int count_substr(const char *s, const char *needle) {
    int n = 0;
    for (const char *p = s; (p = strstr(p, needle)) != NULL; p += strlen(needle)) n++;
    return n;
}

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: %s frames.bin\n", argv[0]); return 2; }
    FILE *f = fopen(argv[1], "rb");
    if (!f) { perror("open"); return 2; }
    uint32_t nframes;
    if (fread(&nframes, 4, 1, f) != 1) return 2;
    static uint8_t rgba[VISION_W * VISION_H * 4];

    vision_init();
    for (uint32_t fi = 0; fi < nframes; fi++) {
        uint8_t hdr[8];
        if (fread(hdr, 1, 8, f) != 8 || fread(rgba, 1, sizeof(rgba), f) != sizeof(rgba)) {
            fprintf(stderr, "short read at frame %u\n", fi);
            return 2;
        }
        uint32_t seq;
        memcpy(&seq, hdr + 4, 4);
        vision_frame_t meta;
        memset(&meta, 0, sizeof(meta));
        meta.live = hdr[0] != 0;
        meta.gate = hdr[1] != 0;
        meta.seq = seq;
        meta.ts_ns = 1000000000ULL + (uint64_t)fi * 75000000ULL;
        meta.source = "test";

        g_nsched = 0;
        g_nevents = 0;
        g_vision_line[0] = '\0';
        int nb = segment_and_classify(rgba, meta.live);
        if (meta.gate) run_gate(nb, &meta, meta.ts_ns + 1000000ULL);
        emit_vision_event(nb, &meta, "test", 0.0, 0.0);
        int reported = count_substr(g_vision_line, "\"cx\":");

        printf("{\"seq\":%u,\"nb\":%d,\"reported\":%d,\"blobs\":[", seq, nb, reported);
        for (int i = 0; i < nb; i++) {
            const blob_t *b = &g_blobs[i];
            printf("%s{\"cx\":%.17g,\"cy\":%.17g,\"x0\":%d,\"y0\":%d,\"x1\":%d,\"y1\":%d,\"area\":%d,"
                   "\"sat\":%.17g,\"spec\":%.17g,\"material\":\"%s\",\"nozzle\":%d,\"conf\":%.17g}",
                   i ? "," : "", b->cx, b->cy, b->x0, b->y0, b->x1, b->y1, b->area_px,
                   b->mean_sat, b->spec_ratio, b->material, b->nozzle, b->confidence);
        }
        printf("],\"triggers\":[");
        for (int i = 0; i < g_nsched; i++) {
            const sched_rec_t *r = &g_sched[i];
            /* measured X is recovered from the scheduled time: target = ts + dist/speed (dist = nozzle_x - x). */
            double dist = (double)(r->target_ns - meta.ts_ns) / 1e9 * kGeo.belt_speed_m_s;
            double measured_x = kGeo.nozzle_x_m[r->nozzle] - dist;
            int track_id = -1;
            double conf = -1.0;
            if (i < g_nevents) {
                const char *p = strstr(g_event_lines[i], "\"track_id\":");
                if (p) track_id = atoi(p + 11);
                p = strstr(g_event_lines[i], "\"confidence\":");
                if (p) conf = atof(p + 13);
            }
            printf("%s{\"item_id\":%d,\"track_id\":%d,\"material\":\"%s\",\"nozzle\":%d,"
                   "\"measured_x_m\":%.12g,\"conf\":%.17g,\"origin\":\"%s\"}",
                   i ? "," : "", r->item_id, track_id, r->material, r->nozzle, measured_x, conf, r->origin);
        }
        printf("]}\n");
    }
    fclose(f);
    return 0;
}
