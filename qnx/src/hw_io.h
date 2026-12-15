/*
 * QNX-OptiSort XR — physical I/O on a Raspberry Pi 4/5 running QNX 8.0.
 *
 * Talks to the resource managers that ship in the QNX 8.0 Quick Start image:
 *   /dev/gpio/msg   rpi-gpio resource manager   (https://gitlab.com/qnx/projects/rpi-gpio)
 *   /dev/thermal    rpi-thermal resource manager (https://gitlab.com/qnx/projects/rpi-thermal)
 * through the librpi_gpio client from https://gitlab.com/qnx/projects/hardware-component-samples.
 *
 * Everything degrades gracefully: on QEMU (no /dev/gpio) and on the host dev build every
 * call is a no-op and the status reports "gpio": false.
 */
#ifndef OPTISORT_HW_IO_H
#define OPTISORT_HW_IO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "optisort.h"

typedef struct {
    int      valve_pin[OPTISORT_NUM_NOZZLES + 1]; /* BCM GPIO per nozzle (index 1..3), -1 = none: LED, relay or solenoid driver */
    unsigned valve_pulse_ms;                      /* how long a valve stays open                                             */
    int      servo_pin;                           /* SG90 diverter flap on a hardware-PWM pin (GPIO18), -1 = none            */
    int      servo_angle[OPTISORT_NUM_NOZZLES + 1];
    int      presence_pin;                        /* PIR (HC-SR501) or IR break-beam, rising edge = object, -1 = none       */
    int      us_trig_pin;                         /* HC-SR04 ultrasonic trigger, -1 = none                                   */
    int      us_echo_pin;                         /* HC-SR04 echo (through the 5V->3.3V divider)                             */
    const char *thermal_path;                     /* rpi_thermal node                                                        */
} hw_config_t;

void hw_config_defaults(hw_config_t *cfg);

/* Parses one "--gpio-*" style option. Returns how many argv entries it consumed (0 = not ours). */
int hw_parse_arg(hw_config_t *cfg, int argc, char **argv, int i);

/* on_presence is called from the sensor thread (prio 40) for every debounced rising edge. */
int hw_init(const hw_config_t *cfg, void (*on_presence)(uint64_t edge_ns));

bool hw_gpio_online(void);

/* Actuator fast path (called from the prio-63 thread). Returns the time spent in the GPIO
 * MsgSend in ns, or 0 when no valve is wired for that nozzle. */
uint64_t hw_valve_open(int nozzle);
void     hw_valve_close(int nozzle);
unsigned hw_valve_pulse_ms(void);

/* Pre-position the diverter flap for the next item (non-RT path). */
void hw_servo_point(int nozzle);

double hw_thermal_c(void);   /* NAN when /dev/thermal is not there */
double hw_distance_cm(void); /* NAN when no HC-SR04 or no echo     */

/* Appends a JSON object body for the STATUS/TELEMETRY events, e.g. {"gpio":true,...}. */
int hw_status_json(char *buf, size_t n);

#endif
