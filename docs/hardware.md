# Raspberry Pi, cameras and TensorFlow Lite

Optional hardware setup for OptiSort. None of it is needed for the QEMU demo: start with the [README](../README.md#quick-start).

> **Not tested on hardware.** The GPIO, sensor, camera, MJPEG and TensorFlow Lite code compiles or is written, but it has not been run on a real board yet. See [What was run, and what was not](../README.md#what-was-run-and-what-was-not).

Run `scripts/`, `tools/` and `make` commands from the repository root; run `./qnx_sorter_rt` on the target.

* [Raspberry Pi 4/5 wiring](#raspberry-pi-45-wiring)
* [Camera on the target](#camera-on-the-target)
* [MJPEG-only webcams](#mjpeg-only-webcams)
* [Fixed exposure](#fixed-exposure)
* [TensorFlow Lite classifier](#tensorflow-lite-classifier)

## Raspberry Pi 4/5 wiring

For the QNX 8.0 quick start image.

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

## Camera on the target

A camera plugged into the target (Raspberry Pi):

```bash
# on the Pi, a USB webcam in YUYV through the Sensor Framework
sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera.conf &
./qnx_sorter_rt --list-cameras
./qnx_sorter_rt --camera 1            # add --belt-camera for a camera above a dark belt
```

## MJPEG-only webcams

Most USB webcams stream YUYV only at 640×480 or below and MJPEG above it. The build turns MJPEG support on automatically when the SDP has `turbojpeg.h` (`make -C qnx info` shows `TURBOJPEG=1`; force with `TURBOJPEG=1|0`). Start the sensor service on the JPEG config, which needs `create_window = false` and `memory_allocator_type = from_sensor`:

```bash
sensor -U 521:521 -r /data/share/sensor -c /system/etc/config/sensor/usb/usb_camera_jpeg.conf &
./qnx_sorter_rt --camera 1 --cam-mjpeg --cam-res 1280x720 --cam-fps 30
```

Raw formats are preferred when the camera offers them; `--cam-mjpeg` picks MJPEG first. libjpeg-turbo scales in the DCT, so each frame is decoded only down to the smallest size that still covers the 160×100 grid. Truncated USB frames are dropped; the decode time and the dropped-frame count appear in the dashboard's camera status.

## Fixed exposure

`SPECULAR_METAL` finds metal by highlights above a luma threshold, and auto exposure moves that threshold every time a bright object enters the frame. Lock it:

```bash
./qnx_sorter_rt --camera 1 --shutter 1/500 --iso 200     # manual; --shutter alone = shutter priority
./qnx_sorter_rt --camera 1 --ev -0.7                      # or keep auto exposure, a bit darker
```

Values are clamped to what the camera reports it supports; cameras without manual exposure keep auto exposure and say so in the log.

## TensorFlow Lite classifier

Build the TFLite port from [qnx-ports/build-files](https://github.com/qnx-ports/build-files) as in [ai-camera-app](https://gitlab.com/qnx/projects/ai-camera-app), then `make -C qnx qnx TFLITE_SRC=... TFLITE_BUILD=...` and run with `--tflite-model model.tflite --tflite-labels labels.txt`. A model exported from Teachable Machine with classes such as *metal / plastic / battery* works as is (labels are mapped to chutes by keyword).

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
