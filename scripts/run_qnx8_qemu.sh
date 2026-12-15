#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
QEMU_DIR="$ROOT_DIR/.qnx_setup/qemu_aarch64"

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/Applications/OrbStack.app/Contents/MacOS/xbin:/Applications/OrbStack.app/Contents/MacOS/bin:$PATH"

if [ ! -d "$QEMU_DIR/output" ]; then
  echo "ERROR: QNX 8.0 QEMU image not found at $QEMU_DIR/output"
  echo "Run ./scripts/provision_qnx8_docker.sh first."
  exit 1
fi

DISK_IMG="$(ls "$QEMU_DIR"/output/disk-qemu*.vmdk "$QEMU_DIR"/output/*.raw "$QEMU_DIR"/output/*.img 2>/dev/null | head -n 1 || true)"
IFS_IMG="$(ls "$QEMU_DIR"/output/ifs.bin "$QEMU_DIR"/output/ifs-*.bin "$QEMU_DIR"/output/*.ifs 2>/dev/null | head -n 1 || true)"

if [ -z "$DISK_IMG" ] || [ -z "$IFS_IMG" ]; then
  echo "ERROR: need both a disk image and an IFS in $QEMU_DIR/output (found disk='$DISK_IMG' ifs='$IFS_IMG')"
  exit 1
fi

echo "============================================================"
echo " Booting Live QNX OS 8.0 (aarch64le) on Apple Silicon QEMU"
echo "  - SSH forwarded:       127.0.0.1:8022 -> QNX :22"
echo "  - Real-Time Sorter:    127.0.0.1:9100 -> QNX :9100"
echo "============================================================"
echo "Once QNX finishes booting (~10s), run in another terminal:"
echo "  ./scripts/deploy_to_qnx8.sh"
echo "============================================================"

# If --docker is passed, run mkqnximage --run directly inside the QNX SDP 8.0 container
if [ "${1:-}" = "--docker" ]; then
  exec docker run --rm -it \
    --platform linux/amd64 \
    -p 127.0.0.1:8022:22 \
    -p 127.0.0.1:9100:9100 \
    -v qnx800_opt:/opt/qnx \
    -v "$ROOT_DIR":/workspace \
    ubuntu:22.04 bash -c '
      apt-get update && apt-get install -y --no-install-recommends qemu-system-arm openssh-client python3 procps >/dev/null
      source /opt/qnx/qnx800/qnxsdp-env.sh
      cd /workspace/.qnx_setup/qemu_aarch64
      mkqnximage --run --extra-qemu-args="-netdev user,id=qnet0,hostfwd=tcp:0.0.0.0:22-:22,hostfwd=tcp:0.0.0.0:9100-:9100"
    '
fi

IMG_FORMAT="vmdk"
case "$DISK_IMG" in
  *.raw|*.img) IMG_FORMAT="raw" ;;
esac

# Mirrors mkqnximage's own qemu/runimage for aarch64le (OPT_AARCH64_VERSION=8): the image's
# startup-qemu-virt, devb-virtio (smem=0xa003e00) and vtnet_mmio expect virt-4.2 + cortex-a57
# (QEMU 11 dropped virt-4.2; virt-5.2 is the oldest left with the same virtio-mmio layout)
# with virtio-MMIO devices (virtio-*-device), not virtio-*-pci.
exec qemu-system-aarch64 \
  -machine virt-5.2 \
  -cpu cortex-a57 \
  -smp 4 \
  -m 1G \
  -kernel "$IFS_IMG" \
  -drive "file=$DISK_IMG,format=$IMG_FORMAT,id=hd0,if=none" \
  -device virtio-blk-device,drive=hd0 \
  -netdev user,id=net0,hostfwd=tcp:127.0.0.1:8022-:22,hostfwd=tcp:127.0.0.1:9100-:9100 \
  -device virtio-net-device,netdev=net0 \
  -object rng-random,filename=/dev/urandom,id=rng0 \
  -device virtio-rng-device,rng=rng0 \
  -serial mon:stdio \
  -nographic
