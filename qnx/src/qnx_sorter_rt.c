/*
 * QNX-OptiSort XR — Deterministic Vision-to-Actuator Conveyor Controller
 *
 * Targets:
 *   1. QNX OS 8.0 (__QNXNTO__):
 *      - Native Microkernel IPC: ChannelCreate() + ConnectAttach() + MsgReceivePulse()
 *      - Hardware-backed Kernel Timer -> Pulse delivery: timer_create(CLOCK_MONOTONIC, &SIGEV_PULSE)
 *      - Preemptive Real-Time Scheduling: SCHED_FIFO priority 63 actuator thread
 *      - Hardware Cycle Counter Telemetry: SYSPAGE_ENTRY(qtime)->cycles_per_sec
 *      - Structured System Logging: QNX slogger2 (slog2_register / slog2f)
 *      - Physical outputs/inputs on Raspberry Pi through the QNX GPIO / thermal resource
 *        managers (hw_io.c): valve GPIOs, SG90 diverter, PIR / break-beam, HC-SR04, /dev/thermal
 *      - On-target vision (vision.c): frames from the QNX Sensor Framework (camera_qnx.c) or
 *        from any browser camera streamed over this link, classified on QNX, ejection scheduled
 *        on QNX against the frame's capture time (optional TensorFlow Lite classifier)
 *
 *   2. Host dev build (macOS / Linux), for UI development only:
 *      - Same TCP protocol, plain nanosleep() wakeup, so the WebXR dashboard can be
 *        developed while the QNX 8.0 QEMU target is not running.
 *      - It is not a benchmark: the dashboard never times it or compares it with QNX.
 *
 * Protocol (TCP, one JSON object per line, one client at a time):
 *   -> {"cmd":"AUTH","token":"STR"}   must be the first line of a connection when a token is set
 *      (--token STR or env OPTISORT_TOKEN). Answer {"event":"AUTH","ok":true} and then STATUS; any
 *      other first line, a wrong token, or no line within 3 s -> {"event":"AUTH","ok":false} (silent on
 *      timeout) and the connection is closed. Nothing else is sent before authentication succeeded.
 *      Without a token the server is open and accepts an AUTH line (answers ok) at any time.
 *   -> {"cmd":"PING"} {"cmd":"STATUS"} {"cmd":"RESET_STATS"} {"cmd":"SET_STRESS","threads":N}
 *   -> {"cmd":"SCHEDULE_SORT","item_id":..,"material":"..","nozzle":1..3,"delay_us":..}
 *   -> {"cmd":"SET_BELT","speed_mm_s":2400}
 *   -> {"cmd":"SYNC","t_client":<number>}                       <- {"event":"SYNC",..,"t_qnx_ns":..}
 *   -> {"cmd":"FRAME","w":160,"h":100,"fmt":"RGBA","len":64000,"seq":N,"ts_ns":T,"live":0,"gate":1}
 *      followed by exactly `len` raw bytes (ts_ns is the capture time on this target's
 *      CLOCK_MONOTONIC, 0 = time of arrival). w,h must be 2..4096 and len == w*h*bytes_per_pixel,
 *      otherwise the payload is consumed and ignored; len > MAX_FRAME_BYTES closes the connection.
 *   <- AUTH, STATUS, FIRE_NOZZLE, VISION, SORT_SCHEDULED, SENSOR_TRIGGER, TELEMETRY, SYNC events
 *      FIRE_NOZZLE: jitter_us = actual - requested target, so a decision that came too late shows its
 *      full lateness; "late_decision":true when the target was already past when it was scheduled.
 *      STATUS / TELEMETRY: "tx_dropped" = event lines dropped because the send queue was full.
 *   Events never block the controller: they are queued and written by a sender thread; a client that
 *   stops reading (no progress for ~1 s) is disconnected so the next client can be served.
 */

#ifdef __QNXNTO__
#define _QNX_SOURCE /* keep QNX extensions (SIGEV_PULSE_INIT etc.) visible alongside _POSIX_C_SOURCE */
#endif
#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE /* pthread_setname_np on macOS */
#endif
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/utsname.h>
#include <time.h>
#include <unistd.h>

#ifdef __QNXNTO__
#include <sys/netmgr.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/slog2.h>
#include <sys/syspage.h>

#define PULSE_ACTUATOR_FIRE (_PULSE_CODE_MINAVAIL + 1)
#define PULSE_SHUTDOWN      (_PULSE_CODE_MINAVAIL + 2)
#define PULSE_VALVE_CLOSE   (_PULSE_CODE_MINAVAIL + 3)
#define RT_ACTUATOR_PRIO    PRIO_ACTUATOR
#define VALVE_TIMER_TOLERANCE_NS 100000L /* 100 us */
#define STRESS_WORKER_PRIO  PRIO_STRESS
#endif

#include "camera_qnx.h"
#include "frame_dump.h"
#include "hw_io.h"
#include "optisort.h"
#include "tflite_classifier.h"
#include "vision.h"

#define MAX_SLOTS        64
#define MAX_STRESS_THRS  16
#define DEFAULT_PORT     9100
#define MAX_FRAME_BYTES  (640 * 480 * 4)
#define MAX_DIM          4096       /* FRAME width / height limit */
#define TOKEN_MAX        128
#define TOKEN_BUF        (TOKEN_MAX + 2)   /* zero padded: constant-time compare over the whole buffer */
#define AUTH_TIMEOUT_NS  3000000000ULL

#define TX_LINE_MAX      2048       /* longest event line (incl. '\n') */
#define TX_CRIT_SLOTS    64         /* FIRE_NOZZLE, STATUS, SORT_SCHEDULED, ... */
#define TX_BULK_SLOTS    16         /* VISION, TELEMETRY: dropped first */
#define TX_STALL_MS      1000       /* SO_SNDTIMEO: a client that takes nothing for this long is cut off */
#define TX_LINE_DEADLINE_NS 3000000000ULL /* ... and so is one that trickles a single line for this long */

typedef struct {
    bool     in_use;
    int      item_id;
    int      nozzle;
    char     material[24];
    char     origin[16];
    uint64_t scheduled_ns;
    uint64_t delay_us;
    bool     late_decision; /* target was already past when scheduled */
#ifdef __QNXNTO__
    timer_t  qnx_timer;
    bool     timer_created;
#endif
} sort_job_t;

static sort_job_t       g_jobs[MAX_SLOTS];
static pthread_mutex_t  g_jobs_mu = PTHREAD_MUTEX_INITIALIZER;
static char             g_token[TOKEN_BUF];   /* access token, zero padded */
static bool             g_token_set = false;
static const char      *g_bind_addr = "0.0.0.0";

/* TX path state, all guarded by g_tx_mu. Rings are preallocated: no malloc on the send path. */
typedef struct {
    unsigned  head, count, cap;
    uint16_t *len;
    char    (*buf)[TX_LINE_MAX];
} tx_ring_t;
static char       g_txc_buf[TX_CRIT_SLOTS][TX_LINE_MAX];
static uint16_t   g_txc_len[TX_CRIT_SLOTS];
static char       g_txb_buf[TX_BULK_SLOTS][TX_LINE_MAX];
static uint16_t   g_txb_len[TX_BULK_SLOTS];
static tx_ring_t  g_txc = {0, 0, TX_CRIT_SLOTS, g_txc_len, g_txc_buf};
static tx_ring_t  g_txb = {0, 0, TX_BULK_SLOTS, g_txb_len, g_txb_buf};
static pthread_mutex_t g_tx_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_tx_cv = PTHREAD_COND_INITIALIZER;      /* sender: data or client available */
static pthread_cond_t  g_tx_idle_cv = PTHREAD_COND_INITIALIZER; /* owner: sender left send() */
static int             g_client_fd = -1;   /* fd the sender may write to; owned (closed) by the accept thread only */
static bool            g_tx_sending = false;
static uint64_t        g_tx_dropped = 0;
static volatile int     g_running = 1;
static volatile int     g_stress_target = 0;
static volatile uint64_t g_stress_ops = 0;

static uint64_t         g_total_fired = 0;
static double           g_max_jitter_us = 0.0;
static double           g_sum_jitter_us = 0.0;
static char             g_os_banner[256];

static pthread_mutex_t  g_geo_mu = PTHREAD_MUTEX_INITIALIZER;
static belt_geometry_t  g_geo = {
    .belt_speed_m_s = 2.4,
    .nozzle_x_m = {0.0, 0.15, 0.68, 1.21}, /* same as web/js/factory_xr.js */
    .cam_left_x_m = -1.10,
    .cam_span_x_m = 0.80,
    .gate_px = 98.0,
    .sensor_x_m = -0.61,
};
static bool             g_sensor_gate = false;
static int              g_camera_unit = -1;
static bool             g_belt_camera = false;
static const char      *g_tflite_model = NULL;
static const char      *g_tflite_labels = NULL;
static bool             g_tflite_ok = false;

#ifdef __QNXNTO__
static int                  g_chid = -1;
static int                  g_coid = -1;
static slog2_buffer_t       g_slog_buf = NULL;
static uint64_t             g_cycles_per_sec = 0;
static bool                 g_fixed_prio_bug = false; /* Optional _NTO_CHF_FIXED_PRIORITY hazard toggle */
static timer_t              g_valve_timer[OPTISORT_NUM_NOZZLES + 1];
static bool                 g_valve_timer_ok[OPTISORT_NUM_NOZZLES + 1];
#endif

uint64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

void optisort_name_thread(const char *name) {
#if defined(__QNXNTO__)
    pthread_setname_np(pthread_self(), name);
#elif defined(__APPLE__)
    pthread_setname_np(name);
#else
    (void)name;
#endif
}

void optisort_set_prio(int policy, int prio) {
#ifdef __QNXNTO__
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = prio;
    if (pthread_setschedparam(pthread_self(), policy, &sp) != 0) {
        fprintf(stderr, "[QNX-RT] Warning: pthread_setschedparam(%d, %d) failed\n", policy, prio);
    }
#else
    (void)policy;
    (void)prio;
#endif
}

/* Client-supplied strings get echoed into JSON: keep only characters that need no escaping. */
static void sanitize_token_str(char *s) {
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' || c == ' ')) *s = '_';
    }
}

void belt_geometry_get(belt_geometry_t *out) {
    pthread_mutex_lock(&g_geo_mu);
    *out = g_geo;
    pthread_mutex_unlock(&g_geo_mu);
}

static void tx_ring_clear(tx_ring_t *r) {
    r->head = r->count = 0;
}

/* Queue a line. Only a memcpy under g_tx_mu, never any socket I/O, so it is safe from the prio-63 thread. */
void send_json_line(const char *json_line) {
    size_t len = strlen(json_line);
    bool bulk = strncmp(json_line, "{\"event\":\"VISION\"", 16) == 0 ||
                strncmp(json_line, "{\"event\":\"TELEMETRY\"", 20) == 0;

    pthread_mutex_lock(&g_tx_mu);
    if (g_client_fd < 0 || len == 0) {
        pthread_mutex_unlock(&g_tx_mu);
        return;
    }
    tx_ring_t *r = bulk ? &g_txb : &g_txc;
    if (len > TX_LINE_MAX || json_line[len - 1] != '\n' || r->count >= r->cap) {
        g_tx_dropped++;
        pthread_mutex_unlock(&g_tx_mu);
        return;
    }
    unsigned slot = (r->head + r->count) % r->cap;
    memcpy(r->buf[slot], json_line, len);
    r->len[slot] = (uint16_t)len;
    r->count++;
    pthread_cond_signal(&g_tx_cv);
    pthread_mutex_unlock(&g_tx_mu);
}

static uint64_t tx_dropped_count(void) {
    pthread_mutex_lock(&g_tx_mu);
    uint64_t d = g_tx_dropped;
    pthread_mutex_unlock(&g_tx_mu);
    return d;
}

/* Blocking write of one line with a stall timeout (SO_SNDTIMEO on the socket). false = client is gone or stuck. */
static bool tx_write_all(int fd, const char *p, size_t len) {
    uint64_t deadline = monotonic_ns() + TX_LINE_DEADLINE_NS;
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, p + off, len - off, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false; /* EAGAIN = SO_SNDTIMEO expired: the client does not read */
        }
        off += (size_t)n;
        if (off < len && monotonic_ns() > deadline) return false;
    }
    return true;
}

/* The only thread that writes events to the socket. It never closes the fd (the accept thread owns it);
 * on a dead or stalled client it shutdown()s the socket so the reader thread notices and cleans up. */
static void *sender_thread(void *arg) {
    (void)arg;
    optisort_name_thread("tx_sender");
    optisort_set_prio(SCHED_RR, PRIO_SENDER);
    char line[TX_LINE_MAX];

    pthread_mutex_lock(&g_tx_mu);
    while (g_running) {
        tx_ring_t *r = NULL;
        if (g_client_fd >= 0) r = g_txc.count ? &g_txc : (g_txb.count ? &g_txb : NULL);
        if (!r) {
            pthread_cond_wait(&g_tx_cv, &g_tx_mu);
            continue;
        }
        size_t len = r->len[r->head];
        memcpy(line, r->buf[r->head], len);
        r->head = (r->head + 1) % r->cap;
        r->count--;
        int fd = g_client_fd;
        g_tx_sending = true;
        pthread_mutex_unlock(&g_tx_mu); /* never hold the queue lock across send() */

        bool ok = tx_write_all(fd, line, len);

        pthread_mutex_lock(&g_tx_mu);
        if (!ok && g_client_fd == fd) {
            fprintf(stderr, "[QNX-RT] client stalled or gone: disconnecting\n");
            g_client_fd = -1;
            tx_ring_clear(&g_txc);
            tx_ring_clear(&g_txb);
            shutdown(fd, SHUT_RDWR); /* fd is still open: the owner waits for g_tx_sending == false */
        }
        g_tx_sending = false;
        pthread_cond_broadcast(&g_tx_idle_cv);
    }
    pthread_mutex_unlock(&g_tx_mu);
    return NULL;
}

/* Owner thread: start sending events to fd (after authentication). Whatever was queued before is stale. */
static void tx_attach(int fd) {
    pthread_mutex_lock(&g_tx_mu);
    tx_ring_clear(&g_txc);
    tx_ring_clear(&g_txb);
    g_client_fd = fd;
    pthread_mutex_unlock(&g_tx_mu);
}

/* Owner thread: stop sending, drop queued lines, make sure the sender is out of send() on this fd.
 * The caller closes fd afterwards, so it can never be closed twice or reused while the sender uses it. */
static void tx_detach(int fd) {
    pthread_mutex_lock(&g_tx_mu);
    if (g_client_fd == fd) g_client_fd = -1;
    tx_ring_clear(&g_txc);
    tx_ring_clear(&g_txb);
    pthread_mutex_unlock(&g_tx_mu);
    shutdown(fd, SHUT_RDWR); /* wakes a send() blocked on a stalled client */
    pthread_mutex_lock(&g_tx_mu);
    while (g_tx_sending) pthread_cond_wait(&g_tx_idle_cv, &g_tx_mu);
    pthread_mutex_unlock(&g_tx_mu);
}

/* Reply on a not (yet) authenticated connection; bypasses the queue, which is attached to nobody. */
static void direct_send(int fd, const char *s) {
    (void)!send(fd, s, strlen(s), 0);
}

static void record_and_emit_fire(int slot_idx, uint64_t actual_ns, uint64_t gpio_ns) {
    int item_id, nozzle;
    char material[24], origin[16];
    uint64_t sched_ns, delay_us;
    bool late_decision;

    pthread_mutex_lock(&g_jobs_mu);
    if (slot_idx < 0 || slot_idx >= MAX_SLOTS || !g_jobs[slot_idx].in_use) {
        pthread_mutex_unlock(&g_jobs_mu);
        return;
    }
    item_id  = g_jobs[slot_idx].item_id;
    nozzle   = g_jobs[slot_idx].nozzle;
    sched_ns = g_jobs[slot_idx].scheduled_ns;
    delay_us = g_jobs[slot_idx].delay_us;
    late_decision = g_jobs[slot_idx].late_decision;
    snprintf(material, sizeof(material), "%s", g_jobs[slot_idx].material);
    snprintf(origin, sizeof(origin), "%s", g_jobs[slot_idx].origin);
    g_jobs[slot_idx].in_use = false;

    double signed_jitter_us = (double)((int64_t)actual_ns - (int64_t)sched_ns) / 1000.0;
    double abs_jitter_us    = fabs(signed_jitter_us);

    g_total_fired++;
    g_sum_jitter_us += abs_jitter_us;
    if (abs_jitter_us > g_max_jitter_us) {
        g_max_jitter_us = abs_jitter_us;
    }
    double avg_jitter_us = g_sum_jitter_us / (double)g_total_fired;
    uint64_t fired_count = g_total_fired;
    double max_j = g_max_jitter_us;
    pthread_mutex_unlock(&g_jobs_mu);

#ifdef __QNXNTO__
    const bool is_rtos = true;
    const int prio = RT_ACTUATOR_PRIO;
    if (g_slog_buf) {
        slog2f(g_slog_buf, 0, SLOG2_INFO,
               "[OptiSort-RT] FIRE nozzle=%d item=%d mat=%s jitter=%.2f us gpio=%.2f us (stress=%d, %s)",
               nozzle, item_id, material, signed_jitter_us, (double)gpio_ns / 1000.0, g_stress_target, origin);
    }
#else
    const bool is_rtos = false;
    const int prio = 0;
#endif

    char out[768];
    snprintf(out, sizeof(out),
             "{\"event\":\"FIRE_NOZZLE\",\"item_id\":%d,\"material\":\"%s\","
             "\"nozzle\":%d,\"delay_us\":%llu,\"jitter_us\":%.2f,\"abs_jitter_us\":%.2f,"
             "\"avg_jitter_us\":%.2f,\"max_jitter_us\":%.2f,\"total_fired\":%llu,"
             "\"stress_threads\":%d,\"rtos\":%s,\"prio\":%d,\"origin\":\"%s\","
             "\"gpio\":%s,\"gpio_us\":%.2f,\"late_decision\":%s,\"os\":\"%s\"}\n",
             item_id, material, nozzle,
             (unsigned long long)delay_us,
             signed_jitter_us, abs_jitter_us, avg_jitter_us, max_j,
             (unsigned long long)fired_count,
             g_stress_target,
             is_rtos ? "true" : "false",
             prio, origin,
             gpio_ns ? "true" : "false", (double)gpio_ns / 1000.0,
             late_decision ? "true" : "false",
             g_os_banner);
    send_json_line(out);
}

#ifdef __QNXNTO__
static int slot_nozzle(int slot_idx) {
    int nozzle = 0;
    pthread_mutex_lock(&g_jobs_mu);
    if (slot_idx >= 0 && slot_idx < MAX_SLOTS && g_jobs[slot_idx].in_use) nozzle = g_jobs[slot_idx].nozzle;
    pthread_mutex_unlock(&g_jobs_mu);
    return nozzle;
}
#endif

/*
 * Background CPU / Cache / Syscall Stress Storm Worker
 * Simulates heavy concurrent factory workload (vision logging, telemetry compression, network I/O).
 * On QNX 8.0, this runs at priority 10 and is immediately preempted by the prio-63 actuator pulse.
 */
static void *stress_worker_fn(void *arg) {
    int worker_id = (int)(intptr_t)arg;
    char name[16];
    snprintf(name, sizeof(name), "stress_%02d", worker_id);
    optisort_name_thread(name);
#ifdef __QNXNTO__
    optisort_set_prio(SCHED_RR, STRESS_WORKER_PRIO);
#endif

    const size_t buf_sz = 256 * 1024; /* 256 KB cache-thrash buffer per thread */
    uint8_t *scratch = (uint8_t *)malloc(buf_sz);
    if (!scratch) return NULL;
    memset(scratch, (uint8_t)(worker_id + 17), buf_sz);

    uint64_t acc = 0x9E3779B97F4A7C15ULL ^ (uint64_t)worker_id;
    while (g_running) {
        if (worker_id >= g_stress_target) {
            struct timespec idle_ts = {0, 25000000L}; /* 25 ms sleep while disabled */
            nanosleep(&idle_ts, NULL);
            continue;
        }
        /* Burn CPU + thrash L2/memory + syscall pressure */
        for (size_t i = 0; i < buf_sz; i += 64) {
            acc ^= ((uint64_t)scratch[i] + 0x9E3779B9ULL + (acc << 6) + (acc >> 2));
            scratch[i] = (uint8_t)(acc & 0xFF);
        }
        __atomic_fetch_add(&g_stress_ops, 1, __ATOMIC_RELAXED);
#ifndef __QNXNTO__
        /* Brief host yield so macOS WebGL/Chrome rendering cores aren't 100% starved */
        struct timespec yield_ts = {0, 1500000L};
        nanosleep(&yield_ts, NULL);
#endif
    }

    free(scratch);
    return NULL;
}

#ifdef __QNXNTO__
static void arm_valve_close(int nozzle) {
    if (nozzle < 1 || nozzle > OPTISORT_NUM_NOZZLES || !g_valve_timer_ok[nozzle]) return;
    uint64_t ms = hw_valve_pulse_ms();
    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    its.it_value.tv_sec = (time_t)(ms / 1000ULL);
    its.it_value.tv_nsec = (long)((ms % 1000ULL) * 1000000ULL);
    timer_settime(g_valve_timer[nozzle], 0, &its, NULL);
}

/*
 * QNX 8.0 Deterministic Microkernel Actuator Thread
 * Blocks directly on MsgReceivePulse() at SCHED_FIFO priority 63.
 * Woken directly by the QNX 8.0 microkernel timer interrupt via SIGEV_PULSE.
 * The valve GPIO goes high first; bookkeeping and telemetry come after.
 */
static void *qnx_rt_actuator_thread(void *arg) {
    (void)arg;
    optisort_name_thread("actuator_rt");
    optisort_set_prio(SCHED_FIFO, RT_ACTUATOR_PRIO);

    struct _pulse pulse;
    while (g_running) {
        int rcvid = MsgReceivePulse(g_chid, &pulse, sizeof(pulse), NULL);
        uint64_t wake_ns = monotonic_ns();
        if (rcvid == -1) {
            if (errno == EINTR) continue;
            break;
        }
        if (pulse.code == PULSE_SHUTDOWN) {
            break;
        }
        if (pulse.code == PULSE_ACTUATOR_FIRE) {
            int slot_idx = pulse.value.sival_int;
            int nozzle = slot_nozzle(slot_idx);
            uint64_t gpio_ns = hw_valve_open(nozzle);
            if (gpio_ns) arm_valve_close(nozzle);
            record_and_emit_fire(slot_idx, wake_ns, gpio_ns);
        } else if (pulse.code == PULSE_VALVE_CLOSE) {
            hw_valve_close(pulse.value.sival_int);
        }
    }
    return NULL;
}

int schedule_sort_abs(int item_id, const char *material, int nozzle, uint64_t target_ns, const char *origin) {
    uint64_t now_ns = monotonic_ns();
    /* Already late: arm the timer for "now" (fires immediately) but keep the requested target as
     * scheduled_ns, so the jitter reported at fire time contains the full lateness. */
    bool late = target_ns < now_ns;
    uint64_t arm_ns = late ? now_ns : target_ns;
    if (arm_ns == 0) arm_ns = 1; /* an all-zero it_value would disarm the timer instead of firing it */

    pthread_mutex_lock(&g_jobs_mu);
    int slot = -1;
    for (int i = 0; i < MAX_SLOTS; i++) {
        if (!g_jobs[i].in_use) {
            slot = i;
            break;
        }
    }
    if (slot < 0) {
        pthread_mutex_unlock(&g_jobs_mu);
        return -1;
    }

    if (!g_jobs[slot].timer_created) {
        struct sigevent ev;
        SIGEV_PULSE_INIT(&ev, g_coid,
                         g_fixed_prio_bug ? STRESS_WORKER_PRIO : RT_ACTUATOR_PRIO,
                         PULSE_ACTUATOR_FIRE, slot);
        if (timer_create(CLOCK_MONOTONIC, &ev, &g_jobs[slot].qnx_timer) != 0) {
            pthread_mutex_unlock(&g_jobs_mu);
            return -1;
        }
        g_jobs[slot].timer_created = true;
    }

    g_jobs[slot].in_use       = true;
    g_jobs[slot].item_id      = item_id;
    g_jobs[slot].nozzle       = nozzle;
    g_jobs[slot].scheduled_ns = target_ns;
    g_jobs[slot].delay_us     = late ? 0 : (target_ns - now_ns) / 1000ULL;
    g_jobs[slot].late_decision = late;
    snprintf(g_jobs[slot].material, sizeof(g_jobs[slot].material), "%s", material ? material : "UNKNOWN");
    sanitize_token_str(g_jobs[slot].material);
    snprintf(g_jobs[slot].origin, sizeof(g_jobs[slot].origin), "%s", origin ? origin : "BRIDGE");

    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    its.it_value.tv_sec  = (time_t)(arm_ns / 1000000000ULL);
    its.it_value.tv_nsec = (long)(arm_ns % 1000000000ULL);

    /* Ask for a tolerance below the clock period, so the kernel does not round the expiry to a tick. */
    struct itimerspec tol;
    memset(&tol, 0, sizeof(tol));
    tol.it_value.tv_nsec = VALVE_TIMER_TOLERANCE_NS;
    if (timer_settime(g_jobs[slot].qnx_timer, TIMER_TOLERANCE, &tol, NULL) != 0) {
        static bool warned = false;
        if (!warned) perror("[QNX-RT] TIMER_TOLERANCE (using the default timer resolution)");
        warned = true;
    }

    int rc = timer_settime(g_jobs[slot].qnx_timer, TIMER_ABSTIME, &its, NULL);
    if (rc != 0) {
        g_jobs[slot].in_use = false;
    }
    pthread_mutex_unlock(&g_jobs_mu);
    return rc;
}

#else
/*
 * Host dev build timer thread (not QNX): plain nanosleep(), UI development only.
 */
static void *posix_timer_wait_fn(void *arg) {
    int slot = (int)(intptr_t)arg;

    uint64_t target_ns = 0;
    bool valid = false;
    pthread_mutex_lock(&g_jobs_mu);
    if (slot >= 0 && slot < MAX_SLOTS && g_jobs[slot].in_use) {
        target_ns = g_jobs[slot].scheduled_ns;
        valid = true;
    }
    pthread_mutex_unlock(&g_jobs_mu);

    if (!valid) return NULL;

    uint64_t now_ns = monotonic_ns();
    if (target_ns > now_ns) {
        uint64_t diff_ns = target_ns - now_ns;
        struct timespec req;
        req.tv_sec  = (time_t)(diff_ns / 1000000000ULL);
        req.tv_nsec = (long)(diff_ns % 1000000000ULL);
        nanosleep(&req, NULL);
    }

    uint64_t actual_ns = monotonic_ns();
    record_and_emit_fire(slot, actual_ns, 0);
    return NULL;
}

int schedule_sort_abs(int item_id, const char *material, int nozzle, uint64_t target_ns, const char *origin) {
    uint64_t now_ns = monotonic_ns();
    bool late = target_ns < now_ns; /* the timer thread skips the sleep; scheduled_ns keeps the requested target */

    pthread_mutex_lock(&g_jobs_mu);
    int slot = -1;
    for (int i = 0; i < MAX_SLOTS; i++) {
        if (!g_jobs[i].in_use) {
            slot = i;
            break;
        }
    }
    if (slot < 0) {
        pthread_mutex_unlock(&g_jobs_mu);
        return -1;
    }
    g_jobs[slot].in_use       = true;
    g_jobs[slot].item_id      = item_id;
    g_jobs[slot].nozzle       = nozzle;
    g_jobs[slot].scheduled_ns = target_ns;
    g_jobs[slot].delay_us     = late ? 0 : (target_ns - now_ns) / 1000ULL;
    g_jobs[slot].late_decision = late;
    snprintf(g_jobs[slot].material, sizeof(g_jobs[slot].material), "%s", material ? material : "UNKNOWN");
    sanitize_token_str(g_jobs[slot].material);
    snprintf(g_jobs[slot].origin, sizeof(g_jobs[slot].origin), "%s", origin ? origin : "BRIDGE");
    pthread_mutex_unlock(&g_jobs_mu);

    pthread_t tid;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int rc = pthread_create(&tid, &attr, posix_timer_wait_fn, (void *)(intptr_t)slot);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        pthread_mutex_lock(&g_jobs_mu);
        g_jobs[slot].in_use = false;
        pthread_mutex_unlock(&g_jobs_mu);
        return -1;
    }
    return 0;
}
#endif

/* Minimal fast JSON key extractors (zero external library dependency for QNX target portability) */
static bool extract_json_str(const char *line, const char *key, char *out, size_t out_sz) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p = strchr(p, '"');
    if (!p) return false;
    p++;
    const char *e = strchr(p, '"');
    if (!e) return false;
    size_t n = (size_t)(e - p);
    if (n >= out_sz) n = out_sz - 1;
    memcpy(out, p, n);
    out[n] = '\0';
    return true;
}

static bool extract_json_int64(const char *line, const char *key, int64_t *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    char *endp = NULL;
    errno = 0;
    long long v = strtoll(p, &endp, 10);
    if (endp == p || errno == ERANGE) return false; /* no digits, or does not fit int64 */
    *out = (int64_t)v;
    return true;
}

/* Copies a raw JSON number token (for echoing a client timestamp back unchanged). */
static bool extract_json_number_token(const char *line, const char *key, char *out, size_t out_sz) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    size_t n = 0;
    while (p[n] && strchr("0123456789.eE+-", p[n]) && n + 1 < out_sz) n++;
    if (n == 0) return false;
    memcpy(out, p, n);
    out[n] = '\0';
    return true;
}

static int capabilities_json(char *buf, size_t n) {
    return snprintf(buf, n, "{\"gpio\":%s,\"camapi\":%s,\"tflite\":%s,\"vision\":true,\"sensor_gate\":%s}",
                    hw_gpio_online() ? "true" : "false",
                    camera_qnx_available() ? "true" : "false",
                    g_tflite_ok ? "true" : "false",
                    g_sensor_gate ? "true" : "false");
}

static void emit_status(void) {
    pthread_mutex_lock(&g_jobs_mu);
    uint64_t total = g_total_fired;
    double avg_j = total > 0 ? (g_sum_jitter_us / (double)total) : 0.0;
    double max_j = g_max_jitter_us;
    pthread_mutex_unlock(&g_jobs_mu);

#ifdef __QNXNTO__
    const bool is_rtos = true;
    const int prio = RT_ACTUATOR_PRIO;
    uint64_t cps = g_cycles_per_sec;
#else
    const bool is_rtos = false;
    const int prio = 0;
    uint64_t cps = 1000000000ULL;
#endif

    char hw[512], vis[256], caps[160];
    hw_status_json(hw, sizeof(hw));
    vision_status_json(vis, sizeof(vis));
    capabilities_json(caps, sizeof(caps));
    belt_geometry_t geo;
    belt_geometry_get(&geo);

    char buf[2048];
    snprintf(buf, sizeof(buf),
             "{\"event\":\"STATUS\",\"rtos\":%s,\"prio\":%d,\"os\":\"%s\","
             "\"stress_threads\":%d,\"total_fired\":%llu,"
             "\"avg_jitter_us\":%.2f,\"max_jitter_us\":%.2f,"
             "\"cycles_per_sec\":%llu,\"belt_speed_m_s\":%.3f,"
             "\"tx_dropped\":%llu,\"camera\":\"%s\",\"caps\":%s,\"hw\":%s,\"vision\":%s}\n",
             is_rtos ? "true" : "false",
             prio, g_os_banner, g_stress_target,
             (unsigned long long)total, avg_j, max_j,
             (unsigned long long)cps, geo.belt_speed_m_s,
             (unsigned long long)tx_dropped_count(), camera_qnx_describe(), caps, hw, vis);
    send_json_line(buf);
}

/* 1 Hz telemetry: thermal, distance sensor, vision rate, our stress workload throughput. */
static void *telemetry_thread(void *arg) {
    (void)arg;
    optisort_name_thread("telemetry");
    optisort_set_prio(SCHED_RR, PRIO_TELEMETRY);
    uint64_t last_ops = g_stress_ops;
    while (g_running) {
        sleep(1);
        uint64_t ops = g_stress_ops;
        char hw[512], vis[256];
        hw_status_json(hw, sizeof(hw));
        vision_status_json(vis, sizeof(vis));
        char buf[1024];
        snprintf(buf, sizeof(buf),
                 "{\"event\":\"TELEMETRY\",\"t_qnx_ns\":%llu,\"stress_threads\":%d,"
                 "\"stress_ops_per_s\":%llu,\"tx_dropped\":%llu,\"hw\":%s,\"vision\":%s}\n",
                 (unsigned long long)monotonic_ns(), g_stress_target,
                 (unsigned long long)(ops - last_ops), (unsigned long long)tx_dropped_count(), hw, vis);
        last_ops = ops;
        send_json_line(buf);
    }
    return NULL;
}

/* Physical presence sensor (PIR / break-beam) edge -> eject the last object the camera saw. */
static void on_presence_edge(uint64_t edge_ns) {
    char material[16] = "";
    int nozzle = 0;
    bool have = vision_last_object(material, sizeof(material), &nozzle, 3000000000ULL);
    belt_geometry_t geo;
    belt_geometry_get(&geo);
    bool scheduled = false;
    if (g_sensor_gate && have) {
        double dist = fmax(0.0, geo.nozzle_x_m[nozzle] - geo.sensor_x_m);
        double speed = geo.belt_speed_m_s > 0.05 ? geo.belt_speed_m_s : 0.05;
        static int s_seq = 0;
        scheduled = schedule_sort_abs(200000 + (++s_seq), material, nozzle,
                                      edge_ns + (uint64_t)(dist / speed * 1e9), "GPIO_SENSOR") == 0;
        hw_servo_point(nozzle);
    }
    char out[256];
    snprintf(out, sizeof(out),
             "{\"event\":\"SENSOR_TRIGGER\",\"t_qnx_ns\":%llu,\"material\":\"%s\",\"nozzle\":%d,\"scheduled\":%s}\n",
             (unsigned long long)edge_ns, have ? material : "", have ? nozzle : 0, scheduled ? "true" : "false");
    send_json_line(out);
}

static vision_fmt_t parse_fmt(const char *s, int *bpp) {
    if (strcmp(s, "BGRA") == 0) { *bpp = 4; return VFMT_BGRA; }
    if (strcmp(s, "RGB") == 0)  { *bpp = 3; return VFMT_RGB; }
    if (strcmp(s, "YUYV") == 0) { *bpp = 2; return VFMT_YUYV; }
    if (strcmp(s, "UYVY") == 0) { *bpp = 2; return VFMT_UYVY; }
    *bpp = 4;
    return VFMT_RGBA;
}

/* Constant-time token compare over the whole zero-padded buffers. */
static bool token_matches(const char *given) {
    unsigned char d = 0;
    for (size_t i = 0; i < TOKEN_BUF; i++) d |= (unsigned char)(given[i] ^ g_token[i]);
    return d == 0;
}

static bool auth_line_ok(const char *line) {
    char cmd[32] = {0};
    char tok[TOKEN_BUF];
    memset(tok, 0, sizeof(tok));
    if (!extract_json_str(line, "cmd", cmd, sizeof(cmd)) || strcmp(cmd, "AUTH") != 0) return false;
    extract_json_str(line, "token", tok, sizeof(tok)); /* up to TOKEN_MAX+1 chars: a longer one can never match */
    bool ok = token_matches(tok);
    memset(tok, 0, sizeof(tok));
    return ok;
}

/* Returns the number of raw payload bytes that follow this line (FRAME), else 0.
 * *drop_conn is set when the stream cannot be kept in sync and the connection must be closed. */
static size_t handle_command_line(const char *line, vision_frame_t *pending_frame, bool *drop_conn) {
    char cmd[32] = {0};
    if (!extract_json_str(line, "cmd", cmd, sizeof(cmd))) {
        return 0;
    }

    if (strcmp(cmd, "AUTH") == 0) {
        send_json_line("{\"event\":\"AUTH\",\"ok\":true}\n"); /* already authenticated (or no token set) */
        emit_status();
    } else if (strcmp(cmd, "PING") == 0 || strcmp(cmd, "STATUS") == 0) {
        emit_status();
    } else if (strcmp(cmd, "RESET_STATS") == 0) {
        pthread_mutex_lock(&g_jobs_mu);
        g_total_fired = 0;
        g_sum_jitter_us = 0.0;
        g_max_jitter_us = 0.0;
        pthread_mutex_unlock(&g_jobs_mu);
        emit_status();
    } else if (strcmp(cmd, "SET_STRESS") == 0) {
        int64_t thrs = 0;
        if (extract_json_int64(line, "threads", &thrs)) {
            if (thrs < 0) thrs = 0;
            if (thrs > MAX_STRESS_THRS) thrs = MAX_STRESS_THRS;
            g_stress_target = (int)thrs;
        }
        emit_status();
    } else if (strcmp(cmd, "SET_BELT") == 0) {
        int64_t mm_s = 0;
        if (extract_json_int64(line, "speed_mm_s", &mm_s) && mm_s >= 50 && mm_s <= 10000) {
            pthread_mutex_lock(&g_geo_mu);
            g_geo.belt_speed_m_s = (double)mm_s / 1000.0;
            pthread_mutex_unlock(&g_geo_mu);
        }
    } else if (strcmp(cmd, "SYNC") == 0) {
        char tc[40] = "0";
        extract_json_number_token(line, "t_client", tc, sizeof(tc));
        char out[160];
        snprintf(out, sizeof(out), "{\"event\":\"SYNC\",\"t_client\":%s,\"t_qnx_ns\":%llu}\n",
                 tc, (unsigned long long)monotonic_ns());
        send_json_line(out);
    } else if (strcmp(cmd, "SCHEDULE_SORT") == 0) {
        int64_t item_id = 0, nozzle = 1, delay_us = 100000;
        char material[24] = "UNKNOWN";
        extract_json_int64(line, "item_id", &item_id);
        extract_json_int64(line, "nozzle", &nozzle);
        extract_json_int64(line, "delay_us", &delay_us);
        extract_json_str(line, "material", material, sizeof(material));
        sanitize_token_str(material);
        if (delay_us < 1000) delay_us = 1000;
        if (delay_us > 10000000) delay_us = 10000000;
        if (nozzle < 1 || nozzle > OPTISORT_NUM_NOZZLES) nozzle = 1;
        schedule_sort_abs((int)item_id, material, (int)nozzle,
                          monotonic_ns() + (uint64_t)delay_us * 1000ULL, "BRIDGE");
        hw_servo_point((int)nozzle);
    } else if (strcmp(cmd, "FRAME") == 0) {
        int64_t w = 0, h = 0, len = 0, seq = 0, ts = 0, live = 0, gate = 1;
        char fmt[8] = "RGBA";
        bool have_len = extract_json_int64(line, "len", &len);
        bool have_w = extract_json_int64(line, "w", &w);
        bool have_h = extract_json_int64(line, "h", &h);
        extract_json_int64(line, "seq", &seq);
        extract_json_int64(line, "ts_ns", &ts);
        extract_json_int64(line, "live", &live);
        extract_json_int64(line, "gate", &gate);
        extract_json_str(line, "fmt", fmt, sizeof(fmt));
        memset(pending_frame, 0, sizeof(*pending_frame)); /* width == 0: payload is consumed and ignored */
        /* Without a usable length we cannot tell where the payload ends, and a huge one must not make
         * us swallow unbounded data: either way the stream is lost, so close the connection. */
        if (!have_len || len < 0 || len > MAX_FRAME_BYTES) {
            *drop_conn = true;
            return 0;
        }
        if (len == 0) return 0;
        int bpp = 4;
        vision_fmt_t vf = parse_fmt(fmt, &bpp);
        /* Bound w and h first (then w*h*bpp <= 4096*4096*4 cannot overflow), then compare with len. */
        if (have_w && have_h && w >= 2 && w <= MAX_DIM && h >= 2 && h <= MAX_DIM && w * h * bpp == len) {
            pending_frame->fmt = vf;
            pending_frame->width = (int)w;
            pending_frame->height = (int)h;
            pending_frame->stride = (int)(w * bpp);
            pending_frame->seq = (uint32_t)seq;
            pending_frame->ts_ns = ts > 0 ? (uint64_t)ts : 0;
            pending_frame->live = live != 0;
            pending_frame->gate = gate != 0;
            pending_frame->source = "net";
        }
        return (size_t)len;
    }
    return 0;
}

/* One bridge connection: newline-delimited JSON commands, FRAME commands carry a binary payload.
 * With a token set, nothing is attached to the TX path (so nothing is sent) until AUTH succeeded. */
static void serve_client(int cfd, uint8_t *frame_buf) {
    char line[4096];
    size_t line_len = 0;
    size_t payload_left = 0, payload_have = 0, payload_total = 0;
    vision_frame_t frame;
    memset(&frame, 0, sizeof(frame));
    uint8_t rbuf[65536];
    bool authed = !g_token_set;
    uint64_t auth_deadline_ns = monotonic_ns() + AUTH_TIMEOUT_NS;

    if (authed) {
        tx_attach(cfd);
        emit_status();
    }

    while (g_running) {
        if (!authed) {
            uint64_t now = monotonic_ns();
            if (now >= auth_deadline_ns) {
                fprintf(stderr, "[QNX-RT] auth timeout: closing connection\n");
                return;
            }
            struct pollfd pfd = {cfd, POLLIN, 0};
            int pr = poll(&pfd, 1, (int)((auth_deadline_ns - now) / 1000000ULL) + 1);
            if (pr < 0 && errno == EINTR) continue;
            if (pr <= 0) continue; /* timeout is handled at the top of the loop */
        }
        ssize_t n = recv(cfd, rbuf, sizeof(rbuf), 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        size_t i = 0;
        while (i < (size_t)n) {
            if (payload_left > 0) {
                size_t take = (size_t)n - i < payload_left ? (size_t)n - i : payload_left;
                memcpy(frame_buf + payload_have, rbuf + i, take); /* payload_total <= MAX_FRAME_BYTES */
                payload_have += take;
                payload_left -= take;
                i += take;
                if (payload_left == 0) {
                    if (frame.width > 0) {
                        if (frame.ts_ns == 0) frame.ts_ns = monotonic_ns();
                        frame.data = frame_buf;
                        frame.data_len = payload_total;
                        vision_submit_frame(&frame);
                    }
                    payload_have = payload_total = 0;
                }
                continue;
            }
            char c = (char)rbuf[i++];
            if (c == '\n' || line_len >= sizeof(line) - 1) {
                bool too_long = c != '\n';
                line[line_len] = '\0';
                if (!authed) {
                    if (too_long || !auth_line_ok(line)) {
                        fprintf(stderr, "[QNX-RT] auth failed: closing connection\n");
                        direct_send(cfd, "{\"event\":\"AUTH\",\"ok\":false}\n");
                        return;
                    }
                    authed = true;
                    tx_attach(cfd);
                    send_json_line("{\"event\":\"AUTH\",\"ok\":true}\n");
                    emit_status();
                    line_len = 0;
                    continue;
                }
                if (too_long) {
                    line_len = 0; /* oversized line: drop it */
                } else {
                    if (line_len > 2) {
                        bool drop = false;
                        size_t follow = handle_command_line(line, &frame, &drop);
                        if (drop) {
                            fprintf(stderr, "[QNX-RT] bad FRAME length: closing connection\n");
                            return;
                        }
                        if (follow > 0) {
                            payload_left = payload_total = follow;
                            payload_have = 0;
                        }
                    }
                    line_len = 0;
                }
            } else {
                line[line_len++] = c;
            }
        }
    }
}

static void print_usage(const char *argv0) {
    printf("usage: %s [--port N] [--bind ADDR] [--token STR] [--stress N] [--fixed-prio-hazard]\n"
           "          [--camera UNIT] [--belt-camera] [--list-cameras]\n"
           "          [--tflite-model FILE --tflite-labels FILE]\n"
           "          [--sensor-gate] [--no-gpio] [--valve1 GPIO] [--valve2 GPIO] [--valve3 GPIO]\n"
           "          [--valve-ms MS] [--servo GPIO] [--presence GPIO] [--us-trig GPIO] [--us-echo GPIO]\n"
           "          [--thermal PATH]\n"
           "  --bind ADDR   IPv4 address to listen on (default 0.0.0.0; QEMU port forwarding needs it)\n"
           "  --token STR   shared secret: the first line of every connection must be\n"
           "                {\"cmd\":\"AUTH\",\"token\":\"STR\"} (max %d chars, no quote or backslash).\n"
           "                Falls back to env OPTISORT_TOKEN (preferred: argv is visible in ps).\n"
           "                Without a token anybody who can reach the port controls the valves.\n",
           argv0, TOKEN_MAX);
    fputs(camera_qnx_usage(), stdout);
    fputs(frame_dump_usage(), stdout);
}

int main(int argc, char **argv) {
    int port = DEFAULT_PORT;
    hw_config_t hw_cfg;
    hw_config_defaults(&hw_cfg);
    bool list_cameras = false;
    const char *token_arg = NULL;

    for (int i = 1; i < argc; i++) {
        int used = hw_parse_arg(&hw_cfg, argc, argv, i);
        if (used == 0) used = camera_qnx_parse_arg(argc, argv, i);
        if (used == 0) used = frame_dump_parse_arg(argc, argv, i);
        if (used > 0) {
            i += used - 1;
        } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--bind") == 0 && i + 1 < argc) {
            g_bind_addr = argv[++i];
        } else if (strcmp(argv[i], "--token") == 0 && i + 1 < argc) {
            token_arg = argv[++i];
        } else if (strcmp(argv[i], "--stress") == 0 && i + 1 < argc) {
            int s = atoi(argv[++i]);
            if (s < 0) s = 0;
            if (s > MAX_STRESS_THRS) s = MAX_STRESS_THRS;
            g_stress_target = s;
        } else if (strcmp(argv[i], "--camera") == 0 && i + 1 < argc) {
            g_camera_unit = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--belt-camera") == 0) {
            g_belt_camera = true;
        } else if (strcmp(argv[i], "--list-cameras") == 0) {
            list_cameras = true;
        } else if (strcmp(argv[i], "--tflite-model") == 0 && i + 1 < argc) {
            g_tflite_model = argv[++i];
        } else if (strcmp(argv[i], "--tflite-labels") == 0 && i + 1 < argc) {
            g_tflite_labels = argv[++i];
        } else if (strcmp(argv[i], "--sensor-gate") == 0) {
            g_sensor_gate = true;
        } else if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            print_usage(argv[0]);
            return 0;
        }
#ifdef __QNXNTO__
        else if (strcmp(argv[i], "--fixed-prio-hazard") == 0) {
            g_fixed_prio_bug = true;
        }
#endif
    }

    if (list_cameras) {
        camera_list_units();
        return 0;
    }

    if (!token_arg) token_arg = getenv("OPTISORT_TOKEN");
    if (token_arg && token_arg[0]) {
        if (strlen(token_arg) > TOKEN_MAX || strchr(token_arg, '"') || strchr(token_arg, '\\')) {
            fprintf(stderr, "error: token must be at most %d characters and contain no quote or backslash\n", TOKEN_MAX);
            return 2;
        }
        memset(g_token, 0, sizeof(g_token));
        memcpy(g_token, token_arg, strlen(token_arg));
        g_token_set = true;
    }
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    if (inet_pton(AF_INET, g_bind_addr, &addr.sin_addr) != 1) {
        fprintf(stderr, "error: --bind expects an IPv4 address, got '%s'\n", g_bind_addr);
        return 2;
    }

    signal(SIGPIPE, SIG_IGN);
    optisort_name_thread("tcp_link");
    optisort_set_prio(SCHED_RR, PRIO_LINK);

    struct utsname uts;
    if (uname(&uts) == 0) {
#ifdef __QNXNTO__
        snprintf(g_os_banner, sizeof(g_os_banner),
                 "%.40s %.40s %.40s (%.40s | Microkernel SCHED_FIFO Prio %d + SIGEV_PULSE)",
                 uts.sysname, uts.release, uts.machine, uts.nodename, RT_ACTUATOR_PRIO);
#else
        snprintf(g_os_banner, sizeof(g_os_banner),
                 "%.40s %.40s %.40s (host dev build, not QNX)",
                 uts.sysname, uts.release, uts.machine);
#endif
    } else {
        snprintf(g_os_banner, sizeof(g_os_banner), "Unknown OS");
    }

#ifdef __QNXNTO__
    g_cycles_per_sec = SYSPAGE_ENTRY(qtime)->cycles_per_sec;

    slog2_buffer_set_config_t slog_cfg;
    memset(&slog_cfg, 0, sizeof(slog_cfg));
    slog_cfg.num_buffers = 1;
    slog_cfg.buffer_set_name = "optisort_qnx8";
    slog_cfg.verbosity_level = SLOG2_INFO;
    slog_cfg.buffer_config[0].buffer_name = "actuator_rt";
    slog_cfg.buffer_config[0].num_pages = 4;
    if (slog2_register(&slog_cfg, &g_slog_buf, 0) == 0) {
        slog2f(g_slog_buf, 0, SLOG2_INFO,
               "QNX-OptiSort XR RT Controller started on %s (cycles/s=%llu)",
               g_os_banner, (unsigned long long)g_cycles_per_sec);
    }

    unsigned ch_flags = _NTO_CHF_DISCONNECT;
    if (g_fixed_prio_bug) {
        ch_flags |= _NTO_CHF_FIXED_PRIORITY; /* Disables QNX message-driven priority inheritance */
    }
    g_chid = ChannelCreate(ch_flags);
    if (g_chid == -1) {
        perror("ChannelCreate failed");
        return 1;
    }
    g_coid = ConnectAttach(ND_LOCAL_NODE, 0, g_chid, _NTO_SIDE_CHANNEL, 0);
    if (g_coid == -1) {
        perror("ConnectAttach failed");
        return 1;
    }
#endif

    hw_init(&hw_cfg, on_presence_edge);

#ifdef __QNXNTO__
    /* One kernel timer per valve: closes it valve_ms after it opened, through the same channel. */
    for (int n = 1; n <= OPTISORT_NUM_NOZZLES; n++) {
        struct sigevent ev;
        SIGEV_PULSE_INIT(&ev, g_coid, RT_ACTUATOR_PRIO, PULSE_VALVE_CLOSE, n);
        g_valve_timer_ok[n] = hw_gpio_online() && timer_create(CLOCK_MONOTONIC, &ev, &g_valve_timer[n]) == 0;
    }

    pthread_t rt_tid;
    if (pthread_create(&rt_tid, NULL, qnx_rt_actuator_thread, NULL) != 0) {
        perror("pthread_create qnx_rt_actuator_thread failed");
        return 1;
    }
#endif

    vision_init();
    frame_dump_init();
    if (g_tflite_model) {
        g_tflite_ok = tflite_classifier_init(g_tflite_model, g_tflite_labels) == 0;
    }
    vision_start_thread();
    if (g_camera_unit > 0) {
        camera_qnx_start(g_camera_unit, g_belt_camera);
    }

    /* Pre-spawn background stress worker pool (dormant when g_stress_target == 0) */
    pthread_t stress_tids[MAX_STRESS_THRS];
    for (int i = 0; i < MAX_STRESS_THRS; i++) {
        pthread_create(&stress_tids[i], NULL, stress_worker_fn, (void *)(intptr_t)i);
    }
    pthread_t tx_tid;
    if (pthread_create(&tx_tid, NULL, sender_thread, NULL) != 0) {
        perror("pthread_create sender_thread failed");
        return 1;
    }
    pthread_detach(tx_tid);
    pthread_t tel_tid;
    if (pthread_create(&tel_tid, NULL, telemetry_thread, NULL) == 0) pthread_detach(tel_tid);

    uint8_t *frame_buf = (uint8_t *)malloc(MAX_FRAME_BYTES);
    if (!frame_buf) {
        perror("malloc frame buffer");
        return 1;
    }

    int srv_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (srv_fd < 0) {
        perror("socket");
        return 1;
    }
    int opt = 1;
    setsockopt(srv_fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    addr.sin_port = htons((uint16_t)port);

    if (bind(srv_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        return 1;
    }
    if (listen(srv_fd, 4) < 0) {
        perror("listen");
        return 1;
    }

    char caps[160];
    capabilities_json(caps, sizeof(caps));
    printf("================================================================\n");
    printf(" QNX-OptiSort XR | Real-Time Actuator Controller\n");
    printf(" OS Kernel : %s\n", g_os_banner);
    printf(" Listening : %s:%d  (Initial Stress Workers: %d)\n", g_bind_addr, port, g_stress_target);
    printf(" Access    : %s\n", g_token_set ? "token required (first line must be AUTH)" : "OPEN, NO TOKEN");
    if (!g_token_set) {
        fprintf(stderr, "[QNX-RT] WARNING: no access token set (--token STR or OPTISORT_TOKEN): anybody who can reach %s:%d "
                        "can fire the valves. Set a token before exposing this port.\n", g_bind_addr, port);
    }
    printf(" Features  : %s camera=%s\n", caps, camera_qnx_describe());
    printf("================================================================\n");
    fflush(stdout);

    while (g_running) {
        struct sockaddr_in cli_addr;
        socklen_t cli_len = sizeof(cli_addr);
        int cfd = accept(srv_fd, (struct sockaddr *)&cli_addr, &cli_len);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }
        int nodelay = 1;
        setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));

        int keepalive = 1;
        setsockopt(cfd, SOL_SOCKET, SO_KEEPALIVE, &keepalive, sizeof(keepalive));
        struct timeval snd_to = {TX_STALL_MS / 1000, (TX_STALL_MS % 1000) * 1000};
        setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &snd_to, sizeof(snd_to));

        /* Clients are served one at a time: the previous one is gone (or was cut off by the sender)
         * before this one is accepted, and nothing is sent to it until it has authenticated. */
        serve_client(cfd, frame_buf);
        tx_detach(cfd); /* no more sends on cfd, sender out of send() ... */
        close(cfd);     /* ... and only now is the fd closed, by its owner */
    }

    close(srv_fd);
    free(frame_buf);
    return 0;
}
