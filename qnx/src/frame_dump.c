/*
 * QNX-OptiSort XR — dataset capture (see frame_dump.h).
 */
#define _POSIX_C_SOURCE 200809L

#include "frame_dump.h"

#include <ctype.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>

static const char *g_dir = NULL;
static unsigned    g_every = 5;
static unsigned    g_max = 2000;
static bool        g_full = false;
static unsigned    g_frames_with_blobs = 0;
static unsigned    g_written = 0;
static unsigned    g_failed = 0;

static const char *const k_classes[] = {"metal", "plastic", "hazard", "unknown", "frames"};

int frame_dump_parse_arg(int argc, char **argv, int i) {
    const char *a = argv[i];
    if (strcmp(a, "--dump-full") == 0) { g_full = true; return 1; }
    if (i + 1 >= argc) return 0;
    const char *v = argv[i + 1];
    if (strcmp(a, "--dump-dir") == 0)   { g_dir = v; return 2; }
    if (strcmp(a, "--dump-every") == 0) { long n = atol(v); g_every = n > 0 ? (unsigned)n : 1; return 2; }
    if (strcmp(a, "--dump-max") == 0)   { long n = atol(v); g_max = n > 0 ? (unsigned)n : 0; return 2; }
    return 0;
}

const char *frame_dump_usage(void) {
    return "          [--dump-dir DIR [--dump-every N] [--dump-max N] [--dump-full]]\n";
}

static int mkdir_p(const char *path) {
    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0775) != 0 && errno != EEXIST) return -1;
            *p = '/';
        }
    }
    return mkdir(tmp, 0775) != 0 && errno != EEXIST ? -1 : 0;
}

int frame_dump_init(void) {
    if (!g_dir) return 0;
    char path[512];
    for (size_t i = 0; i < sizeof(k_classes) / sizeof(k_classes[0]); i++) {
        snprintf(path, sizeof(path), "%s/%s", g_dir, k_classes[i]);
        if (mkdir_p(path) != 0) {
            fprintf(stderr, "[dump] cannot create %s: %s (dataset capture off)\n", path, strerror(errno));
            g_dir = NULL;
            return -1;
        }
    }
    printf("[dump] dataset capture -> %s (every %u frames with objects, max %u files%s)\n",
           g_dir, g_every, g_max, g_full ? ", full frames too" : "");
    return 0;
}

bool frame_dump_enabled(void) { return g_dir != NULL; }

bool frame_dump_begin(uint32_t seq, int num_blobs) {
    (void)seq;
    if (!g_dir || num_blobs <= 0 || g_written >= g_max) return false;
    return (g_frames_with_blobs++ % g_every) == 0;
}

static void write_ppm(const char *path, const uint8_t *rgba, int stride_px, int x0, int y0, int w, int h) {
    FILE *f = fopen(path, "wb");
    if (!f) {
        if (g_failed++ < 3) fprintf(stderr, "[dump] %s: %s\n", path, strerror(errno));
        return;
    }
    fprintf(f, "P6\n%d %d\n255\n", w, h);
    uint8_t row[3 * 1024];
    for (int y = 0; y < h; y++) {
        const uint8_t *src = rgba + ((size_t)(y0 + y) * (size_t)stride_px + (size_t)x0) * 4;
        for (int x = 0; x < w; x++) {
            row[x * 3 + 0] = src[x * 4 + 0];
            row[x * 3 + 1] = src[x * 4 + 1];
            row[x * 3 + 2] = src[x * 4 + 2];
        }
        fwrite(row, 3, (size_t)w, f);
    }
    if (fclose(f) == 0) g_written++;
    else g_failed++;
}

void frame_dump_full(const uint8_t *rgba, int w, int h, uint32_t seq) {
    if (!g_dir || !g_full || g_written >= g_max || w > 1024) return;
    char path[512];
    snprintf(path, sizeof(path), "%s/frames/f%08u.ppm", g_dir, (unsigned)seq);
    write_ppm(path, rgba, w, 0, 0, w, h);
}

void frame_dump_blob(const uint8_t *rgba, int w, int h, int x0, int y0, int x1, int y1,
                     const char *material, uint32_t seq, int idx) {
    if (!g_dir || g_written >= g_max) return;
    /* Same crop as tflite_classifier.cc: 15 % padding on each side, clamped to the frame. */
    int bw = x1 - x0 > 1 ? x1 - x0 : 1, bh = y1 - y0 > 1 ? y1 - y0 : 1;
    int px = bw * 15 / 100, py = bh * 15 / 100;
    int cx0 = x0 - px < 0 ? 0 : x0 - px, cy0 = y0 - py < 0 ? 0 : y0 - py;
    int cx1 = x1 + px > w ? w : x1 + px, cy1 = y1 + py > h ? h : y1 + py;
    if (cx1 - cx0 < 4 || cy1 - cy0 < 4 || cx1 - cx0 > 1024) return;

    char cls[16] = "unknown";
    if (material && *material) {
        char m[16];
        size_t i = 0;
        for (; material[i] && i < sizeof(m) - 1; i++) m[i] = (char)tolower((unsigned char)material[i]);
        m[i] = '\0';
        if (strstr(m, "metal")) snprintf(cls, sizeof(cls), "metal");
        else if (strstr(m, "plastic") || strstr(m, "pet")) snprintf(cls, sizeof(cls), "plastic");
        else if (strstr(m, "hazard") || strstr(m, "batt")) snprintf(cls, sizeof(cls), "hazard");
    }
    char path[512];
    snprintf(path, sizeof(path), "%s/%s/f%08u_b%d.ppm", g_dir, cls, (unsigned)seq, idx);
    write_ppm(path, rgba, w, cx0, cy0, cx1 - cx0, cy1 - cy0);
}

int frame_dump_status_json(char *buf, size_t n) {
    if (!g_dir) {
        if (n) buf[0] = '\0';
        return 0;
    }
    return snprintf(buf, n, ",\"dump\":{\"files\":%u,\"max\":%u,\"failed\":%u}", g_written, g_max, g_failed);
}
