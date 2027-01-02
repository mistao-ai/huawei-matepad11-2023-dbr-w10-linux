#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# HUAWEI MatePad 11 (2023) DBR-W10 — One-Click Ubuntu 26.04 Tablet Setup
#
# Run this script ON THE TABLET as your normal desktop user (NOT as root; it
# invokes sudo only when needed). It installs dependencies, kernel modules
# (with automatic backup of stock dby-chg.ko), libcamera SoftISP fix, open-source
# dbr-hexagonrpcd, userspace interposers, rootfs-overlay configs/services,
# GNOME extensions, DING Wayland rotation fix, BlueZ low-latency LE parameters,
# and safe power/idle settings in one idempotent pass.
#
# Safety guarantees:
# - NEVER writes to reserved3, boot, recovery, abl, xbl, misc, or qfprom0.
# - NEVER restarts systemd-logind inside an active GNOME Wayland session.
# - Always backs up original dby-chg.ko to /lib/modules/6.12.0/backup-orig/
#   before deploying the bypass-enabled module so rollback_bypass.sh works.
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
KVER_EXPECTED="6.12.0"
ORIG_DBY_CHG_SHA="0465ebeae4499c83c125a3c8b4ac00fdce0ed7d9827711d8b94208a1de360e3a"

RELEASE_DIR=""
SKIP_APT=0
SKIP_MODULES=0
SKIP_LIBCAMERA=0
SKIP_BYPASS=0
SKIP_GJSOSK=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./scripts/install-all-on-tablet.sh [OPTIONS]

Options:
  --release-dir DIR   Directory containing downloaded Release files
                      (auto-searches: ./release-v1.1.2, ./release-v1.1.1, ./release-v1.1.0, repo root, current dir, ~/Downloads)
  --skip-apt          Skip apt update & dependency installation
  --skip-modules      Skip extracting kernel module tarballs
  --skip-libcamera    Skip installing Ubuntu 26.04 libcamera 0.7.0 SoftISP fix
  --skip-bypass       Keep stock dby-chg.ko (do not install PM8150B bypass driver/udev rule)
  --skip-gjsosk       Skip patching GJS OSK even if installed
  --dry-run           Print planned commands without modifying the system
  -h, --help          Show this help message

Typical usage after downloading Release v1.1.2 into ./release-v1.1.2:
  ./scripts/install-all-on-tablet.sh --release-dir ./release-v1.1.2
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release-dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --release-dir requires a path" >&2; exit 2; }
      RELEASE_DIR="$2"
      shift 2
      ;;
    --skip-apt)       SKIP_APT=1; shift ;;
    --skip-modules)   SKIP_MODULES=1; shift ;;
    --skip-libcamera) SKIP_LIBCAMERA=1; shift ;;
    --skip-bypass)    SKIP_BYPASS=1; shift ;;
    --skip-gjsosk)    SKIP_GJSOSK=1; shift ;;
    --dry-run)        DRY_RUN=1; shift ;;
    -h|--help)        usage; exit 0 ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

run_cmd() {
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '  [dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

log() {
  printf '\n==> %s\n' "$*"
}

warn() {
  printf 'WARNING: %s\n' "$*" >&2
}

# --- Pre-flight checks --------------------------------------------------------
if [ "$(id -u)" -eq 0 ]; then
  echo "ERROR: Please run this script as your normal desktop user (not root)." >&2
  echo "       It will call sudo automatically where elevated privileges are required." >&2
  exit 1
fi

printf '\n==============================================================================\n'
printf '  [安全提醒] 安装/更新驱动与服务前，请务必将华为 M-Pencil 从平板侧边磁吸充电位\n'
printf '             取下并放到一旁，避免驱动/充电服务切换期间带载损伤手写笔！\n'
printf '==============================================================================\n'

ARCH="$(uname -m)"
KVER="$(uname -r)"
if [ "${ARCH}" != "aarch64" ]; then
  echo "ERROR: Expected aarch64 tablet environment, got ${ARCH}." >&2
  exit 1
fi

if [ "${KVER}" != "${KVER_EXPECTED}" ] && [ "${SKIP_MODULES}" -eq 0 ]; then
  echo "ERROR: Running kernel is ${KVER}, expected ${KVER_EXPECTED}." >&2
  echo "       Boot the DBR-W10 6.12.0 FIT kernel first, or pass --skip-modules." >&2
  exit 1
fi

if [ ! -d "${REPO_ROOT}/rootfs-overlay" ] || [ ! -d "${REPO_ROOT}/drivers" ]; then
  echo "ERROR: Must be run from inside the cloned huawei-matepad11-2023-dbr-w10-linux repo." >&2
  exit 1
fi

# Auto-detect release directory if not explicitly supplied
if [ -z "${RELEASE_DIR}" ]; then
  for cand in "${REPO_ROOT}/release-v1.1.2" "${REPO_ROOT}/release-v1.1.1" "${REPO_ROOT}/release-v1.1.0" "${REPO_ROOT}/release-v1.0.4" "${REPO_ROOT}" "${PWD}" "${HOME}/Downloads"; do
    if [ -f "${cand}/SHA256SUMS-v1.1.2.txt" ] || \
       [ -f "${cand}/SHA256SUMS-v1.1.1.txt" ] || \
       [ -f "${cand}/SHA256SUMS-v1.1.0.txt" ] || \
       [ -f "${cand}/dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz" ] || \
       [ -f "${cand}/modules-6.12.0.tar.gz" ]; then
      RELEASE_DIR="${cand}"
      break
    fi
  done
fi

if [ -n "${RELEASE_DIR}" ]; then
  RELEASE_DIR="$(cd "${RELEASE_DIR}" && pwd)"
  echo "Using Release directory: ${RELEASE_DIR}"
else
  warn "No Release directory found automatically; binary tarballs will be skipped unless --release-dir is given."
fi

if [ "${DRY_RUN}" -eq 0 ]; then
  sudo -v
fi

# Verify SHA-256 checksums for any present Release files
SHA_MANIFEST=""
if [ -n "${RELEASE_DIR}" ]; then
  for mf in "SHA256SUMS-v1.1.2.txt" "SHA256SUMS-v1.1.1.txt" "SHA256SUMS-v1.1.0.txt"; do
    if [ -f "${RELEASE_DIR}/${mf}" ]; then
      SHA_MANIFEST="${mf}"
      break
    fi
  done
fi
if [ -n "${SHA_MANIFEST}" ]; then
  log "[0/9] Verifying ${SHA_MANIFEST} for present Release archives..."
  if [ "${DRY_RUN}" -eq 1 ]; then
    echo "  [dry-run] (cd ${RELEASE_DIR} && sha256sum -c --ignore-missing ${SHA_MANIFEST})"
  else
    (cd "${RELEASE_DIR}" && sha256sum -c --ignore-missing "${SHA_MANIFEST}")
  fi
fi

# --- [1/9] APT dependencies ---------------------------------------------------
if [ "${SKIP_APT}" -eq 0 ]; then
  log "[1/9] Installing Ubuntu runtime & build dependencies..."
  run_cmd sudo apt-get update
  run_cmd sudo apt-get install -y \
    build-essential gettext iw i2c-tools v4l-utils \
    python3-dbus python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 \
    gir1.2-dbusmenu-glib-0.4 gir1.2-gstreamer-1.0 \
    gstreamer1.0-pipewire gstreamer1.0-plugins-good
else
  log "[1/9] Skipping APT dependencies (--skip-apt)."
fi

# --- [2/9] Desktop user groups ------------------------------------------------
log "[2/9] Adding ${USER} to video, input, plugdev groups..."
run_cmd sudo usermod -aG video,input,plugdev "${USER}"

# --- [3/9] Kernel modules + stock dby-chg.ko backup ---------------------------
if [ "${SKIP_MODULES}" -eq 0 ] && [ -n "${RELEASE_DIR}" ]; then
  log "[3/9] Deploying Linux ${KVER_EXPECTED} kernel modules (zero-duplicate)..."
  BASE_MODS="${RELEASE_DIR}/modules-6.12.0.tar.gz"
  EXTRA_MODS="${RELEASE_DIR}/dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz"
  MOD_DST="/usr/lib/modules/${KVER_EXPECTED}/kernel/drivers/power/supply/dby-chg.ko"
  BAK_DIR="/usr/lib/modules/${KVER_EXPECTED}/backup-orig"
  BAK_MOD="${BAK_DIR}/dby-chg.ko"

  if [ -f "${BASE_MODS}" ]; then
    run_cmd sudo tar -xzf "${BASE_MODS}" -C /usr/lib/modules/
  else
    warn "modules-6.12.0.tar.gz not found in ${RELEASE_DIR}; assuming base modules are already installed."
  fi

  # Always preserve unmodified stock dby-chg.ko before installing bypass-enabled module
  if [ -f "${MOD_DST}" ] && [ ! -f "${BAK_MOD}" ]; then
    CUR_SHA="$(sha256sum "${MOD_DST}" | awk '{print $1}')"
    if [ "${CUR_SHA}" = "${ORIG_DBY_CHG_SHA}" ] || [ "${SKIP_BYPASS}" -eq 1 ]; then
      echo "  Backing up original stock dby-chg.ko -> ${BAK_MOD}"
      run_cmd sudo install -d "${BAK_DIR}"
      run_cmd sudo cp -a "${MOD_DST}" "${BAK_MOD}"
    else
      warn "Existing dby-chg.ko SHA (${CUR_SHA:0:12}...) differs from stock; leaving ${BAK_MOD} untouched."
    fi
  fi

  if [ -f "${EXTRA_MODS}" ]; then
    if [ "${SKIP_BYPASS}" -eq 1 ]; then
      echo "  Extracting 16 extra modules (--skip-bypass: keeping stock dby-chg.ko)..."
      run_cmd sudo tar -xzf "${EXTRA_MODS}" -C "/usr/lib/modules/${KVER_EXPECTED}/" \
        --exclude='kernel/drivers/power/supply/dby-chg.ko'
    else
      echo "  Extracting all 17 extra/patched modules (Phase 3c s2idle + fastrpc + ADSP/SLPI + bypass dby-chg.ko)..."
      run_cmd sudo tar -xzf "${EXTRA_MODS}" -C "/usr/lib/modules/${KVER_EXPECTED}/"
    fi
  else
    warn "dbr-w10-all-extra-modules-6.12.0-v1.1.0.tar.gz not found in ${RELEASE_DIR}."
  fi

  run_cmd sudo depmod -a "${KVER_EXPECTED}"

  # Keep rollback_bypass.sh readily accessible outside repo directory
  if [ -f "${REPO_ROOT}/drivers/bypass-chg/rollback_bypass.sh" ]; then
    run_cmd mkdir -p "${HOME}/.local/share/dbr-bypass"
    run_cmd install -m 755 "${REPO_ROOT}/drivers/bypass-chg/rollback_bypass.sh" \
      "${HOME}/.local/share/dbr-bypass/rollback_bypass.sh"
  fi
else
  log "[3/9] Skipping kernel module extraction."
fi

# --- [4/9] Optional binary tarballs: libcamera SoftISP + dbr-hexagonrpcd ------
log "[4/9] Installing libcamera 0.7.0 SoftISP fix & open-source dbr-hexagonrpcd (if present)..."
if [ "${SKIP_LIBCAMERA}" -eq 0 ] && [ -n "${RELEASE_DIR}" ] && \
   [ -f "${RELEASE_DIR}/dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz" ]; then
  LIBCAM_VER="$(dpkg-query -W -f='${Version}' libcamera0.7 2>/dev/null || true)"
  if [ -n "${LIBCAM_VER}" ] && [[ "${LIBCAM_VER}" == 0.7.0* ]]; then
    run_cmd sudo tar -xzf "${RELEASE_DIR}/dbr-w10-libcamera-0.7.0-softisp-fix-arm64.tar.gz" -C /
  else
    warn "Detected libcamera0.7 version '${LIBCAM_VER:-missing}' (expected 0.7.0*); skipping prebuilt SoftISP binary tarball."
    warn "You can build from drivers/camera-fixes/libcamera-patch/ instead."
  fi
fi

if [ -n "${RELEASE_DIR}" ] && [ -f "${RELEASE_DIR}/dbr-w10-hexagonrpcd-slpi-arm64.tar.gz" ]; then
  run_cmd sudo tar -xzf "${RELEASE_DIR}/dbr-w10-hexagonrpcd-slpi-arm64.tar.gz" -C /
  run_cmd sudo ldconfig
fi

# --- [5/9] Compile & install lightweight userspace interposers ----------------
log "[5/9] Building & installing libdbr-no-dpms.so and libdbr-stylus-cursor.so (v4.3)..."
run_cmd make -C "${REPO_ROOT}/drivers/no-dpms"
run_cmd sudo make -C "${REPO_ROOT}/drivers/no-dpms" install
run_cmd make -C "${REPO_ROOT}/drivers/stylus-cursor"
run_cmd sudo make -C "${REPO_ROOT}/drivers/stylus-cursor" install

# --- [6/9] Merge rootfs-overlay/ + BlueZ LE latency + clean old libwacom ------
log "[6/9] Merging rootfs-overlay/{etc,usr}, tuning BlueZ LE interval, and reloading udev..."
run_cmd sudo cp -a "${REPO_ROOT}/rootfs-overlay/etc/." /etc/
run_cmd sudo cp -a "${REPO_ROOT}/rootfs-overlay/usr/." /usr/

# Remove obsolete suspend-disable drop-in replaced by 99-dbr-s2idle.conf
if [ -f /etc/systemd/sleep.conf.d/99-dbr-disable-suspend.conf ]; then
  run_cmd sudo rm -f /etc/systemd/sleep.conf.d/99-dbr-disable-suspend.conf
fi

# Remove obsolete libwacom override that triggers Mutter 50.1 portrait scaling bug (MR !4898);
# dbr-mpencil.py v3.2 handles 4-way rotation directly via Mutter DisplayConfig.
if [ -f /etc/libwacom/huawei-dbr-w10-mpencil.tablet ]; then
  run_cmd sudo rm -f /etc/libwacom/huawei-dbr-w10-mpencil.tablet
fi

# Lower BlueZ LE connection interval (7.5-15ms) for responsive M-Pencil pressure/tilt
if [ -f /etc/bluetooth/main.conf ] && ! grep -q '^MinConnectionInterval=' /etc/bluetooth/main.conf; then
  run_cmd sudo sed -i \
    -e 's/^#MinConnectionInterval=.*/MinConnectionInterval=6/' \
    -e 's/^#MaxConnectionInterval=.*/MaxConnectionInterval=12/' \
    /etc/bluetooth/main.conf
fi

if [ "${SKIP_BYPASS}" -eq 1 ]; then
  run_cmd sudo rm -f /etc/udev/rules.d/71-dbr-bypass-chg.rules
fi

run_cmd sudo chmod 755 \
  /usr/local/bin/dbr-* \
  /usr/local/bin/bt-pair-accessory.sh \
  /usr/local/bin/pen-link-keepalive.py \
  /usr/local/sbin/dbr-usb-ncm.sh \
  /usr/local/sbin/dbr-screenoff-powersave \
  /usr/lib/systemd/system-sleep/dbr-*

run_cmd sudo udevadm control --reload-rules
run_cmd sudo udevadm trigger
run_cmd sudo update-desktop-database /usr/share/applications || true

# --- [7/9] GNOME extensions + DING Wayland fix + optional GJS OSK patch -------
log "[7/9] Installing GNOME Shell extensions, DING rotation fix & optional GJS OSK patch..."
EXT_DIR="${HOME}/.local/share/gnome-shell/extensions"
run_cmd mkdir -p "${EXT_DIR}"
run_cmd cp -a "${REPO_ROOT}/rootfs-overlay/gnome-extensions/osk-button@dbr-w10" "${EXT_DIR}/"
run_cmd cp -a "${REPO_ROOT}/rootfs-overlay/gnome-extensions/dbr-sysmon@dbr-w10" "${EXT_DIR}/"

if [ -d /usr/share/gnome-shell/extensions/ding@rastersoft.com/app ] && \
   [ -f "${REPO_ROOT}/scripts/fix_ding_rotation.sh" ]; then
  echo "  Detected DING desktop extension — applying Wayland rotation & short-tooltip fix..."
  run_cmd sudo bash "${REPO_ROOT}/scripts/fix_ding_rotation.sh"
fi

if command -v gnome-extensions >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  run_cmd gnome-extensions enable osk-button@dbr-w10 || true
  run_cmd gnome-extensions enable dbr-sysmon@dbr-w10 || true
else
  echo "  (No active desktop DBus session detected; enable extensions after logging into GNOME.)"
fi

if command -v gsettings >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  run_cmd gsettings set org.gnome.shell.extensions.appindicator compact-mode-enabled false || true
  run_cmd gsettings set org.gnome.settings-daemon.plugins.power power-button-action 'nothing' || true
  run_cmd gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing' || true
  run_cmd gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type 'suspend' || true
fi

if [ "${SKIP_GJSOSK}" -eq 0 ] && [ -d "${EXT_DIR}/gjsosk@vishram1123.com" ]; then
  echo "  Detected GJS OSK — applying Chinese localization + 68-key layout + repeat fix..."
  run_cmd python3 "${REPO_ROOT}/scripts/patch_gjsosk.py"
fi

# --- [8/9] Enable Phase 3c s2idle suspend & system / user services ------------
log "[8/9] Enabling s2idle suspend targets and systemd services..."
# NOTE: Never restart systemd-logind inside an active Wayland session!
run_cmd sudo systemctl unmask sleep.target suspend.target
run_cmd sudo systemctl mask hibernate.target hybrid-sleep.target
run_cmd sudo systemctl daemon-reload
run_cmd sudo systemctl enable --now \
  dbr-cpu7-stability.service \
  dbr-screenoff-powersave.service \
  dbr-mpencil.service \
  dbr-pen-charger.service \
  dbr-unbind-lid.service \
  dbr-usb-ncm.service \
  pen-link-keepalive.service

if [ -x /usr/local/bin/dbr-hexagonrpcd ] && [ -d /var/lib/dbr-sensors/sensors/registry ]; then
  echo "  SLPI sensor environment ready (/usr/local/bin/dbr-hexagonrpcd + /var/lib/dbr-sensors) — enabling SLPI services..."
  run_cmd sudo systemctl mask iio-sensor-proxy.service
  run_cmd sudo systemctl enable --now \
    dbr-hexagonrpcd.service \
    dbr-sensor-proxy.service \
    dbr-knuckle-screenshot.service
else
  echo "  Note: /var/lib/dbr-sensors/sensors/registry not populated yet."
  echo "        Extract your own tablet's persist sensor calibrations to /var/lib/dbr-sensors"
  echo "        to activate SLPI auto-rotation, auto-brightness, and knuckle screenshot."
fi

if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
  run_cmd systemctl --user daemon-reload
  # dbr-sysmon@dbr-w10 integrates Camera Assistant; disable duplicate standalone tray
  run_cmd systemctl --user disable --now dbr-camera-tray.service 2>/dev/null || true
  run_cmd systemctl --user enable --now dbr-vcam-relay.service dbr-powerkey-lock.service
else
  echo "  (No systemd user bus detected; after desktop login run:)"
  echo "    systemctl --user daemon-reload && systemctl --user enable --now dbr-vcam-relay.service dbr-powerkey-lock.service"
fi

# --- [9/9] Post-install verification summary ----------------------------------
log "[9/9] Post-install verification summary"
if [ "${DRY_RUN}" -eq 1 ]; then
  echo "Dry-run completed with zero modifications."
  exit 0
fi

DUP_WARN="$(depmod -nv "${KVER_EXPECTED}" 2>&1 | grep -i -E 'duplicate|warning' || true)"
if [ -z "${DUP_WARN}" ]; then
  echo "  [OK] depmod clean (zero duplicate module warnings)"
else
  warn "depmod reported warnings:"
  echo "${DUP_WARN}"
fi

for mod in hi846 s5k3l6 fp5510 dbr_pen_probe v4l2loopback snd-soc-dbr-tfa9874 es7243e qcom-camss i2c-qcom-cci dby-chg fastrpc camcc-sm8250 pinctrl-lpass-lpi pinctrl-sm8250-lpass-lpi snd-soc-lpass-tx-macro snd-soc-lpass-va-macro q6afe; do
  printf '  [MOD] %-26s -> %s\n' "${mod}" "$(modinfo -n "${mod}" 2>/dev/null || echo MISSING)"
done

if [ -f "/usr/lib/modules/${KVER_EXPECTED}/backup-orig/dby-chg.ko" ]; then
  echo "  [OK] Stock dby-chg.ko backup preserved (rollback: ~/.local/share/dbr-bypass/rollback_bypass.sh)"
fi

echo ""
echo "ALL DONE! Please reboot once so new user groups (video/input/plugdev),"
echo "logind.conf.d, udev rules, BlueZ LE settings, and updated kernel modules take full effect."
