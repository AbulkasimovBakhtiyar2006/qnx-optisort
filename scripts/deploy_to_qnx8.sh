#!/usr/bin/env bash
# Deploy and start qnx_sorter_rt on a QNX 8.0 target. Extra arguments go to the controller.
#
#   QEMU (default):  ./scripts/deploy_to_qnx8.sh
#   Raspberry Pi:    QNX_HOST_ADDR=<pi-ip> QNX_SSH_PORT=22 QNX_SSH_USER=qnxuser \
#                      ./scripts/deploy_to_qnx8.sh --camera 1 --sensor-gate
#   then point the bridge at it:  OPTISORT_QNX_HOST=<pi-ip> python3 server/bridge_server.py
#
# OPTISORT_TOKEN: if set in this shell, it is handed to the controller through its environment on
# the target (not on the command line, so it does not show in pidin) and the bridge must run with
# the same variable. Use the same value in both shells.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ADDR="${QNX_HOST_ADDR:-127.0.0.1}"
PORT="${QNX_SSH_PORT:-8022}"
USER_="${QNX_SSH_USER:-root}"
SSH_KEY="${QNX_SSH_KEY:-$ROOT_DIR/.qnx_setup/id_ed25519}"
BIN_AARCH64="$ROOT_DIR/build/qnx_sorter_rt_aarch64le"
EXTRA_ARGS="${*:-}"

# Environment prefix for the remote shell: OPTISORT_TOKEN='<value>' with embedded single quotes escaped.
REMOTE_ENV=""
if [ -n "${OPTISORT_TOKEN:-}" ]; then
  SQ="'\\''"
  REMOTE_ENV="OPTISORT_TOKEN='${OPTISORT_TOKEN//\'/$SQ}' "
fi

if [ ! -f "$BIN_AARCH64" ]; then
  echo "ERROR: $BIN_AARCH64 not found. Run ./scripts/build_qnx.sh (or provision_qnx8_docker.sh) first."
  exit 1
fi

SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
[ -f "$SSH_KEY" ] && SSH_OPTS+=(-i "$SSH_KEY")

echo "[1/2] Deploying qnx_sorter_rt_aarch64le to $USER_@$ADDR:$PORT ..."
# Stop every controller, whatever its name: anything whose binary name begins with qnx_sorter_rt
# (qnx_sorter_rt, qnx_sorter_rt_v2, ...). pidin lists "pid path"; slay is given the pid.
ssh "${SSH_OPTS[@]}" -p "$PORT" "$USER_@$ADDR" \
  "pidin -F '%a %n' 2>/dev/null | while read pid path; do case \"\${path##*/}\" in qnx_sorter_rt*) slay -f -m pid \$pid >/dev/null 2>&1;; esac; done; true"
scp "${SSH_OPTS[@]}" -P "$PORT" "$BIN_AARCH64" "$USER_@$ADDR:qnx_sorter_rt"

echo "[2/2] Verifying QNX 8.0 kernel & starting deterministic SCHED_FIFO + SIGEV_PULSE controller on :9100..."
ssh "${SSH_OPTS[@]}" -p "$PORT" "$USER_@$ADDR" "
  uname -a
  pidin info
  ls /dev/gpio/msg /dev/thermal 2>/dev/null || true
  chmod +x ./qnx_sorter_rt
  ${REMOTE_ENV}./qnx_sorter_rt --port 9100 --stress 4 $EXTRA_ARGS
"
