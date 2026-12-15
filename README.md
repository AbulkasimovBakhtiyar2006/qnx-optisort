# OptiSort

**Real-time waste sorting on QNX 8.0: the target classifies camera frames and opens the right air valve inside a ±5.8 ms window. A live 3D / WebXR digital twin shows every ejection.**

[![License: MIT](https://img.shields.io/badge/License-MIT-00e5ff.svg)](./LICENSE)
[![Target: QNX SDP 8.0](https://img.shields.io/badge/RTOS-QNX%20SDP%208.0-0072ff.svg)](https://qnx.software/en/developers/get-started/qnx-everywhere)
[![Platform: QEMU & Meta Quest 3S WebXR](https://img.shields.io/badge/XR-Meta%20Quest%203S%20WebXR-00e676.svg)](./web/index.html)

**Hackathon category:** Robotics & Medical (a real-time application where timing and safety are critical: a late valve lets a lithium-ion battery into the plastic stream).

**Demo video:** <!-- DEMO_VIDEO_URL --> · **Codelab:** [`docs/codelab/`](./docs/codelab/codelab.md) (also served at `/codelab/` by the bridge)

| Runs on QNX 8.0 (`qnx/`, C) | Runs on the host (Mac or PC) |
|---|---|
| Actuator thread (SCHED_FIFO 63) woken by kernel timer pulses, vision on camera frames, TCP link to the bridge, optional GPIO / camera code | Python bridge (`server/bridge_server.py`), web dashboard and WebXR digital twin (`web/`), trace converter, tests |

![OptiSort dashboard connected to QNX 8.0 in QEMU: the 3D sorting line with a count under each chute, the on-time result beside it, and the lateness of every valve opening against the 5.8 ms deadline below](./docs/images/dashboard.jpg)

*The dashboard connected to QNX 8.0 in QEMU. In QEMU some firings do miss the window: in runs of 60 ejections we saw 55 to 60 on time, and the result varies between runs.*

---

## Why a real-time OS here

At `2.4 m/s` a `±14 mm` blast zone is a `±5.8 ms` window. A general-purpose scheduler can let a busy machine delay the thread that opens the valve by more than that; on QNX the actuator runs at a fixed priority (63) above all our other threads and is woken by a kernel timer pulse, so the question we can actually measure is how often it still fires inside the window while our own stress threads load the CPUs.

```
 camera (browser, or Sensor Framework on the target)
     |  raw 160x100 RGBA frames, TCP :9100 (JSON lines + binary)
     v
 bridge_server.py (host)  <----- SSE / HTTP(S) ------>  dashboard, Quest browser
     |
     v   on QNX 8.0
 tcp_link (prio 20) --> vision (prio 30): classify, track, trigger gate
                          |  schedule the valve: timer_create + SIGEV_PULSE
                          v
                    actuator (SCHED_FIFO prio 63): MsgReceivePulse -> GPIO valve
                          |
                          +--> FIRE_NOZZLE event (lateness) --> sender thread --> bridge
```

## What was run, and what was not

* **Run:** the controller built for `aarch64le` and booted in QEMU (`mkqnximage` image, `qemu-system-aarch64`), with the bridge, the dashboard, the on-target vision fed by browser frames, and a `tracelogger` kernel trace captured from that QEMU target (`build/traces/`).
* **Compiled or written, never run on the target it is meant for:** Raspberry Pi GPIO valves, servo, PIR and HC-SR04 sensors (`hw_io.c`), the Sensor Framework camera (`camera_qnx.c`), MJPEG decoding, the TensorFlow Lite classifier, a physical conveyor with real valves. They degrade to "offline" on QEMU and have **not** been tested on hardware.
* **Not measured:** classification accuracy on real objects. The tool for it is `python3 tools/eval_classifier.py DATASET`; no accuracy figure is published here yet.
* **Not booted:** the example security policy and image buildfile (see the table below).

---

## Overview

In high-speed industrial recycling plants, optical conveyor sorters run at **2.4–3.4 m/s** and use compressed-air diverter nozzles to eject metal, PET plastic, and hazardous lithium-ion batteries into separate recovery chutes. At `2.4 m/s`, a `±14 mm` pneumatic blast zone gives the operating system a hard **±5.8 ms** firing deadline.

If the valve opens late, the air jet hits empty belt after the object has passed, and a lithium-ion battery ends up in the plastic stream. So the actuator controller must fire every valve inside its deadline window even while the same machine is busy with vision logging, telemetry and network I/O. That is a hard real-time requirement, which is what QNX 8.0 is built for.

**OptiSort** consists of:
1. **Pixel-Only Computer Vision (`web/js/cv_pipeline.js`)** — Operates strictly on raw `160×100` RGBA camera pixels (`getImageData`) from either an isolated overhead conveyor sensor or a **live physical camera (Meta Quest 3S headset / webcam)** with 4 real-time industrial vision filters (`RAW_HUD`, `SPECULAR_METAL`, `SOBEL_CONTOUR`, `SPECTRAL_HSV`) and **zero access** to 3D simulation object coordinates.
2. **Native QNX 8.0 Microkernel Real-Time Actuator Controller (`qnx/src/qnx_sorter_rt.c`)** — Uses QNX 8.0 IPC channels (`ChannelCreate`), kernel timers (`CLOCK_MONOTONIC`) delivering `SIGEV_PULSE` events directly into a `SCHED_FIFO` priority-63 actuator thread (`MsgReceivePulse`), timestamps from the monotonic clock and the system page (`SYSPAGE_ENTRY(qtime)`), and structured `slog2` logging (`slogger2`).
3. **Meta Quest 3S WebXR 3D Recycling Facility & Actuator Deadline Monitor (`web/js/factory_xr.js`, `web/js/benchmark_ui.js`)** — A digital twin of the sorting line that shows, for every ejection, whether **our own actuator thread on the QNX 8.0 target** fired inside the belt's deadline window, while our own 0–16 thread stress workload runs on the same target. Viewable on desktop or inside **Meta Quest 3S** (`immersive-vr` & `immersive-ar` passthrough).
4. **Interactive Step-by-Step QNX 8.0 Codelab (`docs/codelab/`)** — Built in both official `qnx/codelabs` (`claat`) Markdown and standalone interactive HTML.
5. **On-target vision (`qnx/src/vision.c`, `qnx/src/camera_qnx.c`)** — the same pixel classifier, blob tracker and trigger gate, ported to C and running on QNX. Frames come from **any camera**: a camera attached to the target through the QNX Sensor Framework (Pi Camera Module 3 or a USB webcam), or any camera the browser can open (MacBook webcam, Meta Quest, the digital twin's overhead camera) streamed to QNX over the `:9100` link. QNX classifies, schedules the valve against the frame's capture time and fires it, so camera → decision → valve is entirely on the RTOS. Optional TensorFlow Lite classifier (`qnx/src/tflite_classifier.cc`).
6. **Physical I/O on a Raspberry Pi (`qnx/src/hw_io.c`)** — the actuator thread drives real GPIO valves (LEDs, relays or solenoid drivers) from its priority-63 pulse handler, an SG90 servo pre-positions a diverter flap, a PIR / IR break-beam sensor and an HC-SR04 ultrasonic sensor arrive as GPIO-edge pulses, and the SoC temperature comes from `/dev/thermal`. Everything degrades to "offline" on QEMU.
7. **Kernel trace → Perfetto (`scripts/trace_qnx8.sh`, `tools/qnx_trace_to_perfetto.py`)** — one click on the dashboard captures a `tracelogger` trace on the target and shows, per CPU and per thread, what ran around each actuator wake-up and the actuator's READY → RUNNING latency. It reports how often the CPU the actuator started on had last been running one of our own stress workers; it does not promise that every wake-up preempts one (a capture can show few or none).

---

## QNX 8.0 APIs used

The rows below say where each API is used in the source. Only the QEMU target has been run (see above); rows about GPIO, the camera, MJPEG and TFLite describe code that has not run on that hardware.

| QNX 8.0 Component / API | Repository Location | Purpose |
|---|---|---|
| `ChannelCreate()`, `ConnectAttach()`, `MsgReceivePulse()` | [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | Priority-inheriting microkernel IPC channel receiving zero-allocation actuator pulses (plus `--fixed-prio-hazard` `_NTO_CHF_FIXED_PRIORITY` test flag) |
| `SIGEV_PULSE_INIT()` + `timer_create(CLOCK_MONOTONIC)` + `TIMER_ABSTIME` | [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | Kernel timer delivers a pulse straight to the actuator thread, so the valve time is an absolute `CLOCK_MONOTONIC` instant; the dashboard shows how late each firing really was |
| `pthread_setschedparam(SCHED_FIFO, prio=63)` for the actuator, `SCHED_RR prio=10` for our stress workers | [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | The actuator thread preempts our own 16-thread CPU/cache stress workload |
| `slog2_register()` / `slog2f()` (`<sys/slog2.h>`) | [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | Structured QNX 8.0 `slogger2` real-time actuation telemetry (`slog2info -w`) |
| `SYSPAGE_ENTRY(qtime)->cycles_per_sec` | [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | Hardware timer resolution discovery from the QNX 8.0 system page |
| `qcc -Vgcc_ntoaarch64le` & `-Vgcc_ntox86_64` | [`qnx/Makefile`](./qnx/Makefile), [`scripts/provision_qnx8_docker.sh`](./scripts/provision_qnx8_docker.sh) | QNX SDP 8.0 GCC 12 cross-compilation for ARM64 & x86_64 QEMU/hardware targets |
| `mkqnximage --type=qemu --arch=aarch64le` | [`scripts/provision_qnx8_docker.sh`](./scripts/provision_qnx8_docker.sh), [`scripts/run_qnx8_qemu.sh`](./scripts/run_qnx8_qemu.sh) | Generates and boots live QNX OS 8.0 on QEMU with `:9100` & `:8022` forwarding |
| QNX 8.0 `mkifs` buildfile (`procnto-smp-instr`, `io-sock`, `secpolpush`) | [`qnx/ifs/optisort_qnx800.build`](./qnx/ifs/optisort_qnx800.build) | **Untested template.** `./scripts/check_qnx_image.sh` compiles it with the SDK's `mkifs`; the image was never booted. The real image comes from `mkqnximage`. |
| `MsgSend()` to the **rpi-gpio resource manager** (`/dev/gpio/msg`) from the prio-63 thread, valve-close via a second kernel timer pulse | [`qnx/src/hw_io.c`](./qnx/src/hw_io.c), [`qnx/src/qnx_sorter_rt.c`](./qnx/src/qnx_sorter_rt.c) | The valve GPIO goes high inside the actuator's pulse handler; the resource manager inherits priority 63 while it serves us |
| `MsgRegisterEvent()` GPIO-edge pulses on a `_NTO_CHF_FIXED_PRIORITY` channel, `TimerTimeout()`, `nanospin_ns()` | [`qnx/src/hw_io.c`](./qnx/src/hw_io.c) | PIR / break-beam presence gate and HC-SR04 echo timing in a SCHED_FIFO 40 sensor thread |
| `/dev/thermal` (rpi-thermal resource manager) | [`qnx/src/hw_io.c`](./qnx/src/hw_io.c) | SoC temperature in the 1 Hz telemetry |
| QNX Sensor Framework `camera_open()` / `camera_enable_viewfinder_event()` / `camera_get_viewfinder_buffers()` | [`qnx/src/camera_qnx.c`](./qnx/src/camera_qnx.c) | Camera on the target, event mode, frames into the on-target classifier |
| `CAMERA_FRAMETYPE_JPEG` + libjpeg-turbo `tjDecompress2()` with DCT scaling | [`qnx/src/mjpeg_decode.c`](./qnx/src/mjpeg_decode.c), [`qnx/src/camera_qnx.c`](./qnx/src/camera_qnx.c) | MJPEG-only USB webcams: a 1280×720 frame is decoded straight to 320×180 for the vision |
| `camera_set_exposure_mode()`, `camera_set_manual_shutter_speed()`, `camera_set_manual_iso()`, `camera_set_ev_offset()` | [`qnx/src/camera_qnx.c`](./qnx/src/camera_qnx.c) | Fixed exposure, so the `SPECULAR_METAL` highlight threshold does not drift with auto exposure |
| On-target dataset capture (`--dump-dir`) | [`qnx/src/frame_dump.c`](./qnx/src/frame_dump.c), [`tools/train_tflite_classifier.py`](./tools/train_tflite_classifier.py) | The exact crops the TFLite model sees, pre-sorted by the pixel classifier, for training the material model |
| `tracelogger` + `traceprinter` (instrumented `procnto-smp-instr`) | [`scripts/trace_qnx8.sh`](./scripts/trace_qnx8.sh), [`tools/qnx_trace_to_perfetto.py`](./tools/qnx_trace_to_perfetto.py) | Kernel event trace of our threads (captured on the QEMU target), converted for Perfetto |
| `pthread_setname_np()` + per-thread `SCHED_FIFO`/`SCHED_RR` priorities (63 actuator, 40 sensors, 31 camera, 30 vision, 20 link, 12 telemetry, 10 stress) | [`qnx/src/optisort.h`](./qnx/src/optisort.h) | Named threads in `pidin` and in the trace; every other thread runs below the actuator (63), so network, vision and logging work cannot hold the CPU against it, although interrupts, the kernel and resource managers it calls (GPIO) still run in between |
| QNX 8.0 security policy (`secpol`) | [`qnx/secpol/optisort.secpol`](./qnx/secpol/optisort.secpol) | **Untested example.** Compiles with `secpolcompile` (`./scripts/check_qnx_image.sh`); never pushed to a running system. Gives `priority:63` to `optisort_rt_t` |

---

## Build & Run Instructions

### Specifications
* **QNX Version:** QNX Software Development Platform (SDP) **8.0** (*QNX Everywhere*)
* **Target:** **QEMU** (`aarch64le` or `x86_64` virtual target generated via `mkqnximage`, also compatible with Raspberry Pi 4/5 `aarch64le`)
* **Toolchain:** QNX SDP 8.0 `qcc` (`gcc_ntoaarch64le` / `gcc_ntox86_64`, GCC 12) + optional host `clang`/`gcc` for the UI dev build + Python 3.9+ for the HTTP/HTTPS WebXR bridge

### 1. Start the WebXR / SCADA Bridge
```bash
make -C qnx host          # optional host dev build: keeps the UI usable while QEMU is down
python3 server/bridge_server.py
```
The host dev build is **not QNX** and is only for developing the UI. The dashboard never times it or compares it with QNX: timing statistics appear only for events coming from the QNX 8.0 target on `:9100`.
* **Desktop Browser:** Open `http://localhost:8080`
* **Meta Quest 3S Headset (same Wi-Fi LAN):** Open `https://<YOUR_HOST_LAN_IP>:8443` in Meta Quest Browser, accept the self-signed local TLS prompt once, and click **Enter VR (Quest 3S)**. To try real objects, click **Webcam: Off** on the desktop page (it then reads **Webcam: Live**).
* **Interactive QNX 8.0 Codelab:** Open `http://localhost:8080/codelab/`

#### Network exposure and the token

The bridge can send commands to the controller and start a kernel trace, so it is closed by default:

| Setting | Default | Meaning |
|---|---|---|
| `OPTISORT_HTTP_BIND` | `127.0.0.1` | Address of the HTTP server (`:8080`, desktop). |
| `OPTISORT_HTTPS_BIND` | `0.0.0.0` | Address of the HTTPS server (`:8443`); it listens on the LAN because the Quest connects to it. |
| `OPTISORT_ALLOWED_HOSTS` | empty | Extra `Host` names (comma separated) besides `localhost`, `127.0.0.1`, `[::1]` and the machine's LAN IP. Requests with another `Host` get `403` (DNS rebinding). Add a name here if you open the dashboard by hostname. |
| `OPTISORT_TOKEN` | unset | Shared secret with the controller, see below. |
| `OPTISORT_HTTP_PORT`, `OPTISORT_HTTPS_PORT`, `OPTISORT_QNX_HOST`, `OPTISORT_QNX_PORT`, `OPTISORT_POSIX_PORT` | `8080`, `8443`, `127.0.0.1`, `9100`, `9101` | Ports and the controller address. |

There are no CORS headers. A `POST` that carries an `Origin` different from its `Host` gets `403`, `/api/cmd` needs `Content-Type: application/json` and a body of at most 64 KB, and invalid JSON, `NaN`/`Infinity` and non-numeric values get `400`. The self-signed TLS certificate is regenerated when it expires within 2 days or does not list the current LAN IP; its key file has mode `0600`.

**Token.** If `OPTISORT_TOKEN` is set, the bridge sends `{"cmd":"AUTH","token":"..."}` as the first line of every controller connection and passes the variable to the host dev build through its environment. The controller answers `{"event":"AUTH","ok":true|false}`; after `false` the bridge prints one message and retries every 10 s. The token is not logged and not sent to browsers. Start the controller with the same value, either `--token SECRET` or the `OPTISORT_TOKEN` environment variable (`scripts/deploy_to_qnx8.sh` passes the variable to the target through the remote environment, not the command line). The controller also has `--bind ADDR` to choose the address it listens on. Without the variable no `AUTH` line is sent. `python3 tools/smoke_test_link.py --token SECRET` does the same for the smoke test.

The token stops other machines and web pages from driving the controller; it is sent unencrypted over the `:9100` link, so on an untrusted network use an SSH tunnel.

### 2. Build & Run the Native QNX 8.0 Target in QEMU

#### Option A: Native Linux x86_64 Host with QNX SDP 8.0 Installed
```bash
source ~/qnx800/qnxsdp-env.sh
make -C qnx qnx

# Build and boot QNX 8.0 QEMU target (forwarding TCP :9100 and SSH :8022)
mkdir -p .qnx_setup/qemu_aarch64 && cd .qnx_setup/qemu_aarch64
mkqnximage --type=qemu --arch=aarch64le --build
cd ../..
./scripts/run_qnx8_qemu.sh

# In a second terminal, deploy and launch qnx_sorter_rt inside QNX 8.0:
./scripts/deploy_to_qnx8.sh
```

#### Option B: Automated Apple Silicon macOS Pipeline (OrbStack `linux/amd64` + Native `qemu-system-aarch64`)
1. Install macOS prerequisites (Rosetta 2, Homebrew, QEMU, OrbStack):
   ```bash
   ./scripts/install_mac_prereqs.sh
   ```
2. Download the **QNX Software Center for Linux** (`qnx-setup-*-linux.run`) from your [myQNX Portal](https://www.qnx.com/download/group.html?programid=29178) into `.qnx_setup/`, then run:
   ```bash
   ./scripts/provision_qnx8_docker.sh
   ```
3. Boot QNX 8.0 in QEMU and deploy `qnx_sorter_rt`:
   ```bash
   ./scripts/run_qnx8_qemu.sh
   # In a new terminal tab once QNX boots:
   ./scripts/deploy_to_qnx8.sh
   ```
   The running `bridge_server.py` automatically detects QNX 8.0 on `127.0.0.1:9100` and switches the dashboard badge to **`QNX 8.0 :9100 Live`**.

### 3. Build without logging in again (docker-mac)

`./scripts/build_qnx.sh` cross-compiles with whatever SDP it finds, without asking for myQNX credentials: a sourced local SDP, the official [docker-mac](https://gitlab.com/qnx/projects/docker-mac) container `qnx-build`, `~/qnx800` installed by QNX Software Center for macOS (plus *QNX SDP Host Tools (Linux 64-bit)*), or the `qnx800_opt` volume left by `provision_qnx8_docker.sh`.

```bash
./scripts/build_qnx.sh            # camera support is enabled automatically when the SDP has camapi
WITH_CAMAPI=1 ./scripts/provision_qnx8_docker.sh   # one-time: add the Sensor Framework camera API
```

### 4. Vision on QNX with any camera

On the dashboard, switch the Optical Sensor card to **QNX vision**. The browser then stops deciding: it streams raw 160×100 frames (the digital twin's overhead camera, or your webcam with **Webcam: Live**) to the target, and QNX classifies, schedules and fires. The browser keeps its clock synchronised with QNX (`SYNC`), so every frame carries its capture time on the QNX clock and the valve is scheduled against when the pixels were taken. Dashed white boxes on the camera view are what QNX saw.

A camera plugged into the target (Raspberry Pi):

```bash
# on the Pi, a USB webcam in YUYV through the Sensor Framework
sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera.conf &
./qnx_sorter_rt --list-cameras
./qnx_sorter_rt --camera 1            # add --belt-camera for a camera above a dark belt
```

**MJPEG-only webcams.** Most USB webcams stream YUYV only at 640×480 or below and MJPEG above it. The build turns MJPEG support on automatically when the SDP has `turbojpeg.h` (`make -C qnx info` shows `TURBOJPEG=1`; force with `TURBOJPEG=1|0`). Start the sensor service on the JPEG config, which needs `create_window = false` and `memory_allocator_type = from_sensor`:

```bash
sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera_jpeg.conf &
./qnx_sorter_rt --camera 1 --cam-mjpeg --cam-res 1280x720 --cam-fps 30
```

Raw formats are preferred when the camera offers them; `--cam-mjpeg` picks MJPEG first. libjpeg-turbo scales in the DCT, so each frame is decoded only down to the smallest size that still covers the 160×100 grid. Truncated USB frames are dropped; the decode time and the dropped-frame count appear in the dashboard's camera status.

**Fixed exposure.** `SPECULAR_METAL` finds metal by highlights above a luma threshold, and auto exposure moves that threshold every time a bright object enters the frame. Lock it:

```bash
./qnx_sorter_rt --camera 1 --shutter 1/500 --iso 200     # manual; --shutter alone = shutter priority
./qnx_sorter_rt --camera 1 --ev -0.7                      # or keep auto exposure, a bit darker
```

Values are clamped to what the camera reports it supports; cameras without manual exposure keep auto exposure and say so in the log.

**TensorFlow Lite classifier.** Build the TFLite port from [qnx-ports/build-files](https://github.com/qnx-ports/build-files) as in [ai-camera-app](https://gitlab.com/qnx/projects/ai-camera-app), then `make -C qnx qnx TFLITE_SRC=... TFLITE_BUILD=...` and run with `--tflite-model model.tflite --tflite-labels labels.txt`. A model exported from Teachable Machine with classes such as *metal / plastic / battery* works as is (labels are mapped to chutes by keyword).

To train a model on your own camera and objects, collect the crops the model will see, fix their labels, and train on the host:

```bash
# 1. on the target (or the host dev build fed by the browser webcam in "QNX vision" mode)
./qnx_sorter_rt --camera 1 --dump-dir /data/share/optisort/dataset --dump-every 3 --dump-max 3000
#    -> metal/ plastic/ hazard/ unknown/ with one PPM per detected object (the pixel classifier's guess)
# 2. copy the folder back, move wrongly guessed crops to the right folder
scp -r qnxuser@<pi-ip>:/data/share/optisort/dataset ./dataset
python3 tools/train_tflite_classifier.py dataset --check      # counts per label, no TensorFlow needed
# 3. train (pip install tensorflow pillow numpy) and deploy
python3 tools/train_tflite_classifier.py dataset -o build/model           # add --quantize for a uint8 model
./qnx_sorter_rt --camera 1 --tflite-model optisort_materials.tflite --tflite-labels labels.txt
```

Crops are written by the vision thread (priority 30) after the trigger gate, so dataset capture never delays an ejection. The crop and the input scaling match `tflite_classifier.cc`, so the model is trained on exactly what it sees on QNX.

### 5. Raspberry Pi 4/5 wiring (QNX 8.0 quick start image)

| Function | BCM GPIO (pin) | Option |
|---|---|---|
| Valve / LED / relay, chute 01 METAL | GPIO17 (11) | `--valve1` |
| Valve / LED / relay, chute 02 PLASTIC | GPIO27 (13) | `--valve2` |
| Valve / LED / relay, chute 03 LI-ION | GPIO22 (15) | `--valve3` |
| SG90 diverter servo (hardware PWM) | GPIO18 (12) | `--servo` |
| PIR HC-SR501 or IR break-beam | GPIO23 (16) | `--presence`, `--sensor-gate` |
| HC-SR04 trigger / echo (echo through a 5V→3.3V divider) | GPIO24 (18) / GPIO25 (22) | `--us-trig`, `--us-echo` |

Valve pulse length: `--valve-ms 40`. With `--sensor-gate`, a presence edge ejects the last object the camera classified. Deploy and point the bridge at the Pi:

```bash
./scripts/build_qnx.sh
QNX_HOST_ADDR=<pi-ip> QNX_SSH_PORT=22 QNX_SSH_USER=qnxuser ./scripts/deploy_to_qnx8.sh --camera 1 --sensor-gate
OPTISORT_QNX_HOST=<pi-ip> python3 server/bridge_server.py
```

### 6. Kernel trace in Perfetto

Dashboard → **Kernel trace → Capture 2 s trace → Open in Perfetto**, or from a shell:

```bash
./scripts/trace_qnx8.sh 2          # QEMU by default; QNX_HOST_ADDR=... for a Pi
```

Output goes to `build/traces/` (`*.json` for [ui.perfetto.dev](https://ui.perfetto.dev), `*.summary.json` with the actuator's READY → RUNNING latency).

### 7. Tests and smoke test

```bash
make -C tests                                  # project tests (see tests/Makefile for what they cover)
./scripts/check_qnx_image.sh                   # compiles the example secpol policy and mkifs buildfile with the QNX SDP (does not boot anything)
```

Smoke test against a running controller, without a browser:

```bash
python3 tools/smoke_test_link.py --port 9100   # STATUS, SYNC, frames -> VISION -> SORT_SCHEDULED -> FIRE_NOZZLE
```

---

## Built on QNX sample projects

| Project (gitlab.com/qnx) | Used for |
|---|---|
| [projects/hardware-component-samples](https://gitlab.com/qnx/projects/hardware-component-samples) | `librpi_gpio` client vendored in [`qnx/third_party/rpi_gpio`](./qnx/third_party/rpi_gpio) (Apache-2.0); LED, servo, PIR and HC-SR04 patterns in `hw_io.c` |
| [projects/rpi-gpio](https://gitlab.com/qnx/projects/rpi-gpio) | The GPIO resource manager on the target (`/dev/gpio/msg`) |
| [projects/rpi-thermal](https://gitlab.com/qnx/projects/rpi-thermal) | `/dev/thermal` read by the telemetry |
| [camera-projects/applications/camera_example2_events](https://gitlab.com/qnx/projects/camera-projects/applications/camera_example2_events) | Event-mode Sensor Framework camera in `camera_qnx.c` |
| [camera-projects/applications/mjpeg_example](https://gitlab.com/qnx/projects/camera-projects/applications/mjpeg_example) | `CAMERA_FRAMETYPE_JPEG` + libjpeg-turbo decoding in `mjpeg_decode.c`, `usb_camera_jpeg.conf` setup |
| [camera-projects/applications/camera-manual-exposure](https://gitlab.com/qnx/projects/camera-projects/applications/camera-manual-exposure) | Exposure mode / shutter / ISO / EV calls and their order in `camera_qnx.c` (`--shutter`, `--iso`, `--ev`) |
| [camera-projects/applications/camera-dump-frame-no-screen](https://gitlab.com/qnx/projects/camera-projects/applications/camera-dump-frame-no-screen) | Idea for `frame_dump.c`: we dump labelled model-input crops instead of raw buffers |
| [projects/ai-camera-app](https://gitlab.com/qnx/projects/ai-camera-app) | TensorFlow Lite on QNX build recipe for `tflite_classifier.cc` |
| [hypervisor/tools-for-qnx-hypervisor/perfetto](https://gitlab.com/qnx/hypervisor/tools-for-qnx-hypervisor/perfetto) | Starting point of `tools/qnx_trace_to_perfetto.py` |
| [projects/docker-mac](https://gitlab.com/qnx/projects/docker-mac) | macOS build environment supported by `scripts/build_qnx.sh` |

---

## What we measure (and what we don't)

Following the QNX Everywhere non-commercial licence (section 4.6(i)) and the organisers' guidance on the hackathon forum, this project publishes measurements of **our own software only**: how many of our actuator thread's ejections fire inside the deadline window on the QNX 8.0 target, and its worst lateness. It does not benchmark QNX itself and makes no comparison between QNX and any other operating system.

How to read the numbers:

* The lateness shown for an ejection includes late **decisions**: if the vision (or the browser) decides after the deadline, the firing is counted late even when the actuator thread itself woke on time. It is a measure of the whole chain, not of the scheduler alone.
* Network events (`FIRE_NOZZLE`, telemetry) are written to the socket by a separate sender thread, so a slow client cannot delay the actuator.
* The kernel trace measures the actuator's READY → RUNNING latency and which thread had last run on its CPU. In a 2 s capture on the QEMU target (one controller, 4 stress threads) the actuator woke 4 times, 3 of them on a CPU that had just been running one of our stress workers, with a READY → RUNNING time of 25 to 126 µs (median 47 µs). That is a small sample; capture your own with the button or the script above.
* Classification accuracy on real objects has **not been measured yet**; `python3 tools/eval_classifier.py DATASET` is the tool for it.

---

## License

Released under the [MIT License](./LICENSE).
