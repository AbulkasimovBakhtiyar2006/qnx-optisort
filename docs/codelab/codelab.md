id: qnx8-optisort-xr-deterministic-sorting
title: Building a Deterministic Vision-to-Actuator Conveyor Controller on QNX 8.0 with WebXR
summary: Learn how to build a hard-deadline pneumatic actuator controller for high-speed robotic waste sorting using QNX 8.0 SCHED_FIFO priorities, SIGEV_PULSE kernel timers, slog2, secpol, and a WebXR digital twin.
authors: QNX-OptiSort XR Team
categories: Robotics & Industrial
tags: intermediate
platforms: QEMU
published: 2026-12-15
featured: true
status: published

# Building a Deterministic Vision-to-Actuator Conveyor Controller on QNX 8.0

<!-- ------------------------ -->
## Overview & Why RTOS Determinism Matters on a Conveyor
Duration: 04:00

In industrial recycling plants, optical waste-sorting conveyors run at **2.4 to 3.2 m/s**. An overhead camera inspects raw pixels over an illumination zone and schedules a downstream compressed-air nozzle (`800–1800 mm` away) to fire inside a narrow **&plusmn;5.8 ms (&plusmn;14 mm)** blast window.

If the valve opens late, the jet blasts empty air *after* the plastic bottle or lithium battery has already passed. The actuator therefore has a hard deadline, and it must keep meeting it while the same machine is busy with logging, network telemetry and frame buffering.

In this Codelab, you will build **QNX-OptiSort XR**:
1. A native **QNX SDP 8.0 Real-Time C Controller** (`qnx_sorter_rt.c`) utilizing `ChannelCreate()`, `timer_create(CLOCK_MONOTONIC, &SIGEV_PULSE)`, `MsgReceivePulse()`, `SCHED_FIFO` priority `63`, and `slog2`.
2. A **QNX 8.0 `secpol` policy** and **`mkifs` buildfile** isolating the real-time actuator domain.
3. A **Pixel-Only Computer Vision + Meta Quest 3S WebXR Digital Twin** that counts, for every ejection, whether your own actuator thread on the QNX 8.0 target fired inside the deadline window.

<!-- ------------------------ -->
## Architecture & Pixel-Only Optical Isolation
Duration: 05:00

To faithfully replicate a physical industrial camera (or a wearable Meta Quest 3S headset camera), the Computer Vision pipeline is strictly isolated from the 3D physics state:

```console
[3D Conveyor / Physical Camera]
       │  Raw 256×160 RGBA Pixels ONLY (getImageData)
       ▼
[Pixel-Only CV Filter Engine]  (Specular Metallicity / Sobel / Spectral HSV)
       │  Calibrated Optical Trigger: { material, nozzle, delay_us }
       ▼
[QNX 8.0 Microkernel (:9100)]  timer_create(CLOCK_MONOTONIC) ──► SIGEV_PULSE (Prio 63)
       │                                                               │
       └────────────── FIRE_NOZZLE { jitter_us } ◄── MsgReceivePulse() ┘
```

<!-- ------------------------ -->
## Writing the QNX 8.0 Kernel Pulse Actuator Loop
Duration: 10:00

Instead of user-space `nanosleep()` polling, QNX 8.0 lets the kernel timer interrupt deliver a lightweight 16-byte **Pulse** directly into a microkernel IPC channel, immediately preempting lower-priority CPU stress threads:

```c
#include <sys/neutrino.h>
#include <sys/slog2.h>
#include <sched.h>
#include <time.h>

#define PULSE_ACTUATOR_FIRE (_PULSE_CODE_MINAVAIL + 1)
#define RT_ACTUATOR_PRIO    63

// 1. Create IPC channel WITHOUT _NTO_CHF_FIXED_PRIORITY so priority inheritance stays active
int chid = ChannelCreate(_NTO_CHF_DISCONNECT);
int coid = ConnectAttach(ND_LOCAL_NODE, 0, chid, _NTO_SIDE_CHANNEL, 0);

// 2. Arm an absolute monotonic kernel timer that fires a priority-63 pulse
struct sigevent ev;
SIGEV_PULSE_INIT(&ev, coid, RT_ACTUATOR_PRIO, PULSE_ACTUATOR_FIRE, slot_id);
timer_t tmr;
timer_create(CLOCK_MONOTONIC, &ev, &tmr);

struct itimerspec its = {0};
its.it_value.tv_sec  = target_ns / 1000000000ULL;
its.it_value.tv_nsec = target_ns % 1000000000ULL;
timer_settime(tmr, TIMER_ABSTIME, &its, NULL);
```

Inside the dedicated `SCHED_FIFO` priority-63 actuator thread, `MsgReceivePulse()` blocks until the kernel timer delivers the pulse; at priority 63 the thread preempts our own lower-priority stress workers:

```c
struct _pulse pulse;
while (running) {
    if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == 0 &&
        pulse.code == PULSE_ACTUATOR_FIRE) {
        uint64_t actual_ns = monotonic_ns();
        // Kernel timer delivers a pulse to our prio-63 thread
        fire_pneumatic_valve(pulse.value.sival_int, actual_ns);
    }
}
```

<!-- ------------------------ -->
## Hardening with QNX 8.0 Security Policies (secpol)
Duration: 05:00

QNX 8.0 enforces least-privilege security domains. In `qnx/secpol/optisort.secpol`, only `optisort_rt_t` is granted `priority:63` and port `:9100` binding:

```text
type optisort_rt_t;

allow optisort_rt_t self:ability {
    priority:63
    clockset
    net_bindport:9100
};
allow_attach optisort_rt_t /dev/slog2;
allow_link   optisort_rt_t /dev/socket;
```

<!-- ------------------------ -->
## Compiling with qcc & Booting QNX 8.0 on QEMU
Duration: 08:00

Source `qnxsdp-env.sh` from QNX SDP 8.0 and compile for `aarch64le` and `x86_64`:

```bash
source ~/qnx800/qnxsdp-env.sh
qcc -Vgcc_ntoaarch64le -O2 -Wall qnx/src/qnx_sorter_rt.c -lslog2 -lsocket -o build/qnx_sorter_rt_aarch64le
```

Generate and boot a QNX 8.0 QEMU target image with `mkqnximage`, forwarding TCP `:9100` (actuator stream) and `:8022` (SSH):

```bash
./scripts/provision_qnx8_docker.sh
./scripts/run_qnx8_qemu.sh
./scripts/deploy_to_qnx8.sh
```

On the QNX 8.0 guest shell, inspect live pulse logs at any time using `slog2info -w`.

<!-- ------------------------ -->
## Running the Deadline Monitor & Meta Quest 3S WebXR View
Duration: 05:00

Start the HTTPS/HTTP telemetry bridge on your host machine:

```bash
python3 server/bridge_server.py
```

(Optional: `make -C qnx host` builds a host dev build of the controller so you can work on the UI while QEMU is down. It is not QNX, and the dashboard does not time it.)

1. Open `http://localhost:8080` on desktop or `https://<YOUR_LAN_IP>:8443` inside **Meta Quest 3S Browser**.
2. Tap **ENTER VR FACTORY** to stand beside the conveyor in immersive VR (or toggle **LIVE CAMERA HUD** to test real metallic and plastic objects on your desk using the Specular, Sobel, and Spectral filters).
3. With the QNX 8.0 target connected (badge **QNX 8.0 :9100 Live**), raise **Background CPU Stress** to 8–16 threads of our own stress workload and watch the **Actuator Deadline Monitor**: it counts how many of your actuator thread's ejections land inside the window.

> Licence note: the QNX Everywhere non-commercial licence (section 4.6(i)) does not allow publishing performance evaluations of QNX itself or comparisons with other operating systems. Measuring **your own software**, as this step does, is fine.
