#!/usr/bin/env bash
# QNX-OptiSort XR — cross-compile the controller for QNX 8.0 without logging in to myQNX again.
#
#   ./scripts/build_qnx.sh [make args...]      e.g. ./scripts/build_qnx.sh CAMAPI=1
#
# Picks the first SDP it finds:
#   1. a local SDP already sourced (qcc on PATH, Linux host)
#   2. the official docker-mac container `qnx-build` (https://gitlab.com/qnx/projects/docker-mac):
#      SDP installed with QNX Software Center for macOS in ~/qnx800 (+ "QNX SDP Host Tools
#      (Linux 64-bit)"), your $HOME mounted into the container
#   3. ~/qnx800 in the docker-mac layout, used directly from a throw-away ubuntu container
#   4. the qnx800_opt Docker volume created by ./scripts/provision_qnx8_docker.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/Applications/OrbStack.app/Contents/MacOS/xbin:$PATH"
MAKE_ARGS=("$@")

if command -v qcc >/dev/null 2>&1 && [ -n "${QNX_TARGET:-}" ]; then
  echo "[build] local QNX SDP: $QNX_TARGET"
  exec make -C "$ROOT_DIR/qnx" qnx "${MAKE_ARGS[@]}"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: no qcc on PATH and no docker. Source ~/qnx800/qnxsdp-env.sh or install Docker/OrbStack."
  exit 1
fi

if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx qnx-build; then
  case "$ROOT_DIR" in
    "$HOME"/*) ;;
    *) echo "ERROR: the docker-mac container only sees \$HOME; move the project under $HOME"; exit 1 ;;
  esac
  REL="${ROOT_DIR#"$HOME"/}"
  echo "[build] docker-mac container qnx-build (~/qnx800)"
  exec docker exec qnx-build bash -c "source \$HOME/qnx800/qnxsdp-env.sh >/dev/null && make -C \$HOME/$REL/qnx qnx ${MAKE_ARGS[*]:-}"
fi

if [ -f "$HOME/qnx800/qnxsdp-env.sh" ] && [ -d "$HOME/qnx800/host/linux" ]; then
  echo "[build] ~/qnx800 (docker-mac layout) in a throw-away linux/amd64 container"
  exec docker run --rm --platform linux/amd64 \
    -e HOME="$HOME" \
    -v "$HOME/qnx800":"$HOME/qnx800" -v "$HOME/.qnx":"$HOME/.qnx" \
    -v "$ROOT_DIR":/workspace \
    ubuntu:22.04 bash -c "source $HOME/qnx800/qnxsdp-env.sh >/dev/null && make -C /workspace/qnx qnx ${MAKE_ARGS[*]:-}"
fi

if docker volume inspect qnx800_opt >/dev/null 2>&1; then
  echo "[build] SDP in Docker volume qnx800_opt (from provision_qnx8_docker.sh)"
  exec docker run --rm --platform linux/amd64 \
    -v qnx800_opt:/opt/qnx -v qnx800_dotqnx:/root/.qnx -v "$ROOT_DIR":/workspace \
    ubuntu:22.04 bash -c "source /opt/qnx/qnx800/qnxsdp-env.sh >/dev/null && make -C /workspace/qnx qnx ${MAKE_ARGS[*]:-}"
fi

echo "ERROR: no QNX SDP 8.0 found. Either:"
echo "  - follow gitlab.com/qnx/projects/docker-mac (QSC for macOS -> ~/qnx800 + Linux host tools), or"
echo "  - run ./scripts/provision_qnx8_docker.sh once."
exit 1
