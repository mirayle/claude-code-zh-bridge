#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/share/claude-translate-bridge}"
PURGE=0

for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    -h|--help)
      echo "Usage: bash uninstall.sh [--purge]"
      echo "  --purge   Also delete downloaded model & install directory ($INSTALL_DIR)"
      exit 0
      ;;
  esac
done

echo "[INFO] Stopping local translation services..."
if command -v systemctl >/dev/null 2>&1 && systemctl --user list-units >/dev/null 2>&1; then
  systemctl --user disable --now claude-translate-bridge.service claude-hy-mt-cpu.service 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/claude-translate-bridge.service" "$HOME/.config/systemd/user/claude-hy-mt-cpu.service"
  systemctl --user daemon-reload 2>/dev/null || true
fi
[ -x "$INSTALL_DIR/stop.sh" ] && bash "$INSTALL_DIR/stop.sh" || true

if command -v claude >/dev/null 2>&1; then
  echo "[INFO] Uninstalling Claude Code plugin..."
  claude plugin uninstall translate-bridge@local-translate-bridge 2>/dev/null || true
  claude plugin marketplace remove local-translate-bridge 2>/dev/null || true
fi

if [ "$PURGE" -eq 1 ]; then
  echo "[INFO] Removing $INSTALL_DIR (including downloaded GGUF model)..."
  rm -rf "$INSTALL_DIR"
else
  echo "[INFO] Kept downloaded files in $INSTALL_DIR (pass --purge to delete them)."
fi

echo "[OK] Uninstall complete. Restart Claude Code to apply."
