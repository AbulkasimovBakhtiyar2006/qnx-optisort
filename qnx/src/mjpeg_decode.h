/*
 * QNX-OptiSort XR — MJPEG frames from USB webcams (CAMERA_FRAMETYPE_JPEG) -> RGBA for the vision.
 *
 * Decoding follows https://gitlab.com/qnx/projects/camera-projects/applications/mjpeg_example
 * (Apache-2.0): libjpeg-turbo's TurboJPEG API (tjDecompressHeader3 + tjDecompress2). Unlike the
 * sample, which decodes every frame at full size for the screen, we let libjpeg-turbo scale the
 * DCT down (1/2, 1/4, 1/8 ...) to the smallest size that still covers the 160x100 vision grid,
 * so a 1280x720 MJPEG frame costs a fraction of a full decode.
 *
 * Compiled with HAVE_TURBOJPEG (qnx/Makefile turns it on when the SDP has <turbojpeg.h>).
 */
#ifndef OPTISORT_MJPEG_DECODE_H
#define OPTISORT_MJPEG_DECODE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool mjpeg_decode_available(void);

/* Decodes one JPEG image into an internal RGBA buffer that is at least min_w x min_h (when the
 * source is that large). Not thread-safe: call it from one thread (the camera thread).
 * Returns 0 and fills rgba/width/height/stride (the buffer stays valid until the next call),
 * or -1 on a corrupt frame or when built without libjpeg-turbo. decode_us gets the decode time. */
int mjpeg_decode_rgba(const uint8_t *jpeg, size_t jpeg_size, int min_w, int min_h,
                      const uint8_t **rgba, int *width, int *height, int *stride, double *decode_us);

#endif
