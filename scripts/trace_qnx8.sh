#!/usr/bin/env bash
# QNX-OptiSort XR — capture a QNX 8.0 kernel trace of the running controller and turn it into a
# Perfetto trace (https://ui.perfetto.dev).
#
#   ./scripts/trace_qnx8.sh [seconds]          (default 2 s)
#
# Env: QNX_HOST_ADDR (127.0.0.1), QNX_SSH_PORT (8022), QNX_SSH_USER (root), QNX_SSH_KEY (.qnx_setup/id_ed25519)
#      For a Raspberry Pi: QNX_HOST_ADDR=<pi-ip> QNX_SSH_PORT=22 QNX_SSH_USER=qnxuser
#
# Steps: tracelogger on the target -> .kev -> traceprinter (QNX SDP host tool; uses a local SDP
# if qnxsdp-env.sh is sourced, otherwise the SDP in the qnx800_opt Docker volume created by
# provision_qnx8_docker.sh) -> tools/qnx_trace_to_perfetto.py -> build/traces/*.json
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SECS="${1:-2}"
ADDR="${QNX_HOST_ADDR:-127.0.0.1}"
PORT="${QNX_SSH_PORT:-8022}"
USER_="${QNX_SSH_USER:-root}"
KEY="${QNX_SSH_KEY:-$ROOT_DIR/.qnx_setup/id_ed25519}"
OUT_DIR="$ROOT_DIR/build/traces"
STAMP="$(date +%Y%m%d-%H%M%S)"
NAME="optisort-$STAMP"
REMOTE_KEV="/dev/shmem/$NAME.kev"

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/Applications/OrbStack.app/Contents/MacOS/xbin:$PATH"
mkdir -p "$OUT_DIR"

SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=30)  # sshd in an emulated (TCG) QEMU under load can take ~10 s
[ -f "$KEY" ] && SSH_OPTS+=(-i "$KEY")

echo "[1/4] tracelogger on QNX ($USER_@$ADDR:$PORT) for ${SECS}s ..."
ssh "${SSH_OPTS[@]}" -p "$PORT" "$USER_@$ADDR" \
  "pidin -p qnx_sorter_rt >/dev/null 2>&1 || echo 'warning: qnx_sorter_rt is not running on the target'; \
   tracelogger -w -n 0 -s $SECS -f $REMOTE_KEV >/dev/null && ls -l $REMOTE_KEV"

echo "[2/4] copying the .kev back ..."
scp "${SSH_OPTS[@]}" -P "$PORT" "$USER_@$ADDR:$REMOTE_KEV" "$OUT_DIR/$NAME.kev" >/dev/null
ssh "${SSH_OPTS[@]}" -p "$PORT" "$USER_@$ADDR" "rm -f $REMOTE_KEV" || true

echo "[3/4] traceprinter ..."
if command -v traceprinter >/dev/null 2>&1; then
  traceprinter -f "$OUT_DIR/$NAME.kev" -o "$OUT_DIR/$NAME.txt"
elif command -v docker >/dev/null 2>&1 && docker volume inspect qnx800_opt >/dev/null 2>&1; then
  docker run --rm --platform linux/amd64 \
    -v qnx800_opt:/opt/qnx -v qnx800_dotqnx:/root/.qnx -v "$OUT_DIR":/t \
    ubuntu:22.04 bash -c "source /opt/qnx/qnx800/qnxsdp-env.sh >/dev/null && traceprinter -f /t/$NAME.kev -o /t/$NAME.txt"
elif [ -f "$HOME/qnx800/qnxsdp-env.sh" ] && command -v docker >/dev/null 2>&1; then
  # docker-mac layout (gitlab.com/qnx/projects/docker-mac): SDP + Linux host tools in ~/qnx800, licence in ~/.qnx
  docker run --rm --platform linux/amd64 \
    -v "$HOME/qnx800":/root/qnx800 -v "$HOME/.qnx":/root/.qnx -v "$OUT_DIR":/t \
    ubuntu:22.04 bash -c "source /root/qnx800/qnxsdp-env.sh >/dev/null && traceprinter -f /t/$NAME.kev -o /t/$NAME.txt"
else
  echo "ERROR: no traceprinter: source ~/qnx800/qnxsdp-env.sh, or run ./scripts/provision_qnx8_docker.sh once"
  exit 1
fi

echo "[4/4] converting to Perfetto JSON ..."
python3 "$ROOT_DIR/tools/qnx_trace_to_perfetto.py" "$OUT_DIR/$NAME.txt" -o "$OUT_DIR/$NAME.json" > "$OUT_DIR/$NAME.stdout.json"
cp "$OUT_DIR/$NAME.json" "$OUT_DIR/latest.json"
cp "$OUT_DIR/$NAME.summary.json" "$OUT_DIR/latest.summary.json"
cat "$OUT_DIR/$NAME.summary.json"
echo ""
echo "Perfetto trace: $OUT_DIR/$NAME.json"
echo "Open https://ui.perfetto.dev and drag the file in (or use the 'Kernel trace' button on the dashboard)."
