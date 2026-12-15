/*
 * QNX-OptiSort XR — on-target pixel classifier, blob tracker and optical trigger gate.
 * Faithful C port of web/js/cv_pipeline.js (processFrame minus the HUD drawing): same
 * thresholds, same 2x2 segmentation grid, same material rules, same gate logic, so the
 * browser and the QNX target agree on what they see.
 */
#define _POSIX_C_SOURCE 200809L

#include "vision.h"

#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "frame_dump.h"
#include "hw_io.h"
#include "optisort.h"

#define GW (VISION_W >> 1)
#define GH (VISION_H >> 1)
#define MAX_BLOBS  64
#define MAX_TRACKS 32
#define MAX_REPORTED_BLOBS 6

typedef struct {
    double cx, cy;
    int x0, y0, x1, y1;
    int area_px;
    double mean_sat, spec_ratio;
    char material[16];
    int nozzle;
    double confidence;
} blob_t;

typedef struct {
    int id;
    double cx, cy;
    char material[16];
    int nozzle;
    double confidence;
    bool triggered;
    bool matched;
} track_t;

/* Mailbox: the submitter converts into g_pending, the vision thread copies it into g_work. */
static pthread_mutex_t g_mb_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_mb_cv = PTHREAD_COND_INITIALIZER;
static uint8_t         g_pending[VISION_W * VISION_H * 4];
static vision_frame_t  g_pending_meta;
static char            g_pending_source[16];
static bool            g_pending_ready = false;

/* Vision-thread-only state (zero allocations per frame). */
static uint8_t  g_work[VISION_W * VISION_H * 4];
static float    g_luma[VISION_W * VISION_H];
static uint8_t  g_fg[GW * GH];
static uint8_t  g_visited[GW * GH];
static int16_t  g_qx[GW * GH];
static int16_t  g_qy[GW * GH];
static blob_t   g_blobs[MAX_BLOBS];
static track_t  g_tracks[MAX_TRACKS];
static int      g_num_tracks = 0;
static int      g_next_track_id = 1;

static vision_classifier_fn g_classifier = NULL;
static char g_classifier_name[24] = "pixel";

/* Stats shared with STATUS (guarded by g_stats_mu). */
static pthread_mutex_t g_stats_mu = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_frames = 0, g_dropped = 0, g_triggers = 0;
static double   g_fps = 0.0, g_last_proc_us = 0.0, g_max_proc_us = 0.0;
static char     g_last_source[16] = "none";
static char     g_last_material[16] = "";
static int      g_last_nozzle = 0;
static uint64_t g_last_object_ns = 0;

void vision_init(void) {
    memset(g_tracks, 0, sizeof(g_tracks));
    g_num_tracks = 0;
}

void vision_set_classifier(vision_classifier_fn fn, const char *name) {
    g_classifier = fn;
    snprintf(g_classifier_name, sizeof(g_classifier_name), "%s", name ? name : "custom");
}

static inline uint8_t clamp_u8(double v) {
    return (uint8_t)(v < 0.0 ? 0.0 : (v > 255.0 ? 255.0 : v));
}

static inline void yuv_to_rgb(int y, int u, int v, uint8_t *dst) {
    double c = (double)y, d = (double)(u - 128), e = (double)(v - 128);
    dst[0] = clamp_u8(c + 1.402 * e);
    dst[1] = clamp_u8(c - 0.344136 * d - 0.714136 * e);
    dst[2] = clamp_u8(c + 1.772 * d);
    dst[3] = 255;
}

/* Bytes one row needs for `width` pixels (0 = unknown format). Packed YUV reads whole 2-pixel groups. */
static size_t min_row_bytes(vision_fmt_t fmt, int width) {
    size_t w = (size_t)width;
    switch (fmt) {
    case VFMT_RGBA:
    case VFMT_BGRA: return w * 4;
    case VFMT_RGB:  return w * 3;
    case VFMT_YUYV:
    case VFMT_UYVY: return ((w + 1) & ~(size_t)1) * 2;
    case VFMT_NV12: return w;
    default:        return 0;
    }
}

int vision_submit_frame(const vision_frame_t *f) {
    if (!f || !f->data || f->width < 2 || f->height < 2 || f->width > 16384 || f->height > 16384 || f->stride <= 0) return -1;
    size_t row_min = min_row_bytes(f->fmt, f->width);
    if (row_min == 0 || (size_t)f->stride < row_min) return -1; /* stride must cover the width */
    if (f->fmt == VFMT_NV12) {
        size_t uv_row_min = ((size_t)f->width + 1) & ~(size_t)1;
        if (f->uv_stride <= 0 || (size_t)f->uv_stride < uv_row_min) return -1;
    }
    if (f->data_len) { /* caller told us how much is readable: every row we may touch must lie inside it */
        size_t last = (size_t)(f->height - 1) * (size_t)f->stride + row_min;
        if (last > f->data_len) return -1;
        if (f->fmt == VFMT_NV12) {
            size_t uv_last = f->uv_offset + (size_t)((f->height - 1) >> 1) * (size_t)f->uv_stride + (((size_t)f->width + 1) & ~(size_t)1);
            if (f->uv_offset > f->data_len || uv_last > f->data_len) return -1;
        }
    }

    pthread_mutex_lock(&g_mb_mu);
    if (g_pending_ready) g_dropped++; /* previous frame never processed: latest frame wins */

    for (int y = 0; y < VISION_H; y++) {
        int sy = (int)((long)y * f->height / VISION_H);
        const uint8_t *row = f->data + (size_t)sy * (size_t)f->stride;
        uint8_t *out = g_pending + (size_t)y * VISION_W * 4;
        for (int x = 0; x < VISION_W; x++, out += 4) {
            int sx = (int)((long)x * f->width / VISION_W);
            switch (f->fmt) {
            case VFMT_RGBA: { const uint8_t *p = row + sx * 4; out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; out[3] = 255; break; }
            case VFMT_BGRA: { const uint8_t *p = row + sx * 4; out[0] = p[2]; out[1] = p[1]; out[2] = p[0]; out[3] = 255; break; }
            case VFMT_RGB:  { const uint8_t *p = row + sx * 3; out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; out[3] = 255; break; }
            case VFMT_YUYV: { const uint8_t *p = row + (sx >> 1) * 4; yuv_to_rgb((sx & 1) ? p[2] : p[0], p[1], p[3], out); break; }
            case VFMT_UYVY: { const uint8_t *p = row + (sx >> 1) * 4; yuv_to_rgb((sx & 1) ? p[3] : p[1], p[0], p[2], out); break; }
            case VFMT_NV12: {
                const uint8_t *uv = f->data + f->uv_offset + (size_t)(sy >> 1) * (size_t)f->uv_stride + (size_t)(sx >> 1) * 2;
                yuv_to_rgb(row[sx], uv[0], uv[1], out);
                break;
            }
            default:
                pthread_mutex_unlock(&g_mb_mu);
                return -1;
            }
        }
    }
    g_pending_meta = *f;
    g_pending_meta.data = NULL;
    if (g_pending_meta.ts_ns == 0) g_pending_meta.ts_ns = monotonic_ns();
    snprintf(g_pending_source, sizeof(g_pending_source), "%s", f->source ? f->source : "?");
    g_pending_ready = true;
    pthread_cond_signal(&g_mb_cv);
    pthread_mutex_unlock(&g_mb_mu);
    return 0;
}

/* Material rules, verbatim from cv_pipeline.js. */
static void classify_pixels(blob_t *b, double mean_r, double mean_g, double mean_b) {
    if (b->mean_sat < 0.26 || b->spec_ratio > 0.16) {
        snprintf(b->material, sizeof(b->material), "METAL");
        b->nozzle = 1;
        b->confidence = fmin(0.99, 0.82 + (0.28 - fmin(0.28, b->mean_sat)) + b->spec_ratio * 0.4);
    } else if (mean_r > mean_g * 1.25 && mean_r > mean_b * 1.4) {
        snprintf(b->material, sizeof(b->material), "HAZARD");
        b->nozzle = 3;
        b->confidence = fmin(0.99, 0.84 + b->mean_sat * 0.16);
    } else {
        snprintf(b->material, sizeof(b->material), "PLASTIC");
        b->nozzle = 2;
        b->confidence = fmin(0.99, 0.83 + b->mean_sat * 0.16);
    }
}

static int segment_and_classify(const uint8_t *src, bool live) {
    const int W = VISION_W, H = VISION_H;

    for (int i = 0, p = 0; p < W * H; p++, i += 4) {
        /* double arithmetic, float storage: exactly what the JS does with its Float32Array */
        g_luma[p] = (float)(0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2]);
    }
    double bg_luma = 38.0;
    if (live) {
        double sum = 0.0;
        int cnt = 0;
        for (int x = 0; x < W; x += 4) {
            sum += g_luma[x] + g_luma[(H - 1) * W + x];
            cnt += 2;
        }
        bg_luma = sum / (cnt > 0 ? cnt : 1);
    }

    memset(g_fg, 0, sizeof(g_fg));
    for (int y = 1; y < H - 1; y++) {
        for (int x = 1; x < W - 1; x++) {
            int p = y * W + x;
            const uint8_t *px = src + p * 4;
            int r = px[0], g = px[1], b = px[2];
            int max_c = r > g ? (r > b ? r : b) : (g > b ? g : b);
            int min_c = r < g ? (r < b ? r : b) : (g < b ? g : b);
            double sat = max_c > 8 ? (double)(max_c - min_c) / max_c : 0.0;
            bool fg = false;
            if (!live) {
                if (y >= 15 && y <= H - 15) fg = (max_c > 68) || (sat > 0.28 && max_c > 44);
            } else if (x > 10 && x < W - 10 && y > 9 && y < H - 9) {
                const float *L = g_luma;
                double gx = -(double)L[p - W - 1] + L[p - W + 1] - 2.0 * L[p - 1] + 2.0 * L[p + 1] - L[p + W - 1] + L[p + W + 1];
                double gy = -(double)L[p - W - 1] - 2.0 * L[p - W] - L[p - W + 1] + L[p + W - 1] + 2.0 * L[p + W] + L[p + W + 1];
                double edge = fmin(255.0, hypot(gx, gy) * 0.45);
                fg = (sat > 0.36 && max_c > 55) || (edge > 62 && fabs(L[p] - bg_luma) > 34);
            }
            if (fg) g_fg[(y >> 1) * GW + (x >> 1)] = 1;
        }
    }

    memset(g_visited, 0, sizeof(g_visited));
    const int min_cells = live ? 12 : 6;
    const int max_cells = live ? 1100 : 500;
    int nb = 0;

    for (int gy0 = 1; gy0 < GH - 1; gy0++) {
        for (int gx0 = 1; gx0 < GW - 1; gx0++) {
            int start = gy0 * GW + gx0;
            if (!g_fg[start] || g_visited[start]) continue;
            int head = 0, tail = 0;
            g_qx[tail] = (int16_t)gx0;
            g_qy[tail] = (int16_t)gy0;
            tail++;
            g_visited[start] = 1;

            double sum_x = 0, sum_y = 0, sum_r = 0, sum_g = 0, sum_b = 0, sum_sat = 0;
            int count = 0, spec = 0;
            int min_x = gx0, max_x = gx0, min_y = gy0, max_y = gy0;

            while (head < tail) {
                int cx = g_qx[head], cy = g_qy[head];
                head++;
                count++;
                sum_x += cx;
                sum_y += cy;
                if (cx < min_x) min_x = cx;
                if (cx > max_x) max_x = cx;
                if (cy < min_y) min_y = cy;
                if (cy > max_y) max_y = cy;

                const uint8_t *px = src + ((cy * 2) * W + (cx * 2)) * 4;
                int pr = px[0], pg = px[1], pb = px[2];
                sum_r += pr;
                sum_g += pg;
                sum_b += pb;
                int pmax = pr > pg ? (pr > pb ? pr : pb) : (pg > pb ? pg : pb);
                int pmin = pr < pg ? (pr < pb ? pr : pb) : (pg < pb ? pg : pb);
                double psat = pmax > 8 ? (double)(pmax - pmin) / pmax : 0.0;
                sum_sat += psat;
                if (pmax > 170 && psat < 0.22) spec++;

                for (int dy = -1; dy <= 1; dy++) {
                    for (int dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        int nx = cx + dx, ny = cy + dy;
                        if (nx <= 0 || nx >= GW - 1 || ny <= 0 || ny >= GH - 1) continue;
                        int ni = ny * GW + nx;
                        if (g_fg[ni] && !g_visited[ni]) {
                            g_visited[ni] = 1;
                            g_qx[tail] = (int16_t)nx;
                            g_qy[tail] = (int16_t)ny;
                            tail++;
                        }
                    }
                }
            }

            if (count >= min_cells && count <= max_cells && nb < MAX_BLOBS) {
                blob_t *b = &g_blobs[nb++];
                memset(b, 0, sizeof(*b));
                b->cx = (sum_x / count) * 2.0;
                b->cy = (sum_y / count) * 2.0;
                b->x0 = min_x * 2;
                b->y0 = min_y * 2;
                b->x1 = max_x * 2 + 2;
                b->y1 = max_y * 2 + 2;
                b->area_px = count * 4;
                b->mean_sat = sum_sat / count;
                b->spec_ratio = (double)spec / count;
                classify_pixels(b, sum_r / count, sum_g / count, sum_b / count);

                if (g_classifier) {
                    char mat[16];
                    int noz = 0;
                    double conf = 0.0;
                    if (g_classifier(src, W, H, b->x0, b->y0, b->x1, b->y1, mat, sizeof(mat), &noz, &conf) &&
                        noz >= 1 && noz <= OPTISORT_NUM_NOZZLES) {
                        snprintf(b->material, sizeof(b->material), "%s", mat);
                        for (char *c = b->material; *c; c++) { /* printed into JSON: keep it to safe characters */
                            if (!((*c >= 'A' && *c <= 'Z') || (*c >= 'a' && *c <= 'z') || (*c >= '0' && *c <= '9') || *c == '_' || *c == '-' || *c == ' ')) *c = '_';
                        }
                        b->nozzle = noz;
                        b->confidence = conf;
                    }
                }
            }
        }
    }
    return nb;
}

static void fire_trigger(const track_t *t, const blob_t *b, const vision_frame_t *meta, uint64_t proc_done_ns) {
    belt_geometry_t geo;
    belt_geometry_get(&geo);
    double measured_x = geo.cam_left_x_m + (b->cx / VISION_W) * geo.cam_span_x_m;
    double nozzle_x = geo.nozzle_x_m[t->nozzle];
    double dist = fmax(0.05, nozzle_x - measured_x);
    double speed = geo.belt_speed_m_s > 0.05 ? geo.belt_speed_m_s : 0.05;
    uint64_t target_ns = meta->ts_ns + (uint64_t)((dist / speed) * 1e9);
    int item_id = VISION_ITEM_ID_BASE + t->id;

    int rc = schedule_sort_abs(item_id, t->material, t->nozzle, target_ns, "QNX_VISION");
    hw_servo_point(t->nozzle);

    pthread_mutex_lock(&g_stats_mu);
    g_triggers++;
    pthread_mutex_unlock(&g_stats_mu);

    long long lead_us = (long long)((int64_t)target_ns - (int64_t)proc_done_ns) / 1000;
    char out[512];
    snprintf(out, sizeof(out),
             "{\"event\":\"SORT_SCHEDULED\",\"source\":\"QNX_VISION\",\"item_id\":%d,\"track_id\":%d,"
             "\"frame\":%u,\"material\":\"%s\",\"nozzle\":%d,\"confidence\":%.3f,"
             "\"measured_x_m\":%.4f,\"travel_us\":%llu,\"lead_us\":%lld,\"ok\":%s,"
             "\"latency_us\":%.1f,\"classifier\":\"%s\"}\n",
             item_id, t->id, meta->seq, t->material, t->nozzle, t->confidence, measured_x,
             (unsigned long long)((target_ns - meta->ts_ns) / 1000ULL), lead_us,
             rc == 0 ? "true" : "false",
             (double)(proc_done_ns - meta->ts_ns) / 1000.0, g_classifier_name);
    send_json_line(out);
}

static void run_gate(int nb, const vision_frame_t *meta, uint64_t proc_done_ns) {
    belt_geometry_t geo;
    belt_geometry_get(&geo);
    const double gate = geo.gate_px;

    for (int i = 0; i < g_num_tracks; i++) g_tracks[i].matched = false;

    for (int bi = 0; bi < nb; bi++) {
        blob_t *b = &g_blobs[bi];
        track_t *best = NULL;
        double best_d = 72.0;
        for (int i = 0; i < g_num_tracks; i++) {
            track_t *t = &g_tracks[i];
            if (t->matched) continue;
            double dx = b->cx - t->cx, dy = b->cy - t->cy;
            if (dx >= -6 && dx < 65 && fabs(dy) < 22) {
                double d = hypot(dx, dy);
                if (d < best_d) {
                    best_d = d;
                    best = t;
                }
            }
        }
        if (best) {
            double prev_cx = best->cx;
            best->cx = b->cx;
            best->cy = b->cy;
            snprintf(best->material, sizeof(best->material), "%s", b->material);
            best->nozzle = b->nozzle;
            best->confidence = b->confidence;
            best->matched = true;
            if (!best->triggered && prev_cx < gate && b->cx >= gate) {
                best->triggered = true;
                fire_trigger(best, b, meta, proc_done_ns);
            }
        } else if (g_num_tracks < MAX_TRACKS) {
            bool catchup = b->cx >= gate && b->cx <= gate + 42;
            track_t *t = &g_tracks[g_num_tracks++];
            memset(t, 0, sizeof(*t));
            t->id = g_next_track_id++;
            t->cx = b->cx;
            t->cy = b->cy;
            snprintf(t->material, sizeof(t->material), "%s", b->material);
            t->nozzle = b->nozzle;
            t->confidence = b->confidence;
            t->triggered = catchup || b->cx > gate + 42;
            t->matched = true;
            if (catchup) fire_trigger(t, b, meta, proc_done_ns);
        }
    }

    int keep = 0;
    for (int i = 0; i < g_num_tracks; i++) {
        if (g_tracks[i].matched) g_tracks[keep++] = g_tracks[i];
    }
    g_num_tracks = keep;
}

static void emit_vision_event(int nb, const vision_frame_t *meta, const char *source, double proc_us, double fps) {
    char out[2048];
    int n = snprintf(out, sizeof(out),
                     "{\"event\":\"VISION\",\"source\":\"%s\",\"frame\":%u,\"live\":%s,\"proc_us\":%.1f,"
                     "\"fps\":%.1f,\"classifier\":\"%s\",\"blobs\":[",
                     source, meta->seq, meta->live ? "true" : "false", proc_us, fps, g_classifier_name);
    int shown = nb < MAX_REPORTED_BLOBS ? nb : MAX_REPORTED_BLOBS;
    for (int i = 0; i < shown && n > 0 && (size_t)n < sizeof(out) - 200; i++) {
        const blob_t *b = &g_blobs[i];
        n += snprintf(out + n, sizeof(out) - (size_t)n,
                      "%s{\"cx\":%.1f,\"cy\":%.1f,\"x0\":%d,\"y0\":%d,\"x1\":%d,\"y1\":%d,"
                      "\"material\":\"%s\",\"nozzle\":%d,\"conf\":%.3f,\"sat\":%.3f,\"spec\":%.3f}",
                      i ? "," : "", b->cx, b->cy, b->x0, b->y0, b->x1, b->y1,
                      b->material, b->nozzle, b->confidence, b->mean_sat, b->spec_ratio);
    }
    if (n > 0 && (size_t)n < sizeof(out) - 4) {
        snprintf(out + n, sizeof(out) - (size_t)n, "]}\n");
        send_json_line(out);
    }
}

static void *vision_thread(void *arg) {
    (void)arg;
    optisort_name_thread("vision_cls");
    optisort_set_prio(SCHED_RR, PRIO_VISION);

    vision_frame_t meta;
    char source[16];
    uint64_t fps_window_start = monotonic_ns();
    int fps_frames = 0;
    double fps = 0.0;

    for (;;) {
        pthread_mutex_lock(&g_mb_mu);
        while (!g_pending_ready) pthread_cond_wait(&g_mb_cv, &g_mb_mu);
        memcpy(g_work, g_pending, sizeof(g_work));
        meta = g_pending_meta;
        memcpy(source, g_pending_source, sizeof(source));
        g_pending_ready = false;
        pthread_mutex_unlock(&g_mb_mu);

        uint64_t t0 = monotonic_ns();
        int nb = segment_and_classify(g_work, meta.live);
        uint64_t t1 = monotonic_ns();
        if (meta.gate) run_gate(nb, &meta, t1);
        double proc_us = (double)(t1 - t0) / 1000.0;

        /* Dataset capture for the TFLite model: after the gate, so file I/O never delays a trigger. */
        if (frame_dump_begin(meta.seq, nb)) {
            frame_dump_full(g_work, VISION_W, VISION_H, meta.seq);
            for (int i = 0; i < nb; i++) {
                const blob_t *b = &g_blobs[i];
                frame_dump_blob(g_work, VISION_W, VISION_H, b->x0, b->y0, b->x1, b->y1, b->material, meta.seq, i);
            }
        }

        fps_frames++;
        if (t1 - fps_window_start >= 1000000000ULL) {
            fps = fps_frames * 1e9 / (double)(t1 - fps_window_start);
            fps_frames = 0;
            fps_window_start = t1;
        }

        pthread_mutex_lock(&g_stats_mu);
        g_frames++;
        g_fps = fps;
        g_last_proc_us = proc_us;
        if (proc_us > g_max_proc_us) g_max_proc_us = proc_us;
        snprintf(g_last_source, sizeof(g_last_source), "%s", source);
        if (nb > 0) {
            /* Largest blob = "the object in front of the camera" for the presence-sensor gate. */
            int best = 0;
            for (int i = 1; i < nb; i++) if (g_blobs[i].area_px > g_blobs[best].area_px) best = i;
            snprintf(g_last_material, sizeof(g_last_material), "%s", g_blobs[best].material);
            g_last_nozzle = g_blobs[best].nozzle;
            g_last_object_ns = t1;
        }
        pthread_mutex_unlock(&g_stats_mu);

        emit_vision_event(nb, &meta, source, proc_us, fps);
    }
    return NULL;
}

int vision_start_thread(void) {
    pthread_t tid;
    if (pthread_create(&tid, NULL, vision_thread, NULL) != 0) {
        perror("[vision] pthread_create");
        return -1;
    }
    pthread_detach(tid);
    return 0;
}

bool vision_last_object(char *material, size_t material_sz, int *nozzle, uint64_t max_age_ns) {
    bool ok = false;
    pthread_mutex_lock(&g_stats_mu);
    if (g_last_object_ns && monotonic_ns() - g_last_object_ns <= max_age_ns) {
        snprintf(material, material_sz, "%s", g_last_material);
        *nozzle = g_last_nozzle;
        ok = true;
    }
    pthread_mutex_unlock(&g_stats_mu);
    return ok;
}

int vision_status_json(char *buf, size_t n) {
    char dump[96];
    frame_dump_status_json(dump, sizeof(dump));
    pthread_mutex_lock(&g_stats_mu);
    int r = snprintf(buf, n,
                     "{\"frames\":%llu,\"dropped\":%llu,\"triggers\":%llu,\"fps\":%.1f,"
                     "\"proc_us\":%.1f,\"max_proc_us\":%.1f,\"source\":\"%s\",\"classifier\":\"%s\"%s}",
                     (unsigned long long)g_frames, (unsigned long long)g_dropped,
                     (unsigned long long)g_triggers, g_fps, g_last_proc_us, g_max_proc_us,
                     g_last_source, g_classifier_name, dump);
    pthread_mutex_unlock(&g_stats_mu);
    return r;
}
