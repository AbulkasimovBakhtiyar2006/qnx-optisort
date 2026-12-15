/*
 * QNX-OptiSort XR — camera attached to the QNX target, through the QNX Sensor Framework.
 *
 * Event-mode viewfinder, as in https://gitlab.com/qnx/projects/camera-projects/applications/camera_example2_events
 * (Apache-2.0): the camera service delivers a pulse per frame, we fetch the buffer, hand it to
 * the vision mailbox (which converts/downsamples it to 160x100) and return the buffer right away.
 *
 * Works with any camera the Sensor Framework supports:
 *   - Raspberry Pi Camera Module 3,
 *   - a USB webcam (UVC) streaming YUYV:
 *       sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera.conf
 *   - a USB webcam that only streams MJPEG at useful resolutions (most of them above 640x480),
 *     decoded with libjpeg-turbo as in .../applications/mjpeg_example (Apache-2.0):
 *       sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera_jpeg.conf
 *     (the config needs "create_window = false" and "memory_allocator_type = from_sensor").
 *
 * Fixed exposure (--shutter / --iso / --ev), as in .../applications/camera-manual-exposure
 * (Apache-2.0): SPECULAR_METAL looks for highlights above a luma threshold, and auto exposure
 * keeps moving that threshold as objects enter the frame.
 *
 * Compiled only when <camera/camera_api.h> is available (package com.qnx.qnx800.target.sf.camapi).
 */
#define _QNX_SOURCE
#define _POSIX_C_SOURCE 200809L

#include "camera_qnx.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- options (parsed on every build so the host dev build accepts the same command line) ---- */
static struct {
    unsigned res_w, res_h;   /* 0 = camera default */
    double   fps;            /* 0 = camera default */
    bool     prefer_mjpeg;
    double   shutter_s;      /* 0 = auto */
    unsigned iso;            /* 0 = auto */
    double   ev;
    bool     ev_set;
} g_opt;

static double parse_seconds(const char *s) {
    const char *slash = strchr(s, '/');
    if (slash) { /* "1/500" */
        double num = atof(s), den = atof(slash + 1);
        return den > 0 ? num / den : 0.0;
    }
    return atof(s);
}

int camera_qnx_parse_arg(int argc, char **argv, int i) {
    const char *a = argv[i];
    bool has_val = i + 1 < argc;
    if (strcmp(a, "--cam-mjpeg") == 0) { g_opt.prefer_mjpeg = true; return 1; }
    if (!has_val) return 0;
    const char *v = argv[i + 1];
    if (strcmp(a, "--cam-res") == 0) {
        unsigned w = 0, h = 0;
        if (sscanf(v, "%ux%u", &w, &h) == 2) { g_opt.res_w = w; g_opt.res_h = h; }
        else fprintf(stderr, "[camera] --cam-res wants WxH, e.g. 640x480\n");
        return 2;
    }
    if (strcmp(a, "--cam-fps") == 0) { g_opt.fps = atof(v); return 2; }
    if (strcmp(a, "--shutter") == 0) { g_opt.shutter_s = parse_seconds(v); return 2; }
    if (strcmp(a, "--iso") == 0)     { g_opt.iso = (unsigned)strtoul(v, NULL, 10); return 2; }
    if (strcmp(a, "--ev") == 0)      { g_opt.ev = atof(v); g_opt.ev_set = true; return 2; }
    return 0;
}

const char *camera_qnx_usage(void) {
    return "          [--cam-res WxH] [--cam-fps F] [--cam-mjpeg]\n"
           "          [--shutter SEC|1/N] [--iso N] [--ev F]\n";
}

#ifdef HAVE_CAMAPI

#include <camera/camera_api.h>
#include <errno.h>
#include <pthread.h>
#include <sys/neutrino.h>

#include "mjpeg_decode.h"
#include "optisort.h"
#include "vision.h"

#define PULSE_CAM_DATA   (_PULSE_CODE_MINAVAIL + 1)
#define PULSE_CAM_STATUS (_PULSE_CODE_MINAVAIL + 2)

/* Raw formats first (no decode cost); JPEG last unless --cam-mjpeg. */
static const camera_frametype_t k_raw[] = {
    CAMERA_FRAMETYPE_YCBYCR, CAMERA_FRAMETYPE_CBYCRY, CAMERA_FRAMETYPE_RGB8888,
    CAMERA_FRAMETYPE_BGR8888, CAMERA_FRAMETYPE_NV12,
};

static camera_handle_t g_cam = CAMERA_HANDLE_INVALID;
static bool            g_cam_belt = false;
static uint32_t        g_cam_seq = 0;
static char            g_cam_desc[128] = "off";
static char            g_cam_expo[48] = "auto";
static unsigned        g_jpeg_bad = 0;
static double          g_jpeg_us = 0.0;

static int build_preference(camera_frametype_t *out) {
    int n = 0;
    bool jpeg = mjpeg_decode_available();
    if (jpeg && g_opt.prefer_mjpeg) out[n++] = CAMERA_FRAMETYPE_JPEG;
    for (size_t i = 0; i < sizeof(k_raw) / sizeof(k_raw[0]); i++) out[n++] = k_raw[i];
    if (jpeg && !g_opt.prefer_mjpeg) out[n++] = CAMERA_FRAMETYPE_JPEG;
    return n;
}

static const char *fmt_name(camera_frametype_t t) {
    switch (t) {
    case CAMERA_FRAMETYPE_YCBYCR:  return "YUYV";
    case CAMERA_FRAMETYPE_CBYCRY:  return "UYVY";
    case CAMERA_FRAMETYPE_RGB8888: return "RGBA";
    case CAMERA_FRAMETYPE_BGR8888: return "BGRA";
    case CAMERA_FRAMETYPE_NV12:    return "NV12";
    case CAMERA_FRAMETYPE_JPEG:    return "MJPEG";
    default:                       return "?";
    }
}

static int pick_frametype(camera_handle_t h) {
    camera_frametype_t pref[8];
    int npref = build_preference(pref);

    camera_frametype_t cur = CAMERA_FRAMETYPE_UNSPECIFIED;
    int err = camera_get_vf_property(h, CAMERA_IMGPROP_FORMAT, &cur);
    if (err != CAMERA_EOK) return err;
    if (!g_opt.prefer_mjpeg) {
        for (int i = 0; i < npref; i++) {
            if (cur == pref[i]) return CAMERA_EOK;
        }
    }
    uint32_t num = 0;
    err = camera_get_supported_vf_frame_types(h, 0, &num, NULL);
    if (err != CAMERA_EOK || num == 0) return err != CAMERA_EOK ? err : ENOTSUP;
    camera_frametype_t *avail = calloc(num, sizeof(*avail));
    if (!avail) return ENOMEM;
    err = camera_get_supported_vf_frame_types(h, num, &num, avail);
    camera_frametype_t pick = CAMERA_FRAMETYPE_UNSPECIFIED;
    for (int i = 0; err == CAMERA_EOK && i < npref && pick == CAMERA_FRAMETYPE_UNSPECIFIED; i++) {
        for (uint32_t j = 0; j < num; j++) {
            if (avail[j] == pref[i]) { pick = avail[j]; break; }
        }
    }
    bool offers_jpeg = false;
    for (uint32_t j = 0; j < num; j++) offers_jpeg |= avail[j] == CAMERA_FRAMETYPE_JPEG;
    free(avail);
    if (pick == CAMERA_FRAMETYPE_UNSPECIFIED) {
        if (offers_jpeg && !mjpeg_decode_available()) {
            fprintf(stderr, "[camera] this camera streams MJPEG only: rebuild with libjpeg-turbo (TURBOJPEG=1) "
                            "or start the sensor service on the YUYV config\n");
        } else {
            fprintf(stderr, "[camera] no YUYV/UYVY/RGB/NV12/MJPEG viewfinder format\n");
        }
        return ENOTSUP;
    }
    if (pick == cur) return CAMERA_EOK;
    err = camera_set_vf_property(h, CAMERA_IMGPROP_FORMAT, pick);
    if (err != CAMERA_EOK && pick == CAMERA_FRAMETYPE_JPEG) {
        fprintf(stderr, "[camera] cannot switch to MJPEG (err %d): the sensor config needs "
                        "create_window = false and memory_allocator_type = from_sensor\n", err);
    }
    return err;
}

static void apply_resolution(camera_handle_t h) {
    if (g_opt.res_w && g_opt.res_h &&
        camera_set_vf_property(h, CAMERA_IMGPROP_WIDTH, g_opt.res_w, CAMERA_IMGPROP_HEIGHT, g_opt.res_h) != CAMERA_EOK) {
        fprintf(stderr, "[camera] %ux%u not supported, keeping the default resolution\n", g_opt.res_w, g_opt.res_h);
    }
    if (g_opt.fps > 0 && camera_set_vf_property(h, CAMERA_IMGPROP_FRAMERATE, g_opt.fps) != CAMERA_EOK) {
        fprintf(stderr, "[camera] %.1f fps not supported, keeping the default frame rate\n", g_opt.fps);
    }
}

/* ---- fixed exposure (camera-manual-exposure) ---- */

/* The camera API reports either a [max, min] range (maxmin = true) or a discrete list. */
static double fit_double(double want, const double *v, unsigned n, bool maxmin) {
    if (n == 0) return want;
    if (maxmin && n >= 2) return want > v[0] ? v[0] : want < v[1] ? v[1] : want;
    double best = v[0];
    for (unsigned i = 1; i < n; i++) {
        if ((v[i] - want) * (v[i] - want) < (best - want) * (best - want)) best = v[i];
    }
    return best;
}

static bool mode_supported(camera_handle_t h, camera_exposuremode_t m) {
    int n = 0;
    if (camera_get_exposure_modes(h, 0, &n, NULL) != CAMERA_EOK || n <= 0) return false;
    camera_exposuremode_t *modes = calloc((size_t)n, sizeof(*modes));
    if (!modes) return false;
    bool ok = false;
    if (camera_get_exposure_modes(h, n, &n, modes) == CAMERA_EOK) {
        for (int i = 0; i < n; i++) ok |= modes[i] == m;
    }
    free(modes);
    return ok;
}

static int set_iso(camera_handle_t h, unsigned want, unsigned *got) {
    unsigned n = 0;
    bool maxmin = false;
    int err = camera_get_supported_manual_iso_values(h, 0, &n, NULL, &maxmin);
    if (err != CAMERA_EOK || n == 0) return err != CAMERA_EOK ? err : ENOTSUP;
    unsigned *v = calloc(n, sizeof(*v));
    double *d = calloc(n, sizeof(*d));
    if (!v || !d) { free(v); free(d); return ENOMEM; }
    err = camera_get_supported_manual_iso_values(h, n, &n, v, &maxmin);
    if (err == CAMERA_EOK) {
        for (unsigned i = 0; i < n; i++) d[i] = v[i];
        *got = (unsigned)(fit_double(want, d, n, maxmin) + 0.5);
        err = camera_set_manual_iso(h, *got);
    }
    free(v);
    free(d);
    return err;
}

static int set_shutter(camera_handle_t h, double want, double *got) {
    unsigned n = 0;
    bool maxmin = false;
    int err = camera_get_supported_manual_shutter_speeds(h, 0, &n, NULL, &maxmin);
    if (err != CAMERA_EOK || n == 0) return err != CAMERA_EOK ? err : ENOTSUP;
    double *v = calloc(n, sizeof(*v));
    if (!v) return ENOMEM;
    err = camera_get_supported_manual_shutter_speeds(h, n, &n, v, &maxmin);
    if (err == CAMERA_EOK) {
        *got = fit_double(want, v, n, maxmin);
        err = camera_set_manual_shutter_speed(h, *got);
    }
    free(v);
    return err;
}

static int set_ev(camera_handle_t h, double want, double *got) {
    unsigned n = 0;
    bool maxmin = false;
    int err = camera_get_supported_ev_offsets(h, 0, &n, NULL, &maxmin);
    if (err != CAMERA_EOK || n == 0) return err != CAMERA_EOK ? err : ENOTSUP;
    double *v = calloc(n, sizeof(*v));
    if (!v) return ENOMEM;
    err = camera_get_supported_ev_offsets(h, n, &n, v, &maxmin);
    if (err == CAMERA_EOK) {
        *got = fit_double(want, v, n, maxmin);
        err = camera_set_ev_offset(h, *got);
    }
    free(v);
    return err;
}

/* Called once the viewfinder runs, like camera-manual-exposure: manual values first, then the mode. */
static void apply_exposure(camera_handle_t h) {
    bool want_iso = g_opt.iso > 0, want_shutter = g_opt.shutter_s > 0;
    if (want_iso || want_shutter) {
        camera_exposuremode_t mode = want_iso && want_shutter ? CAMERA_EXPOSUREMODE_MANUAL
                                   : want_shutter            ? CAMERA_EXPOSUREMODE_SHUTTER_PRIORITY
                                                             : CAMERA_EXPOSUREMODE_ISO_PRIORITY;
        if (!mode_supported(h, mode)) {
            if (mode_supported(h, CAMERA_EXPOSUREMODE_MANUAL)) {
                mode = CAMERA_EXPOSUREMODE_MANUAL;
            } else {
                fprintf(stderr, "[camera] this camera has no manual exposure mode, keeping auto exposure\n");
                want_iso = want_shutter = false;
            }
        }
        unsigned iso = 0;
        double shutter = 0.0;
        if (want_iso && set_iso(h, g_opt.iso, &iso) != CAMERA_EOK) {
            fprintf(stderr, "[camera] cannot set ISO %u\n", g_opt.iso);
            iso = 0;
        }
        if (want_shutter && set_shutter(h, g_opt.shutter_s, &shutter) != CAMERA_EOK) {
            fprintf(stderr, "[camera] cannot set shutter %.6f s\n", g_opt.shutter_s);
            shutter = 0.0;
        }
        if ((iso || shutter > 0) && camera_set_exposure_mode(h, mode) == CAMERA_EOK) {
            int off = snprintf(g_cam_expo, sizeof(g_cam_expo), "fixed");
            if (shutter > 0) off += snprintf(g_cam_expo + off, sizeof(g_cam_expo) - (size_t)off, " 1/%.0fs", 1.0 / shutter);
            if (iso) snprintf(g_cam_expo + off, sizeof(g_cam_expo) - (size_t)off, " ISO%u", iso);
            printf("[camera] exposure locked: %s\n", g_cam_expo);
        }
    }
    if (g_opt.ev_set) {
        double ev = 0.0;
        if (set_ev(h, g_opt.ev, &ev) == CAMERA_EOK) {
            size_t len = strlen(g_cam_expo);
            snprintf(g_cam_expo + len, sizeof(g_cam_expo) - len, " EV%+.1f", ev);
            printf("[camera] EV offset %+.2f\n", ev);
        } else {
            fprintf(stderr, "[camera] EV offset not supported by this camera\n");
        }
    }
}

/* ---- frames ---- */

static void submit_buffer(const camera_buffer_t *buf) {
    vision_frame_t f;
    memset(&f, 0, sizeof(f));
    f.data = buf->framebuf;
    f.ts_ns = monotonic_ns();
    f.seq = ++g_cam_seq;
    f.live = !g_cam_belt;
    f.gate = true;
    f.source = "camapi";
    switch (buf->frametype) {
    case CAMERA_FRAMETYPE_YCBYCR:
        f.fmt = VFMT_YUYV; f.width = (int)buf->framedesc.ycbycr.width;
        f.height = (int)buf->framedesc.ycbycr.height; f.stride = (int)buf->framedesc.ycbycr.stride; break;
    case CAMERA_FRAMETYPE_CBYCRY:
        f.fmt = VFMT_UYVY; f.width = (int)buf->framedesc.cbycry.width;
        f.height = (int)buf->framedesc.cbycry.height; f.stride = (int)buf->framedesc.cbycry.stride; break;
    case CAMERA_FRAMETYPE_RGB8888:
        f.fmt = VFMT_RGBA; f.width = (int)buf->framedesc.rgb8888.width;
        f.height = (int)buf->framedesc.rgb8888.height; f.stride = (int)buf->framedesc.rgb8888.stride; break;
    case CAMERA_FRAMETYPE_BGR8888:
        f.fmt = VFMT_BGRA; f.width = (int)buf->framedesc.bgr8888.width;
        f.height = (int)buf->framedesc.bgr8888.height; f.stride = (int)buf->framedesc.bgr8888.stride; break;
    case CAMERA_FRAMETYPE_NV12:
        f.fmt = VFMT_NV12; f.width = (int)buf->framedesc.nv12.width;
        f.height = (int)buf->framedesc.nv12.height; f.stride = (int)buf->framedesc.nv12.stride;
        f.uv_offset = (size_t)buf->framedesc.nv12.uv_offset; f.uv_stride = (int)buf->framedesc.nv12.uv_stride; break;
    case CAMERA_FRAMETYPE_JPEG: {
        const uint8_t *rgba = NULL;
        double us = 0.0;
        if (mjpeg_decode_rgba(buf->framebuf, (size_t)buf->framedesc.jpeg.bufsize, VISION_W, VISION_H,
                              &rgba, &f.width, &f.height, &f.stride, &us) != 0) {
            g_jpeg_bad++;
            return;
        }
        g_jpeg_us = g_jpeg_us > 0 ? g_jpeg_us * 0.9 + us * 0.1 : us;
        f.data = rgba;
        f.fmt = VFMT_RGBA;
        break;
    }
    default:
        return;
    }
    if (g_cam_seq == 1 || (buf->frametype == CAMERA_FRAMETYPE_JPEG && g_cam_seq % 30 == 0)) {
        if (buf->frametype == CAMERA_FRAMETYPE_JPEG) {
            snprintf(g_cam_desc, sizeof(g_cam_desc), "camapi MJPEG->%dx%d decode %.0fus bad=%u expo=%s",
                     f.width, f.height, g_jpeg_us, g_jpeg_bad, g_cam_expo);
        } else {
            snprintf(g_cam_desc, sizeof(g_cam_desc), "camapi %s %dx%d expo=%s",
                     fmt_name(buf->frametype), f.width, f.height, g_cam_expo);
        }
        if (g_cam_seq == 1) printf("[camera] first frame: %s\n", g_cam_desc);
    }
    vision_submit_frame(&f);
}

static void *camera_event_thread(void *arg) {
    (void)arg;
    optisort_name_thread("camera_sf");
    optisort_set_prio(SCHED_RR, PRIO_CAMERA);

    int chid = ChannelCreate(_NTO_CHF_PRIVATE);
    int coid = chid >= 0 ? ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0) : -1;
    if (coid < 0) {
        perror("[camera] channel");
        return NULL;
    }
    struct sigevent data_ev, status_ev;
    camera_eventkey_t data_key = -1, status_key = -1;
    SIGEV_PULSE_INIT(&data_ev, coid, -1, PULSE_CAM_DATA, 0);
    SIGEV_PULSE_INIT(&status_ev, coid, -1, PULSE_CAM_STATUS, 0);

    if (camera_enable_viewfinder_event(g_cam, CAMERA_EVENTMODE_READONLY, &data_key, &data_ev) != CAMERA_EOK ||
        camera_enable_status_event(g_cam, &status_key, &status_ev) != CAMERA_EOK) {
        fprintf(stderr, "[camera] cannot enable viewfinder events\n");
        return NULL;
    }
    if (camera_start_viewfinder(g_cam, NULL, NULL, NULL) != CAMERA_EOK) {
        fprintf(stderr, "[camera] camera_start_viewfinder failed\n");
        return NULL;
    }
    apply_exposure(g_cam);

    for (;;) {
        struct _pulse p;
        if (MsgReceivePulse(chid, &p, sizeof(p), NULL) == -1) {
            if (errno == EINTR) continue;
            perror("[camera] MsgReceivePulse");
            break;
        }
        if (p.code == PULSE_CAM_DATA) {
            camera_buffer_t buf;
            if (camera_get_viewfinder_buffers(g_cam, data_key, &buf, NULL) != CAMERA_EOK) continue;
            submit_buffer(&buf);
            camera_return_buffer(g_cam, &buf); /* vision copied what it needs */
        } else if (p.code == PULSE_CAM_STATUS) {
            camera_devstatus_t st;
            uint16_t extra;
            if (camera_get_status_details(g_cam, p.value, &st, &extra) == CAMERA_EOK &&
                st == CAMERA_STATUS_VIEWFINDER_ERROR) {
                fprintf(stderr, "[camera] viewfinder error\n");
            }
        }
    }
    camera_stop_viewfinder(g_cam);
    return NULL;
}

void camera_list_units(void) {
    unsigned num = 0;
    if (camera_get_supported_cameras(0, &num, NULL) != CAMERA_EOK || num == 0) {
        printf("[camera] no Sensor Framework cameras (is the 'sensor' service running?)\n");
        return;
    }
    camera_unit_t *units = calloc(num, sizeof(*units));
    if (!units) return;
    if (camera_get_supported_cameras(num, &num, units) == CAMERA_EOK) {
        for (unsigned i = 0; i < num; i++) {
            printf("[camera] CAMERA_UNIT_%d available (use --camera %d)\n", (int)units[i], (int)units[i]);
        }
    }
    free(units);
}

int camera_qnx_start(int unit, bool belt_camera) {
    g_cam_belt = belt_camera;
    int err = camera_open((camera_unit_t)unit, CAMERA_MODE_DREAD | CAMERA_MODE_PREAD | CAMERA_MODE_PWRITE, &g_cam);
    if (err != CAMERA_EOK || g_cam == CAMERA_HANDLE_INVALID) {
        fprintf(stderr, "[camera] camera_open(unit %d) failed: %d\n", unit, err);
        camera_list_units();
        return -1;
    }
    if (pick_frametype(g_cam) != CAMERA_EOK) {
        camera_close(g_cam);
        g_cam = CAMERA_HANDLE_INVALID;
        return -1;
    }
    apply_resolution(g_cam);
    pthread_t tid;
    if (pthread_create(&tid, NULL, camera_event_thread, NULL) != 0) {
        camera_close(g_cam);
        g_cam = CAMERA_HANDLE_INVALID;
        return -1;
    }
    pthread_detach(tid);
    snprintf(g_cam_desc, sizeof(g_cam_desc), "camapi unit %d (starting)", unit);
    printf("[camera] QNX Sensor Framework camera unit %d started (%s camera, mjpeg %s)\n", unit,
           belt_camera ? "belt" : "free-standing", mjpeg_decode_available() ? "on" : "off");
    return 0;
}

bool camera_qnx_available(void) { return true; }
const char *camera_qnx_describe(void) { return g_cam_desc; }

#else /* !HAVE_CAMAPI */

int camera_qnx_start(int unit, bool belt_camera) {
    (void)unit;
    (void)belt_camera;
    fprintf(stderr, "[camera] built without the QNX camera API (install com.qnx.qnx800.target.sf.camapi and rebuild)\n");
    return -1;
}
void camera_list_units(void) {}
bool camera_qnx_available(void) { return false; }
const char *camera_qnx_describe(void) { return "not built"; }

#endif
