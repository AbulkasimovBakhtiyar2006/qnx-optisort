#!/usr/bin/env bash
# QNX-OptiSort XR - check that the security policy and the image buildfile are accepted by the
# QNX SDP 8.0 tools:
#
#   qnx/secpol/optisort.secpol      -> secpolcompile
#   qnx/ifs/optisort_qnx800.build   -> mkifs (aarch64le, QEMU virt)
#
# Output goes to a temporary directory that is removed afterwards (KEEP=1 keeps it).
# This only proves that the files COMPILE. It does not boot the image: the image we boot is made by
# mkqnximage (provision_qnx8_docker.sh). The controller binary build/qnx_sorter_rt_aarch64le
# (scripts/build_qnx.sh) must exist because the buildfile includes it.
#
# SDP lookup, same order as build_qnx.sh: a sourced local SDP, ~/qnx800 (docker-mac layout) in a
# throw-away linux/amd64 container, or the qnx800_opt Docker volume.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.orbstack/bin:/Applications/OrbStack.app/Contents/MacOS/xbin:$PATH"
OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/optisort-image.XXXXXX")"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
[ "${KEEP:-0}" = 1 ] || trap 'rm -rf "$OUT_DIR"' EXIT

if [ ! -f "$ROOT_DIR/build/qnx_sorter_rt_aarch64le" ]; then
  echo "ERROR: build/qnx_sorter_rt_aarch64le not found. Run ./scripts/build_qnx.sh first."
  exit 1
fi

# Runs inside the environment that has the SDP; ROOT and OUT are the repository and output paths.
INNER='
set -e
cd "$OUT"
export OPTISORT_ROOT="$ROOT" OPTISORT_OUT="$OUT"
echo "[1/2] secpolcompile qnx/secpol/optisort.secpol"
secpolcompile -o "$OUT/optisort.secpolbin" "$ROOT/qnx/secpol/optisort.secpol"
echo "[2/2] mkifs qnx/ifs/optisort_qnx800.build"
mkifs -o "$OUT" "$ROOT/qnx/ifs/optisort_qnx800.build" "$OUT/optisort.ifs" > "$OUT/mkifs.log" 2>&1 \
  || { tail -20 "$OUT/mkifs.log"; exit 1; }
ls -l "$OUT/optisort.secpolbin" "$OUT/optisort.ifs"
'

if command -v secpolcompile >/dev/null 2>&1 && command -v mkifs >/dev/null 2>&1; then
  echo "[check] local QNX SDP: ${QNX_TARGET:-?}"
  ROOT="$ROOT_DIR" OUT="$OUT_DIR" bash -c "$INNER"
elif ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: no secpolcompile/mkifs on PATH and no docker. Source ~/qnx800/qnxsdp-env.sh or install Docker/OrbStack."
  exit 1
elif [ -f "$HOME/qnx800/qnxsdp-env.sh" ] && [ -d "$HOME/qnx800/host/linux" ]; then
  echo "[check] ~/qnx800 in a throw-away linux/amd64 container"
  docker run --rm --platform linux/amd64 -e HOME="$HOME" -e ROOT=/workspace -e OUT=/out -e INNER="$INNER" \
    -v "$HOME/qnx800":"$HOME/qnx800" -v "$HOME/.qnx":"$HOME/.qnx" \
    -v "$ROOT_DIR":/workspace:ro -v "$OUT_DIR":/out \
    ubuntu:22.04 bash -c "source $HOME/qnx800/qnxsdp-env.sh >/dev/null; bash -c \"\$INNER\""
elif docker volume inspect qnx800_opt >/dev/null 2>&1; then
  echo "[check] SDP in Docker volume qnx800_opt"
  docker run --rm --platform linux/amd64 -e ROOT=/workspace -e OUT=/out -e INNER="$INNER" \
    -v qnx800_opt:/opt/qnx -v qnx800_dotqnx:/root/.qnx \
    -v "$ROOT_DIR":/workspace:ro -v "$OUT_DIR":/out \
    ubuntu:22.04 bash -c 'source /opt/qnx/qnx800/qnxsdp-env.sh >/dev/null; bash -c "$INNER"'
else
  echo "ERROR: no QNX SDP 8.0 found (see scripts/build_qnx.sh for the options)."
  exit 1
fi
echo "OK: policy and buildfile compile with the SDP tools (not booted)."
