/*
 * QNX-OptiSort XR — dataset capture for the TensorFlow Lite material classifier.
 *
 * Idea from https://gitlab.com/qnx/projects/camera-projects/applications/camera-dump-frame-no-screen
 * (Apache-2.0), which writes raw camera buffers to /data/share/sensor. We dump what the model
 * will actually see instead: for each object the pixel segmenter finds, the same padded crop of
 * the 160x100 vision frame that tflite_classifier.cc feeds the model, as a PPM, pre-sorted into
 * a folder named after the pixel classifier's guess (metal/, plastic/, hazard/, unknown/).
 * Move the wrong ones to the right folder, then train with tools/train_tflite_classifier.py.
 *
 * Works with every frame source: the QNX Sensor Framework camera, or any camera the browser
 * can open (streamed over :9100), so a dataset can be collected without a Raspberry Pi.
 * Runs on the vision thread (SCHED_RR 30), never on the prio-63 actuator thread.
 */
#ifndef OPTISORT_FRAME_DUMP_H
#define OPTISORT_FRAME_DUMP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* --dump-dir DIR, --dump-every N (frames with objects, default 5), --dump-max N (default 2000),
 * --dump-full (also the whole 160x100 frame). Returns argv entries consumed (0 = not ours). */
int         frame_dump_parse_arg(int argc, char **argv, int i);
const char *frame_dump_usage(void);
int         frame_dump_init(void); /* creates the folders; 0 when off or ready */

bool frame_dump_enabled(void);

/* Called once per processed frame by the vision thread. Returns true when this frame's blobs
 * should be written (rate limit + file cap). */
bool frame_dump_begin(uint32_t seq, int num_blobs);
void frame_dump_full(const uint8_t *rgba, int w, int h, uint32_t seq);
/* The crop matches tflite_classifier.cc: blob box + 15 % padding, clamped to the frame. */
void frame_dump_blob(const uint8_t *rgba, int w, int h, int x0, int y0, int x1, int y1,
                     const char *material, uint32_t seq, int idx);

/* ,"dump":{...} fragment for vision_status_json (empty string when off). */
int frame_dump_status_json(char *buf, size_t n);

#endif
