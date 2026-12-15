/*
 * QNX-OptiSort XR — MJPEG -> RGBA with DCT-domain downscaling (see mjpeg_decode.h).
 */
#define _POSIX_C_SOURCE 200809L

#include "mjpeg_decode.h"

#ifdef HAVE_TURBOJPEG

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <turbojpeg.h>

static tjhandle  g_tj = NULL;
static uint8_t  *g_buf = NULL;
static size_t    g_buf_size = 0;
static unsigned  g_errors = 0;

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

bool mjpeg_decode_available(void) { return true; }

/* A complete JPEG starts with SOI (FF D8) and ends with EOI (FF D9); UVC cameras may pad a few
 * bytes after it. Truncated USB transfers, the usual MJPEG corruption, fail this check. */
static bool looks_complete(const uint8_t *p, size_t n) {
    if (n < 128 || p[0] != 0xFF || p[1] != 0xD8) return false;
    size_t from = n > 64 ? n - 64 : 2;
    for (size_t i = n - 1; i > from; i--) {
        if (p[i] == 0xD9 && p[i - 1] == 0xFF) return true;
    }
    return false;
}

/* Cheap webcams often add stray bytes ("Corrupt JPEG data: N extraneous bytes before marker"):
 * libjpeg-turbo reports that as a warning (return -1, TJERR_WARNING) and the image is fine.
 * TJERR_WARNING is 0, which is also what some fatal errors report, so tell them apart by text. */
static bool only_warning(tjhandle tj) {
    const char *msg = tjGetErrorStr2(tj);
    return tjGetErrorCode(tj) == TJERR_WARNING && msg &&
           !strstr(msg, "no image") && !strstr(msg, "Premature end") && !strstr(msg, "subsampling");
}

static int fail(const char *what) {
    if (g_errors++ < 5) fprintf(stderr, "[mjpeg] %s: %s\n", what, g_tj ? tjGetErrorStr2(g_tj) : tjGetErrorStr());
    if (g_tj) {
        tjDestroy(g_tj);
        g_tj = NULL;
    }
    return -1;
}

int mjpeg_decode_rgba(const uint8_t *jpeg, size_t jpeg_size, int min_w, int min_h,
                      const uint8_t **rgba, int *width, int *height, int *stride, double *decode_us) {
    if (!jpeg || !looks_complete(jpeg, jpeg_size)) {
        if (g_errors++ < 5) fprintf(stderr, "[mjpeg] incomplete JPEG frame (%zu bytes), dropped\n", jpeg_size);
        return -1;
    }
    uint64_t t0 = now_ns();
    /* A fresh handle per frame: libjpeg-turbo 3.x can keep state from the previous frame in a
     * reused handle (a broken header then "succeeds" with the old size). Costs a few us. */
    if (!(g_tj = tjInitDecompress())) return fail("tjInitDecompress");

    int w = 0, h = 0, subsamp = 0, colorspace = 0;
    if (tjDecompressHeader3(g_tj, jpeg, (unsigned long)jpeg_size, &w, &h, &subsamp, &colorspace) != 0 &&
        !(only_warning(g_tj) && w > 0 && h > 0)) {
        return fail("bad JPEG header");
    }

    /* Smallest libjpeg-turbo scaling factor that still covers min_w x min_h. */
    int nsf = 0;
    tjscalingfactor *sf = tjGetScalingFactors(&nsf);
    int sw = w, sh = h;
    for (int i = 0; sf && i < nsf; i++) {
        int cw = TJSCALED(w, sf[i]), ch = TJSCALED(h, sf[i]);
        if (cw >= min_w && ch >= min_h && cw * ch < sw * sh) {
            sw = cw;
            sh = ch;
        }
    }

    size_t need = (size_t)sw * (size_t)sh * 4;
    if (need > g_buf_size) {
        uint8_t *nb = realloc(g_buf, need);
        if (!nb) return fail("out of memory");
        g_buf = nb;
        g_buf_size = need;
    }
    if (tjDecompress2(g_tj, jpeg, (unsigned long)jpeg_size, g_buf, sw, sw * 4, sh, TJPF_RGBA, TJFLAG_FASTDCT) != 0 &&
        !only_warning(g_tj)) {
        return fail("decode failed");
    }
    tjDestroy(g_tj);
    g_tj = NULL;

    *rgba = g_buf;
    *width = sw;
    *height = sh;
    *stride = sw * 4;
    if (decode_us) *decode_us = (double)(now_ns() - t0) / 1000.0;
    return 0;
}

#else /* !HAVE_TURBOJPEG */

bool mjpeg_decode_available(void) { return false; }

int mjpeg_decode_rgba(const uint8_t *jpeg, size_t jpeg_size, int min_w, int min_h,
                      const uint8_t **rgba, int *width, int *height, int *stride, double *decode_us) {
    (void)jpeg; (void)jpeg_size; (void)min_w; (void)min_h;
    (void)rgba; (void)width; (void)height; (void)stride; (void)decode_us;
    return -1;
}

#endif
