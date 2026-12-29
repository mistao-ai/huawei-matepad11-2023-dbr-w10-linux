#!/usr/bin/env bash
set -euo pipefail

# Instant rollback to original unmodified dby-chg.ko
KVER="$(uname -r)"
MOD_DST="/lib/modules/${KVER}/kernel/drivers/power/supply/dby-chg.ko"
BAK_MOD="/lib/modules/${KVER}/backup-orig/dby-chg.ko"

if [ ! -f "${BAK_MOD}" ]; then
  echo "ERROR: Backup ${BAK_MOD} not found!" >&2
  exit 1
fi

echo "[1/3] Restoring original dby-chg.ko..."
sudo install -m 644 "${BAK_MOD}" "${MOD_DST}"
sudo depmod -a "${KVER}"

echo "[2/3] Removing bypass udev rule..."
sudo rm -f /etc/udev/rules.d/71-dbr-bypass-chg.rules
sudo udevadm control --reload-rules

echo "[3/3] Reloading original dby_chg..."
sudo modprobe -r dby_chg || true
sudo modprobe dby_chg
sleep 2.5
ls -la /sys/module/dby_chg/parameters/
journalctl -k -b 0 --no-pager -n 10 | grep 'dby-chg' || true
echo "Rollback complete."
