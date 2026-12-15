/*
 * QNX-OptiSort XR — Raspberry Pi GPIO / PWM / sensors / thermal on QNX 8.0.
 * See hw_io.h. Wiring (BCM numbering, defaults, all overridable on the command line):
 *
 *   valve / LED / relay  nozzle 1 METAL   GPIO17 (pin 11)
 *                        nozzle 2 PLASTIC GPIO27 (pin 13)
 *                        nozzle 3 HAZARD  GPIO22 (pin 15)
 *   SG90 diverter servo                   GPIO18 (pin 12, hardware PWM, 50 Hz M/S mode)
 *   PIR / IR break-beam presence sensor   GPIO23 (pin 16)
 *   HC-SR04 trigger / echo                GPIO24 (pin 18) / GPIO25 (pin 22, via divider)
 */
#ifdef __QNXNTO__
#define _QNX_SOURCE
#endif
#define _POSIX_C_SOURCE 200809L

#include "hw_io.h"

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifdef __QNXNTO__
#include <sys/neutrino.h>
#include "../third_party/rpi_gpio/public/rpi_gpio.h"
#endif

static hw_config_t      g_cfg;
static bool             g_gpio_online = false;
static bool             g_servo_online = false;
static volatile uint64_t g_valve_opens = 0;
static volatile uint64_t g_presence_count = 0;
static volatile uint64_t g_last_presence_ns = 0;
static volatile double  g_distance_cm = NAN;
static int              g_last_servo_nozzle = 0;
static void           (*g_on_presence)(uint64_t) = NULL;

static pthread_mutex_t  g_thermal_mu = PTHREAD_MUTEX_INITIALIZER;
static double           g_thermal_c = NAN;
static uint64_t         g_thermal_read_ns = 0;

void hw_config_defaults(hw_config_t *cfg) {
    memset(cfg, 0, sizeof(*cfg));
    cfg->valve_pin[0] = -1;
    cfg->valve_pin[1] = 17;
    cfg->valve_pin[2] = 27;
    cfg->valve_pin[3] = 22;
    cfg->valve_pulse_ms = 40;
    cfg->servo_pin = 18;
    cfg->servo_angle[0] = 90;
    cfg->servo_angle[1] = 30;
    cfg->servo_angle[2] = 90;
    cfg->servo_angle[3] = 150;
    cfg->presence_pin = 23;
    cfg->us_trig_pin = 24;
    cfg->us_echo_pin = 25;
    cfg->thermal_path = "/dev/thermal";
}

int hw_parse_arg(hw_config_t *cfg, int argc, char **argv, int i) {
    const char *a = argv[i];
    bool has_val = (i + 1 < argc);
    if (strcmp(a, "--no-gpio") == 0) {
        for (int n = 0; n <= OPTISORT_NUM_NOZZLES; n++) cfg->valve_pin[n] = -1;
        cfg->servo_pin = cfg->presence_pin = cfg->us_trig_pin = cfg->us_echo_pin = -1;
        return 1;
    }
    if (!has_val) return 0;
    int v = atoi(argv[i + 1]);
    if (strcmp(a, "--valve1") == 0)        { cfg->valve_pin[1] = v; return 2; }
    if (strcmp(a, "--valve2") == 0)        { cfg->valve_pin[2] = v; return 2; }
    if (strcmp(a, "--valve3") == 0)        { cfg->valve_pin[3] = v; return 2; }
    if (strcmp(a, "--valve-ms") == 0)      { cfg->valve_pulse_ms = (unsigned)(v > 0 ? v : 1); return 2; }
    if (strcmp(a, "--servo") == 0)         { cfg->servo_pin = v; return 2; }
    if (strcmp(a, "--presence") == 0)      { cfg->presence_pin = v; return 2; }
    if (strcmp(a, "--us-trig") == 0)       { cfg->us_trig_pin = v; return 2; }
    if (strcmp(a, "--us-echo") == 0)       { cfg->us_echo_pin = v; return 2; }
    if (strcmp(a, "--thermal") == 0)       { cfg->thermal_path = argv[i + 1]; return 2; }
    return 0;
}

bool hw_gpio_online(void) { return g_gpio_online; }
unsigned hw_valve_pulse_ms(void) { return g_cfg.valve_pulse_ms; }

/* ------------------------------------------------------------------------- */
#ifdef __QNXNTO__

static int valve_pin_for(int nozzle) {
    if (nozzle < 1 || nozzle > OPTISORT_NUM_NOZZLES) return -1;
    return g_cfg.valve_pin[nozzle];
}

#define EV_PRESENCE 1u
#define EV_ECHO     2u

static int g_sensor_chid = -1;
static int g_sensor_coid = -1;

uint64_t hw_valve_open(int nozzle) {
    int pin = valve_pin_for(nozzle);
    if (!g_gpio_online || pin < 0) return 0;
    uint64_t t0 = monotonic_ns();
    /* MsgSend to the GPIO resource manager: it inherits our priority 63 while it serves us. */
    rpi_gpio_output(pin, GPIO_HIGH);
    uint64_t t1 = monotonic_ns();
    __atomic_fetch_add(&g_valve_opens, 1, __ATOMIC_RELAXED);
    return (t1 - t0) ? (t1 - t0) : 1;
}

void hw_valve_close(int nozzle) {
    int pin = valve_pin_for(nozzle);
    if (!g_gpio_online || pin < 0) return;
    rpi_gpio_output(pin, GPIO_LOW);
}

void hw_servo_point(int nozzle) {
    if (!g_servo_online || nozzle < 1 || nozzle > OPTISORT_NUM_NOZZLES) return;
    if (nozzle == g_last_servo_nozzle) return;
    g_last_servo_nozzle = nozzle;
    /* SG90: 2.5 % duty = 0 deg, 12.5 % = 180 deg at 50 Hz (same mapping as the QNX servo sample). */
    float duty = 2.5f + (float)g_cfg.servo_angle[nozzle] * (10.0f / 180.0f);
    rpi_gpio_set_pwm_duty_cycle(g_cfg.servo_pin, duty);
}

static void send_us_trigger(void) {
    rpi_gpio_output(g_cfg.us_trig_pin, GPIO_HIGH);
    nanospin_ns(10000); /* 10 us trigger pulse */
    rpi_gpio_output(g_cfg.us_trig_pin, GPIO_LOW);
}

/*
 * Sensor thread (SCHED_FIFO 40). The GPIO resource manager turns pin edges into pulses on our
 * private channel (rpi_gpio_add_event_detect -> MsgRegisterEvent + SIGEV_PULSE). The channel is
 * created with _NTO_CHF_FIXED_PRIORITY so a pulse can never drag this thread's priority around.
 */
static void *sensor_thread(void *arg) {
    (void)arg;
    optisort_name_thread("sensors_gpio");
    optisort_set_prio(SCHED_FIFO, PRIO_SENSORS);

    const bool us_on = (g_cfg.us_trig_pin >= 0 && g_cfg.us_echo_pin >= 0);
    const uint64_t ping_period_ns = 100000000ULL; /* 10 Hz */
    const uint64_t echo_timeout_ns = 30000000ULL;  /* ~5 m round trip */
    uint64_t next_ping = monotonic_ns();
    uint64_t ping_sent = 0, echo_rise = 0;
    int echo_edges = 0;

    for (;;) {
        uint64_t now = monotonic_ns();
        if (us_on && now >= next_ping) {
            if (ping_sent && echo_edges < 2) g_distance_cm = NAN; /* previous ping got no echo */
            send_us_trigger();
            ping_sent = monotonic_ns();
            echo_edges = 0;
            echo_rise = 0;
            next_ping = ping_sent + ping_period_ns;
            now = ping_sent;
        }
        uint64_t wake_at = us_on ? next_ping : now + 500000000ULL;
        if (us_on && ping_sent && echo_edges < 2 && ping_sent + echo_timeout_ns < wake_at) {
            wake_at = ping_sent + echo_timeout_ns;
        }
        uint64_t timeout = (wake_at > now) ? (wake_at - now) : 1000ULL;
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &timeout, NULL);

        struct _pulse p;
        int rc = MsgReceivePulse(g_sensor_chid, &p, sizeof(p), NULL);
        uint64_t t = monotonic_ns();
        if (rc == -1) {
            if (errno == ETIMEDOUT || errno == EINTR) continue;
            perror("[hw] sensor MsgReceivePulse");
            break;
        }
        if (p.code != _PULSE_CODE_MINAVAIL) continue;

        if ((unsigned)p.value.sival_int == EV_PRESENCE) {
            if (t - g_last_presence_ns < 50000000ULL) continue; /* 50 ms debounce */
            g_last_presence_ns = t;
            __atomic_fetch_add(&g_presence_count, 1, __ATOMIC_RELAXED);
            if (g_on_presence) g_on_presence(t);
        } else if ((unsigned)p.value.sival_int == EV_ECHO && ping_sent) {
            /* First edge after a ping is the rising edge, second the falling edge (as in the HC-SR04 sample). */
            if (echo_edges == 0) {
                echo_rise = t;
                echo_edges = 1;
            } else if (echo_edges == 1) {
                echo_edges = 2;
                double us = (double)(t - echo_rise) / 1000.0;
                double cm = us / 58.0;
                g_distance_cm = (cm >= 2.0 && cm <= 400.0) ? cm : NAN;
            }
        }
    }
    return NULL;
}

int hw_init(const hw_config_t *cfg, void (*on_presence)(uint64_t)) {
    g_cfg = *cfg;
    g_on_presence = on_presence;

    if (access("/dev/gpio/msg", F_OK) != 0) {
        printf("[hw] /dev/gpio/msg not found: GPIO disabled (QEMU or no rpi-gpio resource manager)\n");
        return 0;
    }

    bool any = false;
    for (int n = 1; n <= OPTISORT_NUM_NOZZLES; n++) {
        int pin = g_cfg.valve_pin[n];
        if (pin < 0) continue;
        if (rpi_gpio_setup(pin, GPIO_OUT) == GPIO_SUCCESS) {
            rpi_gpio_output(pin, GPIO_LOW);
            any = true;
        } else {
            fprintf(stderr, "[hw] valve %d on GPIO%d: setup failed\n", n, pin);
            g_cfg.valve_pin[n] = -1;
        }
    }
    g_gpio_online = any;

    if (g_cfg.servo_pin >= 0) {
        if (rpi_gpio_setup_pwm(g_cfg.servo_pin, 50, GPIO_PWM_MODE_MS) == GPIO_SUCCESS) {
            g_servo_online = true;
            g_gpio_online = true;
            hw_servo_point(2);
        } else {
            fprintf(stderr, "[hw] servo on GPIO%d: PWM setup failed\n", g_cfg.servo_pin);
            g_cfg.servo_pin = -1;
        }
    }

    bool need_sensor_thread = false;
    if (g_cfg.presence_pin >= 0 || (g_cfg.us_trig_pin >= 0 && g_cfg.us_echo_pin >= 0)) {
        g_sensor_chid = ChannelCreate(_NTO_CHF_PRIVATE | _NTO_CHF_FIXED_PRIORITY);
        g_sensor_coid = (g_sensor_chid >= 0)
                            ? ConnectAttach(0, 0, g_sensor_chid, _NTO_SIDE_CHANNEL, 0)
                            : -1;
        if (g_sensor_coid < 0) {
            perror("[hw] sensor channel");
            g_cfg.presence_pin = g_cfg.us_trig_pin = g_cfg.us_echo_pin = -1;
        }
    }
    if (g_cfg.presence_pin >= 0) {
        if (rpi_gpio_setup_pull(g_cfg.presence_pin, GPIO_IN, GPIO_PUD_DOWN) == GPIO_SUCCESS &&
            rpi_gpio_add_event_detect(g_cfg.presence_pin, g_sensor_coid, GPIO_RISING, EV_PRESENCE) == GPIO_SUCCESS) {
            need_sensor_thread = true;
            g_gpio_online = true;
        } else {
            fprintf(stderr, "[hw] presence sensor on GPIO%d: setup failed\n", g_cfg.presence_pin);
            g_cfg.presence_pin = -1;
        }
    }
    if (g_cfg.us_trig_pin >= 0 && g_cfg.us_echo_pin >= 0) {
        if (rpi_gpio_setup(g_cfg.us_trig_pin, GPIO_OUT) == GPIO_SUCCESS &&
            rpi_gpio_setup_pull(g_cfg.us_echo_pin, GPIO_IN, GPIO_PUD_OFF) == GPIO_SUCCESS &&
            rpi_gpio_add_event_detect(g_cfg.us_echo_pin, g_sensor_coid, GPIO_RISING | GPIO_FALLING, EV_ECHO) == GPIO_SUCCESS) {
            rpi_gpio_output(g_cfg.us_trig_pin, GPIO_LOW);
            need_sensor_thread = true;
            g_gpio_online = true;
        } else {
            fprintf(stderr, "[hw] HC-SR04 on GPIO%d/%d: setup failed\n", g_cfg.us_trig_pin, g_cfg.us_echo_pin);
            g_cfg.us_trig_pin = g_cfg.us_echo_pin = -1;
        }
    }
    if (need_sensor_thread) {
        pthread_t tid;
        if (pthread_create(&tid, NULL, sensor_thread, NULL) != 0) {
            perror("[hw] sensor thread");
        } else {
            pthread_detach(tid);
        }
    }

    printf("[hw] GPIO %s: valves=%d/%d/%d servo=%d presence=%d hc-sr04=%d/%d pulse=%ums\n",
           g_gpio_online ? "ONLINE" : "offline",
           g_cfg.valve_pin[1], g_cfg.valve_pin[2], g_cfg.valve_pin[3], g_cfg.servo_pin,
           g_cfg.presence_pin, g_cfg.us_trig_pin, g_cfg.us_echo_pin, g_cfg.valve_pulse_ms);
    return 0;
}

#else /* ---------------------- host dev build: no hardware ---------------------- */

uint64_t hw_valve_open(int nozzle) { (void)nozzle; return 0; }
void hw_valve_close(int nozzle) { (void)nozzle; }
void hw_servo_point(int nozzle) { (void)nozzle; (void)g_last_servo_nozzle; }

int hw_init(const hw_config_t *cfg, void (*on_presence)(uint64_t)) {
    g_cfg = *cfg;
    g_on_presence = on_presence;
    (void)g_servo_online;
    (void)g_last_presence_ns;
    return 0;
}

#endif

double hw_thermal_c(void) {
    uint64_t now = monotonic_ns();
    pthread_mutex_lock(&g_thermal_mu);
    if (g_cfg.thermal_path && now - g_thermal_read_ns > 1000000000ULL) {
        g_thermal_read_ns = now;
        double t = NAN;
        int fd = open(g_cfg.thermal_path, O_RDONLY);
        if (fd >= 0) {
            char buf[32];
            ssize_t n = read(fd, buf, sizeof(buf) - 1); /* text value, no NUL terminator */
            close(fd);
            if (n > 0) {
                buf[n] = '\0';
                char *end = NULL;
                double v = strtod(buf, &end);
                if (end != buf && v > -40.0 && v < 150.0) t = v;
            }
        }
        g_thermal_c = t;
    }
    double out = g_thermal_c;
    pthread_mutex_unlock(&g_thermal_mu);
    return out;
}

double hw_distance_cm(void) { return g_distance_cm; }

static void fmt_num_or_null(char *dst, size_t n, double v, int decimals) {
    if (isnan(v)) snprintf(dst, n, "null");
    else snprintf(dst, n, "%.*f", decimals, v);
}

int hw_status_json(char *buf, size_t n) {
    char therm[24], dist[24];
    fmt_num_or_null(therm, sizeof(therm), hw_thermal_c(), 2);
    fmt_num_or_null(dist, sizeof(dist), hw_distance_cm(), 1);
    return snprintf(buf, n,
                    "{\"gpio\":%s,\"valves\":[%d,%d,%d],\"valve_ms\":%u,\"servo\":%d,"
                    "\"presence\":%d,\"presence_count\":%llu,\"hc_sr04\":[%d,%d],"
                    "\"distance_cm\":%s,\"thermal_c\":%s,\"valve_opens\":%llu}",
                    g_gpio_online ? "true" : "false",
                    g_cfg.valve_pin[1], g_cfg.valve_pin[2], g_cfg.valve_pin[3], g_cfg.valve_pulse_ms,
                    g_cfg.servo_pin, g_cfg.presence_pin,
                    (unsigned long long)g_presence_count,
                    g_cfg.us_trig_pin, g_cfg.us_echo_pin, dist, therm,
                    (unsigned long long)g_valve_opens);
}
