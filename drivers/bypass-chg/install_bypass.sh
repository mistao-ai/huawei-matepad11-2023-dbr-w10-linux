#!/usr/bin/env bash
set -euo pipefail

# DBR-W10 Safe PM8150B Hardware Bypass Charging Module Installer
# Backs up original dby-chg.ko first; supports instant rollback via rollback_bypass.sh.
# Zero changes to reserved3 kernel image or any partition.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KVER="$(uname -r)"
MOD_DST="/lib/modules/${KVER}/kernel/drivers/power/supply/dby-chg.ko"
BAK_DIR="/lib/modules/${KVER}/backup-orig"
BAK_MOD="${BAK_DIR}/dby-chg.ko"

if [ "${KVER}" != "6.12.0" ]; then
  echo "ERROR: Expected kernel 6.12.0, got ${KVER}. Aborting safely." >&2
  exit 1
fi

if [ ! -f "${SCRIPT_DIR}/dby-chg.ko" ]; then
  echo "ERROR: ${SCRIPT_DIR}/dby-chg.ko not found. Build it first (e.g. make -C ${SCRIPT_DIR})." >&2
  exit 1
fi

RULES_SRC=""
if [ -f "${SCRIPT_DIR}/71-dbr-bypass-chg.rules" ]; then
  RULES_SRC="${SCRIPT_DIR}/71-dbr-bypass-chg.rules"
elif [ -f "${SCRIPT_DIR}/../../rootfs-overlay/etc/udev/rules.d/71-dbr-bypass-chg.rules" ]; then
  RULES_SRC="${SCRIPT_DIR}/../../rootfs-overlay/etc/udev/rules.d/71-dbr-bypass-chg.rules"
elif [ -f "/etc/udev/rules.d/71-dbr-bypass-chg.rules" ]; then
  RULES_SRC="/etc/udev/rules.d/71-dbr-bypass-chg.rules"
else
  echo "ERROR: 71-dbr-bypass-chg.rules not found." >&2
  exit 1
fi

echo "[1/5] Backing up original dby-chg.ko..."
sudo install -d "${BAK_DIR}"
if [ ! -f "${BAK_MOD}" ]; then
  sudo cp -a "${MOD_DST}" "${BAK_MOD}"
  echo "  Saved original module to ${BAK_MOD}"
else
  echo "  Original backup already exists at ${BAK_MOD} (preserved)"
fi
sha256sum "${BAK_MOD}"

echo "[2/5] Installing bypass-enabled dby-chg.ko & updating module deps..."
sudo install -m 644 "${SCRIPT_DIR}/dby-chg.ko" "${MOD_DST}"
sudo depmod -a "${KVER}"

echo "[3/5] Installing udev rule 71-dbr-bypass-chg.rules..."
if [ "${RULES_SRC}" != "/etc/udev/rules.d/71-dbr-bypass-chg.rules" ]; then
  sudo install -m 644 "${RULES_SRC}" /etc/udev/rules.d/71-dbr-bypass-chg.rules
fi
sudo udevadm control --reload-rules

echo "[4/5] Reloading dby_chg kernel module live (no reboot needed)..."
sudo modprobe -r dby_chg
sudo modprobe dby_chg
sleep 2.5

# Ensure permissions immediately even if udev event raced
sudo chgrp plugdev /sys/module/dby_chg/parameters/bypass_enable /sys/module/dby_chg/parameters/charge_limit_pct
sudo chmod 0664 /sys/module/dby_chg/parameters/bypass_enable /sys/module/dby_chg/parameters/charge_limit_pct

echo "[5/5] Verification:"
ls -la /sys/module/dby_chg/parameters/
echo -n "bypass_status: "
cat /sys/module/dby_chg/parameters/bypass_status
echo "Recent kernel logs:"
journalctl -k -b 0 --no-pager -n 15 | grep 'dby-chg' || true
echo "DONE! Rollback anytime with: sudo ${SCRIPT_DIR}/rollback_bypass.sh"
