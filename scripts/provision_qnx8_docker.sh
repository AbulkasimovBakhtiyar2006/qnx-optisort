#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SETUP_DIR="$ROOT_DIR/.qnx_setup"
mkdir -p "$SETUP_DIR" "$ROOT_DIR/build"

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/Applications/OrbStack.app/Contents/MacOS/xbin:/Applications/OrbStack.app/Contents/MacOS/bin:$PATH"

if [ -f "$SETUP_DIR/license.env" ]; then
  # shellcheck disable=SC1091
  source "$SETUP_DIR/license.env"
fi

echo "============================================================"
echo " QNX-OptiSort XR | Step 2: QNX SDP 8.0 Provision & Build"
echo "============================================================"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: 'docker' CLI not found. Make sure OrbStack.app is in /Applications."
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Starting OrbStack Docker engine..."
  open -a OrbStack || true
  if command -v orbctl >/dev/null 2>&1; then
    orbctl start || true
  fi
  for i in $(seq 1 30); do
    if docker info >/dev/null 2>&1; then
      echo "OrbStack Docker engine is ONLINE!"
      break
    fi
    sleep 2
  done
fi

RUN_FILE="$(ls "$SETUP_DIR"/qnx-setup*linux*.run 2>/dev/null | head -n 1 || true)"
if [ -z "$RUN_FILE" ]; then
  echo "ERROR: Could not find qnx-setup-*-linux.run inside $SETUP_DIR"
  exit 1
fi

echo "Found QSC Linux installer : $(basename "$RUN_FILE")"

if [ -z "${QNX_USER:-}" ]; then
  read -r -p "Enter your myQNX Email: " QNX_USER
else
  echo "Using myQNX Email         : $QNX_USER"
fi

if [ -z "${QNX_PASSWORD:-}" ]; then
  read -r -s -p "Enter your myQNX Password (careful, hidden input): " QNX_PASSWORD
  echo ""
fi

if [ -z "${QNX_LICENSE_KEY:-}" ]; then
  read -r -p "Enter QNX SDP 8.0 License Key: " QNX_LICENSE_KEY
else
  echo "Using QNX 8.0 License Key : $QNX_LICENSE_KEY"
fi

if [ ! -f "$SETUP_DIR/id_ed25519" ]; then
  ssh-keygen -t ed25519 -N "" -f "$SETUP_DIR/id_ed25519" -C "optisort-qnx8"
fi

chmod +x "$RUN_FILE"

if ! docker image inspect optisort-qnx8-base:jammy >/dev/null 2>&1; then
  echo "Building cached base container image (optisort-qnx8-base:jammy)..."
  docker build --platform linux/amd64 -t optisort-qnx8-base:jammy - <<'EOF'
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl tar gzip bzip2 xz-utils unzip \
    default-jre-headless python3 openssh-client \
    fdisk e2fsprogs dosfstools mtools parted bc file procps \
    qemu-utils qemu-system-arm libglib2.0-0 && \
    rm -rf /var/lib/apt/lists/*
EOF
fi

echo ""
echo "Launching QNX 8.0 build container (image already cached — instant start!)..."

docker run --rm -it \
  --platform linux/amd64 \
  -e QNX_USER="$QNX_USER" \
  -e QNX_PASSWORD="$QNX_PASSWORD" \
  -e QNX_LICENSE_KEY="${QNX_LICENSE_KEY:-}" \
  -e RUN_BASENAME="$(basename "$RUN_FILE")" \
  -e WITH_CAMAPI="${WITH_CAMAPI:-0}" \
  -v qnx800_opt:/opt/qnx \
  -v qnx800_dotqnx:/root/.qnx \
  -v "$ROOT_DIR":/workspace \
  optisort-qnx8-base:jammy bash -c '
    set -euo pipefail

    if [ ! -x /opt/qnx/qnx800/host/linux/x86_64/usr/bin/qcc ]; then
      mkdir -p /opt/qnx /root/.qnx
      if [ ! -x /opt/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt ]; then
        echo "[Container 1/3] Installing QNX Software Center 2.0.4..."
        sh "/workspace/.qnx_setup/$RUN_BASENAME" -- agree-to-license-terms disable-auto-start force-override /opt/qnx
      fi

      CLT=/opt/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt

      echo "[Container 2/3] Authenticating with myQNX & installing QNX SDP 8.0 in single session..."
      # Clear stale server-cache metadata so session cookie & repository index stay 100% in sync
      rm -rf /root/.qnx/swupdate/server-cache

      if [ -n "${QNX_LICENSE_KEY:-}" ]; then
        "$CLT" -myqnx.user "$QNX_USER" -myqnx.password "$QNX_PASSWORD" -activateLicenseKey "$QNX_LICENSE_KEY" || true
      fi

      (
        while true; do
          sleep 6
          SZ=$(du -sm /root/.qnx /opt/qnx/qnx800 2>/dev/null | awk "{s+=\$1} END {print s+0}")
          echo "   -> [QNX SDP 8.0 Download/Install Progress] Total unpacked + cache: ${SZ} MB"
        done
      ) &
      MON_PID=$!
      trap "kill $MON_PID 2>/dev/null || true" EXIT

      # Run -mirrorBaseline and -installBaseline inside ONE single JVM session so auth token never drops!
      "$CLT" \
        -myqnx.user "$QNX_USER" \
        -myqnx.password "$QNX_PASSWORD" \
        -cleanInstall \
        -mirrorBaseline qnx800 \
        -installBaseline com.qnx.qnx800 \
        -destination /opt/qnx/qnx800

      kill $MON_PID 2>/dev/null || true
      trap - EXIT
    else
      echo "[Container] QNX SDP 8.0 already installed in persistent volume qnx800_opt!"
    fi

    # The baseline has no aarch64 QEMU "virt" startup or virtio block driver; mkqnximage
    # --type=qemu --arch=aarch64le needs both (startup-qemu-virt, devb-virtio).
    QT=/opt/qnx/qnx800/target/qnx/aarch64le
    if [ ! -e "$QT/boot/sys/startup-qemu-virt" ] || [ ! -e "$QT/sbin/devb-virtio" ]; then
      echo "[Container] Installing QEMU virt add-ons (startup-qemu-virt, devb-virtio)..."
      # Same as the baseline step: stale server-cache from an earlier session makes the
      # myQNX sync fail with "Authentication failed", so start from a clean cache.
      rm -rf /root/.qnx/swupdate/server-cache
      /opt/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt \
        -myqnx.user "$QNX_USER" \
        -myqnx.password "$QNX_PASSWORD" \
        -mirrorBaseline qnx800 \
        -installPackage com.qnx.qnx800.target.qemuvirt/0.2.1.00087T202507241124L,com.qnx.qnx800.target.driver.virtio.devb/0.1.0.00011T202411230104L \
        -destination /opt/qnx/qnx800
      for f in boot/sys/startup-qemu-virt sbin/devb-virtio; do
        [ -e "$QT/$f" ] || { echo "ERROR: $QT/$f still missing after add-on install"; find /opt/qnx/qnx800/target -name "$(basename $f)"; exit 1; }
      done
    fi

    # Optional: QNX Sensor Framework camera API, so the controller can read a camera attached to
    # the target (Raspberry Pi Camera Module 3 or a USB webcam). Opt in with WITH_CAMAPI=1.
    if [ "${WITH_CAMAPI:-0}" = "1" ] && [ ! -e /opt/qnx/qnx800/target/qnx/usr/include/camera/camera_api.h ]; then
      echo "[Container] Installing QNX Sensor Framework camera API (com.qnx.qnx800.target.sf.camapi)..."
      rm -rf /root/.qnx/swupdate/server-cache
      /opt/qnx/qnxsoftwarecenter/qnxsoftwarecenter_clt \
        -myqnx.user "$QNX_USER" \
        -myqnx.password "$QNX_PASSWORD" \
        -mirrorBaseline qnx800 \
        -installPackage com.qnx.qnx800.target.sf.base,com.qnx.qnx800.target.sf.camapi \
        -destination /opt/qnx/qnx800 || echo "WARNING: camera API install failed; building without camera support"
    fi

    echo "[Container 3/3] Cross-compiling qnx_sorter_rt for QNX 8.0 (aarch64le & x86_64)..."
    set +u
    source /opt/qnx/qnx800/qnxsdp-env.sh
    set -u

    make -C /workspace/qnx qnx
    ls -l /workspace/build/qnx_sorter_rt_aarch64le /workspace/build/qnx_sorter_rt_x86_64

    echo "[Container] Building bootable QNX 8.0 QEMU image via mkqnximage..."
    rm -rf /workspace/.qnx_setup/qemu_aarch64
    mkdir -p /workspace/.qnx_setup/qemu_aarch64
    cd /workspace/.qnx_setup/qemu_aarch64
    # `yes` dies with SIGPIPE (141) once mkqnximage exits; under pipefail that would abort
    # the container even on success, so ignore its status and check the output instead.
    { yes || true; } | mkqnximage --type=qemu --arch=aarch64le --ssh-ident=/workspace/.qnx_setup/id_ed25519.pub --build
    [ -s output/disk-qemu ] && [ -s output/ifs.bin ] || { echo "ERROR: mkqnximage did not produce output/disk-qemu and output/ifs.bin"; exit 1; }
    ls -lh /workspace/.qnx_setup/qemu_aarch64/output/
  '

echo ""
echo "============================================================"
echo " SUCCESS! QNX 8.0 binaries & QEMU image are ready!"
echo " Next: boot live QNX 8.0 in QEMU with:"
echo "   ./scripts/run_qnx8_qemu.sh"
echo "============================================================"
