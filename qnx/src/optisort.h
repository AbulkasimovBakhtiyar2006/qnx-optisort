/*
 * QNX-OptiSort XR — shared declarations between the controller modules.
 *
 *   qnx_sorter_rt.c   main, TCP protocol, actuator thread, job scheduling
 *   hw_io.c           Raspberry Pi GPIO valves / servo / sensors / thermal (QNX resource managers)
 *   vision.c          pixel classifier + tracker + trigger gate (C port of web/js/cv_pipeline.js)
 *   camera_qnx.c      QNX Sensor Framework camera source (optional, HAVE_CAMAPI)
 *   tflite_classifier.cc  TensorFlow Lite material classifier (optional, HAVE_TFLITE)
 */
#ifndef OPTISORT_H
#define OPTISORT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define OPTISORT_NUM_NOZZLES 3

/* Thread priorities on QNX 8.0. Everything below the actuator so it always preempts. */
#define PRIO_ACTUATOR   63  /* SCHED_FIFO, woken by kernel timer pulses            */
#define PRIO_SENSORS    40  /* SCHED_FIFO, GPIO edge pulses + ultrasonic echo      */
#define PRIO_VISION     30  /* SCHED_RR,   pixel classifier on camera frames       */
#define PRIO_CAMERA     31  /* SCHED_RR,   Sensor Framework buffer events          */
#define PRIO_SENDER     25  /* SCHED_RR,   only thread that writes to the socket: above the link/telemetry threads so
                             * FIRE_NOZZLE reaches the bridge promptly, below vision/camera/sensors so network I/O
                             * can never delay classification or edge handling (it cannot touch the prio-63 valve) */
#define PRIO_LINK       20  /* SCHED_RR,   TCP link to the bridge (commands, camera frames) */
#define PRIO_TELEMETRY  12  /* SCHED_RR,   1 Hz telemetry (above the load, or it starves) */
#define PRIO_STRESS     10  /* SCHED_RR,   our own synthetic load                  */

uint64_t monotonic_ns(void);

/* Queue one '\n'-terminated JSON line (<= 2048 bytes) for the connected bridge. Thread-safe, never blocks on
 * the network (copy into a preallocated ring, bounded critical section); a sender thread does the I/O.
 * No-op when nobody is connected; dropped and counted in tx_dropped when the ring is full. */
void send_json_line(const char *json_line);

/* Schedule an ejection at an absolute CLOCK_MONOTONIC time. Returns 0 on success. */
int schedule_sort_abs(int item_id, const char *material, int nozzle, uint64_t target_ns, const char *origin);

/* Name the calling thread (shows up in pidin and in kernel traces / Perfetto). */
void optisort_name_thread(const char *name);

/* Set the calling thread's policy/priority (no-op on the host dev build). */
void optisort_set_prio(int policy, int prio);

/* Belt geometry shared by the vision gate and the sensor gate. */
typedef struct {
    double belt_speed_m_s;                            /* conveyor speed                        */
    double nozzle_x_m[OPTISORT_NUM_NOZZLES + 1];      /* index 1..3                            */
    double cam_left_x_m;                              /* world X of camera pixel column 0      */
    double cam_span_x_m;                              /* world width covered by the frame      */
    double gate_px;                                   /* trigger line, in 160-px frame columns */
    double sensor_x_m;                                /* world X of the presence sensor        */
} belt_geometry_t;

void belt_geometry_get(belt_geometry_t *out);

#endif
