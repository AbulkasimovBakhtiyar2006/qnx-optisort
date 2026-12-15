#!/usr/bin/env bash
set -euo pipefail

echo "============================================================"
echo " QNX-OptiSort XR | Step 1: Apple Silicon macOS Prerequisites"
echo "============================================================"

# 1. Rosetta 2 (needed for linux/amd64 QNX SDP 8.0 host toolchain)
if ! /usr/bin/pgrep -q oahd 2>/dev/null; then
  echo "[1/4] Installing Rosetta 2 for x86_64 QNX toolchain support..."
  softwareupdate --install-rosetta --agree-to-license || true
else
  echo "[1/4] Rosetta 2 already active."
fi

# 2. Homebrew
if [ ! -x /opt/homebrew/bin/brew ]; then
  echo "[2/4] Installing Homebrew..."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
else
  echo "[2/4] Homebrew already installed."
fi

eval "$(/opt/homebrew/bin/brew shellenv)"
if ! grep -q '/opt/homebrew/bin/brew shellenv' "$HOME/.zprofile" 2>/dev/null; then
  echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' >> "$HOME/.zprofile"
fi

# 3. QEMU (native Apple Silicon Hypervisor.framework aarch64le guest acceleration)
echo "[3/4] Installing QEMU via Homebrew..."
brew install qemu

# 4. OrbStack (fast Linux x86_64 container engine on Apple Silicon)
if ! command -v docker >/dev/null 2>&1; then
  echo "[4/4] Installing OrbStack (Docker engine with Rosetta amd64 acceleration)..."
  brew install --cask orbstack
fi

echo "Starting OrbStack..."
open -a OrbStack || true

echo ""
echo "Waiting for Docker daemon to become ready..."
for i in $(seq 1 30); do
  if docker info >/dev/null 2>&1; then
    echo "Docker daemon is READY!"
    break
  fi
  sleep 2
done

echo ""
echo "============================================================"
echo " DONE! Next step:"
echo " 1. Download 'QNX Software Center for Linux' (qnx-setup-*-linux.run)"
echo "    from your logged-in myQNX portal:"
echo "    https://www.qnx.com/download/group.html?programid=29178"
echo " 2. Put that .run file into:"
echo "    $(cd "$(dirname "$0")/.." && pwd)/.qnx_setup/"
echo " 3. Run: ./scripts/provision_qnx8_docker.sh"
echo "============================================================"
