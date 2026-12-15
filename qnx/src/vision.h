/*
 * QNX-OptiSort XR — on-target vision: camera frame -> material -> scheduled ejection, all on QNX.
 *
 * C port of the pixel classifier in web/js/cv_pipeline.js (same thresholds, same 160x100 grid,
 * same blob tracker and optical trigger gate). Frames can come from:
 *   - any camera the browser can open (Mac webcam, Meta Quest, the digital twin's overhead
 *     camera), streamed over the :9100 link as raw RGBA ("FRAME" command), or
 *   - a camera attached to the QNX target through the QNX Sensor Framework (camera_qnx.c).
 */
#ifndef OPTISORT_VISION_H
#define OPTISORT_VISION_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define VISION_W 160
#define VISION_H 100
#define VISION_ITEM_ID_BASE 100000 /* item ids of sorts scheduled by the on-target vision */

typedef enum {
    VFMT_RGBA = 0,
    VFMT_BGRA,
    VFMT_RGB,
    VFMT_YUYV, /* Y0 Cb Y1 Cr  (CAMERA_FRAMETYPE_YCBYCR) */
    VFMT_UYVY, /* Cb Y0 Cr Y1  (CAMERA_FRAMETYPE_CBYCRY) */
    VFMT_NV12,
} vision_fmt_t;

typedef struct {
    const uint8_t *data;
    int            width;
    int            height;
    int            stride;     /* bytes per row (Y plane for NV12) */
    vision_fmt_t   fmt;
    size_t         uv_offset;  /* NV12 only */
    int            uv_stride;  /* NV12 only */
    uint64_t       ts_ns;      /* CLOCK_MONOTONIC capture time on this target, 0 = now */
    uint32_t       seq;
    bool           live;       /* true: free-standing camera (background from the border), false: belt camera */
    bool           gate;       /* run the trigger gate and schedule ejections from this frame */
    const char    *source;     /* "net", "camapi", ... */
    size_t         data_len;   /* bytes readable at data; 0 = unknown (trusted in-process buffer), otherwise checked */
} vision_frame_t;

/* Optional classifier hook (TensorFlow Lite). Gets the 160x100 RGBA frame and a blob box;
 * returns true and fills material/nozzle/confidence, or false to keep the pixel classifier. */
typedef bool (*vision_classifier_fn)(const uint8_t *rgba, int w, int h,
                                     int x0, int y0, int x1, int y1,
                                     char *material, size_t material_sz, int *nozzle, double *confidence);

void vision_init(void);
void vision_set_classifier(vision_classifier_fn fn, const char *name);
int  vision_start_thread(void);

/* Downsamples/converts the frame into the vision mailbox (latest frame wins) and wakes the
 * vision thread. Safe to call from any thread. Returns 0, or -1 for an unsupported frame. */
int  vision_submit_frame(const vision_frame_t *frame);

/* Most recent classified object (for the presence-sensor gate). Returns false if none within max_age_ns. */
bool vision_last_object(char *material, size_t material_sz, int *nozzle, uint64_t max_age_ns);

/* {"frames":..,"fps":..,...} for STATUS / TELEMETRY. */
int  vision_status_json(char *buf, size_t n);

#endif
