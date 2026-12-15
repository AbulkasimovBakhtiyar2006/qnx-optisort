# QNX-OptiSort XR Makefile
# Builds:
#   1. Host dev build for UI development, not QNX (macOS / Linux): make host
#   2. QNX SDP 8.0 Native Targets (aarch64le & x86_64 via qcc):     make qnx
#
# Optional on-target features (QNX build):
#   - QNX Sensor Framework camera: enabled automatically when the SDP has
#     $(QNX_TARGET)/usr/include/camera/camera_api.h (package com.qnx.qnx800.target.sf.camapi).
#     Force off with CAMAPI=0.
#   - MJPEG webcams (libjpeg-turbo, as in .../camera-projects/applications/mjpeg_example): enabled
#     automatically with the camera when the SDP has $(QNX_TARGET)/usr/include/turbojpeg.h.
#     Force off with TURBOJPEG=0.
#   - TensorFlow Lite classifier (aarch64le only), built like gitlab.com/qnx/projects/ai-camera-app:
#       make qnx TFLITE_SRC=~/qnx_workspace/tensorflow \
#                TFLITE_BUILD=~/qnx_workspace/build-files/ports/tensorflow/nto-aarch64-le/build

ROOT_DIR  := $(abspath ..)
BUILD_DIR := $(ROOT_DIR)/build

SRC_C    := src/qnx_sorter_rt.c src/hw_io.c src/vision.c src/camera_qnx.c src/mjpeg_decode.c src/frame_dump.c
HDRS     := $(wildcard src/*.h)
GPIO_SRC := third_party/rpi_gpio/rpi_gpio.c
GPIO_INC := -Ithird_party/rpi_gpio

CC_HOST ?= clang
QCC     ?= qcc
QXX     ?= q++
WARN    := -Wall -Wextra -Wno-unused-parameter

# --- Sensor Framework camera -------------------------------------------------
CAMAPI ?= auto
CAMAPI_HDR := $(QNX_TARGET)/usr/include/camera/camera_api.h
ifeq ($(CAMAPI),auto)
  ifneq ($(and $(QNX_TARGET),$(wildcard $(CAMAPI_HDR))),)
    CAMAPI := 1
  else
    CAMAPI := 0
  endif
endif
ifeq ($(CAMAPI),1)
  QNX_DEFS += -DHAVE_CAMAPI
  QNX_LIBS += -lcamapi
endif

# --- MJPEG decode (libjpeg-turbo) -------------------------------------------
TURBOJPEG ?= auto
ifeq ($(TURBOJPEG),auto)
  ifneq ($(and $(filter 1,$(CAMAPI)),$(wildcard $(QNX_TARGET)/usr/include/turbojpeg.h)),)
    TURBOJPEG := 1
  else
    TURBOJPEG := 0
  endif
endif
ifeq ($(TURBOJPEG),1)
  QNX_DEFS += -DHAVE_TURBOJPEG
  QNX_LIBS += -lturbojpeg
endif

# --- TensorFlow Lite (aarch64le) ---------------------------------------------
ifneq ($(TFLITE_BUILD),)
  TFLITE_A64_DEFS  := -DHAVE_TFLITE -I$(TFLITE_SRC) -I$(TFLITE_BUILD)/flatbuffers/include
  TFLITE_A64_OBJ   := $(BUILD_DIR)/obj_a64/tflite_classifier.o
  TFLITE_A64_LIBS  := -L$(TFLITE_BUILD) -ltensorflow-lite
  A64_LINK         := $(QXX) -Vgcc_ntoaarch64le_cxx
  TFLITE_A64_STUB  :=
else
  TFLITE_A64_STUB  := src/tflite_stub.c
  A64_LINK         := $(QCC) -Vgcc_ntoaarch64le
endif

.PHONY: all host qnx qnx-aarch64le qnx-x86_64 clean info

all: host

info:
	@echo "QNX_TARGET=$(QNX_TARGET) CAMAPI=$(CAMAPI) TURBOJPEG=$(TURBOJPEG) TFLITE_BUILD=$(TFLITE_BUILD)"

host: $(BUILD_DIR)/sorter_non_rtos

$(BUILD_DIR)/sorter_non_rtos: $(SRC_C) src/tflite_stub.c $(HDRS)
	@mkdir -p $(BUILD_DIR)
	$(CC_HOST) -O2 $(WARN) $(SRC_C) src/tflite_stub.c -lpthread -lm -o $@
	@echo "[OK] Built host dev build (not QNX) -> $@"

qnx: qnx-aarch64le qnx-x86_64
	@echo "[OK] Built QNX 8.0 Target Binaries -> $(BUILD_DIR)/qnx_sorter_rt_{aarch64le,x86_64} (camapi=$(CAMAPI), mjpeg=$(TURBOJPEG), tflite=$(if $(TFLITE_BUILD),1,0))"

$(BUILD_DIR)/obj_a64/tflite_classifier.o: src/tflite_classifier.cc $(HDRS)
	@mkdir -p $(dir $@)
	$(QXX) -Vgcc_ntoaarch64le_cxx -O2 -std=c++17 $(TFLITE_A64_DEFS) -Isrc -c $< -o $@

qnx-aarch64le: $(TFLITE_A64_OBJ)
	@mkdir -p $(BUILD_DIR)
	$(A64_LINK) -O2 $(WARN) $(QNX_DEFS) $(GPIO_INC) $(SRC_C) $(GPIO_SRC) $(TFLITE_A64_STUB) $(TFLITE_A64_OBJ) \
		-lslog2 -lsocket -lm $(QNX_LIBS) $(TFLITE_A64_LIBS) -o $(BUILD_DIR)/qnx_sorter_rt_aarch64le

qnx-x86_64:
	@mkdir -p $(BUILD_DIR)
	$(QCC) -Vgcc_ntox86_64 -O2 $(WARN) $(QNX_DEFS) $(GPIO_INC) $(SRC_C) $(GPIO_SRC) src/tflite_stub.c \
		-lslog2 -lsocket -lm $(QNX_LIBS) -o $(BUILD_DIR)/qnx_sorter_rt_x86_64

clean:
	rm -rf $(BUILD_DIR)/sorter_non_rtos $(BUILD_DIR)/qnx_sorter_rt_aarch64le $(BUILD_DIR)/qnx_sorter_rt_x86_64 $(BUILD_DIR)/obj_a64
