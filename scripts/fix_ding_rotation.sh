#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# DBR-W10 Ubuntu 26.04 DING (ding@rastersoft.com) Wayland Rotation & Tooltip Fix
#
# Fixes two upstream GTK3/DING bugs on Wayland rotating tablets:
# 1) desktopManager.js: After rotating Portrait -> Landscape on Wayland, GTK3
#    non-resizable maximized xdg_toplevel windows stay clamped to the old
#    narrower width via resizeWindow(). Recreate fresh full-size grid windows
#    with _createGridWindows() when monitorschanged.length > 0 on Wayland.
# 2) desktopIconItem.js: Suppress phantom hover tooltips on short desktop icon
#    names (only show tooltip when filename length > 16 chars).
#
# Creates *.orig.bak backups on first run and is completely idempotent.
# ==============================================================================

DING_DIR="/usr/share/gnome-shell/extensions/ding@rastersoft.com/app"
DM_TARGET="${DING_DIR}/desktopManager.js"
DM_BACKUP="${DM_TARGET}.orig.bak"
DM_MARKER="DBR-W10 Wayland rotation fix"

ITEM_TARGET="${DING_DIR}/desktopIconItem.js"
ITEM_BACKUP="${ITEM_TARGET}.orig.bak"

if [[ $EUID -ne 0 ]]; then
    echo "ERROR: Please run with sudo: sudo bash $0" >&2
    exit 1
fi

if [[ ! -f "$DM_TARGET" ]]; then
    echo "DING extension not found at ${DING_DIR}; nothing to patch."
    exit 0
fi

# --- 1. desktopManager.js: Wayland rotation full-size grid recreation ---------
if [[ ! -f "$DM_BACKUP" ]]; then
    cp -a "$DM_TARGET" "$DM_BACKUP"
    echo "[1/4] Backed up ${DM_TARGET} -> ${DM_BACKUP}"
else
    echo "[1/4] Existing backup preserved: ${DM_BACKUP}"
fi

echo "[2/4] Applying Wayland rotation grid-window recreation patch..."
python3 - "$DM_TARGET" "$DM_MARKER" <<'PYEOF'
import sys, pathlib

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]
src = target.read_text(encoding="utf-8")

if marker in src:
    print("  desktopManager.js patch already applied; skipping.")
    sys.exit(0)

anchor = """        if (gridschanged.length > 0) {
            this._fileList.forEach(x => x.removeFromGrid(false));"""

patch = """        if (!this.using_X11 && (monitorschanged.length > 0)) {
            // DBR-W10 Wayland rotation fix: GTK3 non-resizable maximized
            // xdg_toplevel windows stay clamped to old width after rotation
            // via resizeWindow(); recreate fresh full-size grid windows.
            this.rubberBand = false;
            this._fileList.forEach(x => x.removeFromGrid(false));
            this._desktopList = newdesktoplist;
            if (this._primaryIndex < this._desktopList.length) {
                this._primaryScreen = this._desktopList[this._primaryIndex];
            } else {
                this._primaryScreen = null;
            }
            this._createGridWindows();
            this._placeAllFilesOnGrids(true);
            return;
        }
        if (gridschanged.length > 0) {
            this._fileList.forEach(x => x.removeFromGrid(false));"""

count = src.count(anchor)
if count != 1:
    print(f"ERROR: unexpected anchor match count ({count}) in desktopManager.js", file=sys.stderr)
    sys.exit(2)

target.write_text(src.replace(anchor, patch, 1), encoding="utf-8")
print("  Applied desktopManager.js rotation patch.")
PYEOF

# --- 2. desktopIconItem.js: suppress phantom tooltips on short icon names -----
if [[ -f "$ITEM_TARGET" ]]; then
    if [[ ! -f "$ITEM_BACKUP" ]]; then
        cp -a "$ITEM_TARGET" "$ITEM_BACKUP"
        echo "[3/4] Backed up ${ITEM_TARGET} -> ${ITEM_BACKUP}"
    else
        echo "[3/4] Existing backup preserved: ${ITEM_BACKUP}"
    fi

    python3 - "$ITEM_TARGET" <<'PYEOF'
import sys, pathlib

target = pathlib.Path(sys.argv[1])
src = target.read_text(encoding="utf-8")
old = "        this._eventBox.set_tooltip_text(text);"
new = "        this._eventBox.set_tooltip_text(text && text.length > 16 ? text : null);"

if new in src:
    print("  desktopIconItem.js tooltip patch already applied; skipping.")
    sys.exit(0)
if src.count(old) != 1:
    print("  desktopIconItem.js anchor not found; skipping optional tooltip patch.")
    sys.exit(0)

target.write_text(src.replace(old, new, 1), encoding="utf-8")
print("  Applied desktopIconItem.js short-name tooltip patch.")
PYEOF
fi

# --- 3. Restart DING subprocess cleanly (no logout/reboot required) -----------
echo "[4/4] Restarting DING desktop subprocess..."
OLD_PIDS="$(pgrep -f 'ding@rastersoft\.com/app/ding\.js' || true)"
if [[ -n "$OLD_PIDS" ]]; then
    pkill -f 'ding@rastersoft\.com/app/ding\.js' || true
    sleep 2
    NEW_PIDS="$(pgrep -f 'ding@rastersoft\.com/app/ding\.js' || true)"
    echo "  DING PIDs: ${OLD_PIDS} -> ${NEW_PIDS:-waiting for GNOME Shell respawn}"
else
    echo "  DING is not currently running; changes will apply on next GNOME login."
fi

echo "DING_ROTATION_FIX_DONE"
