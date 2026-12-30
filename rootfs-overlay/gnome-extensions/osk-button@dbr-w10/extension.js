import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as KeyboardUI from 'resource:///org/gnome/shell/ui/keyboard.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const POWER_SCHEMA = 'org.gnome.settings-daemon.plugins.power';
const TOUCHSCREEN_SCHEMA = 'org.gnome.settings-daemon.peripherals.touchscreen';
const A11Y_APPS_SCHEMA = 'org.gnome.desktop.a11y.applications';

const SENSOR_BUS = 'net.hadess.SensorProxy';
const SENSOR_PATH = '/net/hadess/SensorProxy';
const SENSOR_IFACE = 'net.hadess.SensorProxy';

const DISPLAY_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_IFACE = 'org.gnome.Mutter.DisplayConfig';

const PEN_CHARGER_STATUS_DIR = '/run/dbr-pen-charger';
const PEN_CHARGER_STATUS_PATH = '/run/dbr-pen-charger/status';
const PEN_CHARGER_LEGACY_PATH = '/run/dbr-pen-charger.status';
const TABLET_CHG_ONLINE_PATH = '/sys/class/power_supply/dby-chg/online';
const TABLET_BYPASS_STATUS_PATH = '/sys/module/dby_chg/parameters/bypass_status';
const TABLET_FG_DIR = '/sys/class/power_supply/dby-fg';
const TABLET_TCPM_DIR = '/sys/class/power_supply/tcpm-source-psy-c440000.spmi:pmic@2:typec@1500';
const CHARGE_PILL_HOLD_MS = 3600;
const STYLUS_CANVAS_PX = 28;
const STYLUS_CANVAS_HALF = STYLUS_CANVAS_PX / 2;

// Matches Mutter logical DisplayConfig transform after DRM panel-orientation=90 offset
const ORIENT_TO_TRANSFORM = {
    'right-up': 0,   // Landscape normal (front camera at top)
    'normal': 1,     // Portrait (power key at top, camera on right)
    'left-up': 2,    // Landscape upside-down (front camera at bottom)
    'bottom-up': 3,  // Portrait (USB-C at top, camera on left)
};

// Silky HarmonyOS-style auto-brightness ramp parameters (60 fps continuous PWM)
const RAMP_TICK_MS = 16;             // ~60 fps micro-stepping across 3932 RT4539 hardware levels
const DEBOUNCE_BRIGHTEN_MS = 400;    // quick response when ambient gets brighter
const DEBOUNCE_DIM_MS = 900;         // anti-flicker guard when hand briefly shadows bezel
const TAU_BRIGHTEN_SEC = 0.45;       // ~1.35s smooth glide up
const TAU_DIM_SEC = 0.95;            // ~2.8s ultra-gentle fade down
const TARGET_HYSTERESIS = 0.012;     // ignore < 1.2% static noise
const TARGET_EPSILON = 0.0005;       // finish within ~2/3932 hardware counts

function clamp01(v) {
    return Math.max(0.0, Math.min(1.0, v));
}

function luxToPerceptualTarget(lux) {
    // Continuous perceptual log curve calibrated for MatePad 11 2023 IPS matte display
    //   0 lux -> 0.06, 5 lux -> 0.23, 20 lux -> 0.37, 80 lux -> 0.53,
    // 300 lux -> 0.70, 1000 lux -> 0.85, 3000+ lux -> 1.00
    const norm = Math.log10(Math.max(0.0, lux) + 1.0) / Math.log10(3001.0);
    return clamp01(0.06 + 0.94 * Math.pow(norm, 1.15));
}

const FallbackAutoRotateToggle = GObject.registerClass(
class FallbackAutoRotateToggle extends QuickToggle {
    _init(touchSettings) {
        super._init({
            title: '自动旋转',
            iconName: 'rotation-allowed-symbolic',
            visible: false,
        });

        this._touchSettings = touchSettings;
        this._touchSettings.bind(
            'orientation-lock',
            this,
            'checked',
            Gio.SettingsBindFlags.INVERT_BOOLEAN
        );

        this._lockChangedId = this._touchSettings.connect(
            'changed::orientation-lock',
            () => this._syncIcon()
        );
        this.connect('clicked', () => {
            const locked = this._touchSettings.get_boolean('orientation-lock');
            this._touchSettings.set_boolean('orientation-lock', !locked);
        });
        this._syncIcon();
    }

    _syncIcon() {
        const locked = this._touchSettings.get_boolean('orientation-lock');
        this.iconName = locked
            ? 'rotation-locked-symbolic'
            : 'rotation-allowed-symbolic';
    }

    destroy() {
        if (this._lockChangedId && this._touchSettings) {
            this._touchSettings.disconnect(this._lockChangedId);
            this._lockChangedId = 0;
        }
        this._touchSettings = null;
        super.destroy();
    }
});

export default class DbrTabletControlsExtension extends Extension {
    enable() {
        this._destroyed = false;
        this._powerSettings = new Gio.Settings({schema_id: POWER_SCHEMA});
        this._touchSettings = new Gio.Settings({schema_id: TOUCHSCREEN_SCHEMA});
        this._a11ySettings = new Gio.Settings({schema_id: A11Y_APPS_SCHEMA});

        // Brightness slider left icon state
        this._brightnessItem = null;
        this._iconClickId = 0;
        this._powerChangedId = 0;
        this._mountRetryId = 0;
        this._autoGIcon = null;
        this._manualGIcon = Gio.ThemedIcon.new('display-brightness-symbolic');

        const svgFile = this.dir.get_child('icons').get_child('display-brightness-auto-symbolic.svg');
        if (svgFile.query_exists(null))
            this._autoGIcon = Gio.FileIcon.new(svgFile);

        // Smooth 60fps auto-brightness ramper state
        this._bmWrapped = false;
        this._abGoal = -1.0;
        this._abPendingLuxTarget = -1.0;
        this._abDebounceId = 0;
        this._abRampId = 0;
        this._abLastTickUs = 0;
        this._hasLightSensor = false;
        this._lastLux = -1.0;

        // Lock-screen OSK & null-actor guard
        this._lockOskTimerId = 0;
        this._origProtoMaybeHandle = null;
        this._origInstMaybeHandle = null;
        this._sessionModeId = 0;

        // SensorProxy & mouse-friendly auto-rotate fallback
        this._sensorProxy = null;
        this._sensorPropsId = 0;
        this._sensorOwnerId = 0;
        this._hasAccel = false;
        this._accelClaimed = false;
        this._applyInFlight = false;
        this._pendingApply = null;

        this._monitorManager = global.backend.get_monitor_manager();
        this._panelOrientId = 0;
        this._monitorsChangedId = 0;
        this._touchLockId = 0;

        // Preserve current screen orientation when BT mouse connects (Mutter leaves touch-mode
        // and otherwise snaps this rotation=90 panel back to portrait transform=1)
        this._wasPanelManaged = false;
        this._savedTransform = 0;        // default landscape
        this._preserveTarget = null;
        this._preserveUntilMs = 0;
        this._preserveTimerIds = [];
        this._statePollTimerId = 0;

        this._rotateIndicator = null;
        this._rotateToggle = null;

        // Unified floating charge pill (M-Pencil magnetic wireless + MatePad USB-C charging)
        this._penFileMonitor = null;
        this._penFileChangedId = 0;
        this._penPollTimerId = 0;
        this._penBatterySubId = 0;
        this._penBatteryPct = null;
        this._penPill = null;
        this._penPillIconBadge = null;
        this._penPillIcon = null;
        this._penPillTitle = null;
        this._penPillSub = null;
        this._penPillPct = null;
        this._penPillBarFill = null;
        this._penPillBarWrap = null;
        this._penPillHideId = 0;
        this._pillActiveOwner = '';
        this._penStatusInited = false;
        this._lastAttachSeq = 0;
        this._lastFullSeq = 0;
        this._lastPenState = 'IDLE';

        // Tablet USB-C charging notification state (event-driven via UPower D-Bus)
        this._upowerSubId = 0;
        this._tabletOnline = false;
        this._tabletLastState = 0;
        this._tabletPct = null;
        this._tabletLastPopMs = 0;
        this._tabletLastPopKind = '';
        this._tabletPdRefreshId = 0;

        // Bluetooth accessory (headset/keyboard/mouse) connect + battery floating pill
        this._btPropsSubId = 0;
        this._btIfaceAddSubId = 0;
        this._btDevices = new Map();
        this._btPopTimers = new Map();
        this._btActivePath = null;

        // Custom M-Pencil hover / draw / eraser Cairo cursor (pixel-exact & stays visible until PROXIMITY_OUT)
        this._stylusCursor = null;
        this._stylusRepaintId = 0;
        this._stylusMode = 'hover';
        this._stylusDown = false;
        this._stylusVisible = false;
        this._stylusLastEvMs = 0;
        this._stylusCaptureId = 0;

        this._patchKeyboardNullGuard();
        this._installSmoothAutoBrightness();
        this._mountBrightnessIconToggle();
        this._setupLockScreenOsk();
        this._setupSensorProxyAndAutoRotate();
        this._setupPenChargeNotifier();
        this._setupTabletChargeNotifier();
        this._setupBluetoothConnectNotifier();
        this._setupCustomStylusCursor();
    }

    // -------------------------------------------------------------------------
    // 1. Guard Main.keyboard.maybeHandleEvent against null actors (GNOME 50 bug)
    // -------------------------------------------------------------------------
    _patchKeyboardNullGuard() {
        const proto = KeyboardUI.KeyboardManager.prototype;
        if (!this._origProtoMaybeHandle && typeof proto.maybeHandleEvent === 'function') {
            this._origProtoMaybeHandle = proto.maybeHandleEvent;
            const origProto = this._origProtoMaybeHandle;
            proto.maybeHandleEvent = function (event) {
                if (!event)
                    return false;
                const actor = global.stage.get_event_actor(event);
                if (!actor)
                    return false;
                return origProto.call(this, event);
            };
        }

        if (Main.keyboard && Object.prototype.hasOwnProperty.call(Main.keyboard, 'maybeHandleEvent')) {
            const current = Main.keyboard.maybeHandleEvent;
            if (typeof current === 'function') {
                this._origInstMaybeHandle = current;
                Main.keyboard.maybeHandleEvent = function (event) {
                    if (!event)
                        return false;
                    const actor = global.stage.get_event_actor(event);
                    if (!actor)
                        return false;
                    return current.call(this, event);
                };
            }
        }
    }

    _unpatchKeyboardNullGuard() {
        if (this._origProtoMaybeHandle) {
            KeyboardUI.KeyboardManager.prototype.maybeHandleEvent = this._origProtoMaybeHandle;
            this._origProtoMaybeHandle = null;
        }
        if (this._origInstMaybeHandle && Main.keyboard) {
            Main.keyboard.maybeHandleEvent = this._origInstMaybeHandle;
            this._origInstMaybeHandle = null;
        }
    }

    // -------------------------------------------------------------------------
    // 2. Clickable left sun icon on Brightness slider (sun <-> sun+A symbolic)
    // -------------------------------------------------------------------------
    _mountBrightnessIconToggle(attempt = 0) {
        if (this._destroyed || this._brightnessItem)
            return;

        const qs = Main.panel?.statusArea?.quickSettings;
        const item = qs?._brightness?.quickSettingsItems?.[0];
        if (!item) {
            if (attempt < 15) {
                this._mountRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._mountRetryId = 0;
                    this._mountBrightnessIconToggle(attempt + 1);
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        this._brightnessItem = item;
        item.iconReactive = true;
        item.iconLabel = '切换自动亮度';

        this._iconClickId = item.connect('icon-clicked', () => {
            if (!this._powerSettings)
                return;
            const cur = this._powerSettings.get_boolean('ambient-enabled');
            this._powerSettings.set_boolean('ambient-enabled', !cur);
        });

        this._powerChangedId = this._powerSettings.connect(
            'changed::ambient-enabled',
            () => this._onAmbientEnabledChanged()
        );

        this._syncBrightnessIcon();
    }

    _syncBrightnessIcon() {
        if (!this._brightnessItem || !this._powerSettings)
            return;
        const enabled = this._powerSettings.get_boolean('ambient-enabled');
        if (enabled && this._autoGIcon) {
            this._brightnessItem.gicon = this._autoGIcon;
            this._brightnessItem.iconLabel = '自动亮度：已开启（点击关闭）';
        } else {
            this._brightnessItem.gicon = this._manualGIcon;
            this._brightnessItem.iconLabel = '自动亮度：已关闭（点击开启）';
        }
    }

    // -------------------------------------------------------------------------
    // 3. Silky 60fps HarmonyOS-style Perceptual Auto-Brightness Ramper
    // -------------------------------------------------------------------------
    _installSmoothAutoBrightness() {
        const bm = Main.brightnessManager;
        if (!bm || this._bmWrapped)
            return;

        const self = this;
        Object.defineProperty(bm, 'autoBrightnessTarget', {
            configurable: true,
            get() {
                return bm._abTarget;
            },
            set(target) {
                self._onExternalAutoBrightnessTarget(target);
            },
        });
        this._bmWrapped = true;
    }

    _uninstallSmoothAutoBrightness() {
        this._stopAutoBrightnessTimers();
        if (this._bmWrapped && Main.brightnessManager) {
            delete Main.brightnessManager.autoBrightnessTarget;
            this._bmWrapped = false;
        }
    }

    _stopAutoBrightnessTimers() {
        if (this._abDebounceId) {
            GLib.source_remove(this._abDebounceId);
            this._abDebounceId = 0;
        }
        if (this._abRampId) {
            GLib.source_remove(this._abRampId);
            this._abRampId = 0;
        }
        this._abLastTickUs = 0;
    }

    _getCurrentEffectiveBrightness() {
        const bm = Main.brightnessManager;
        if (!bm || !bm.globalScale)
            return 0.5;
        const bias = bm.globalScale.value - 0.5;
        if (bm._abTarget >= 0.0)
            return clamp01(bm._abTarget + bias);
        return clamp01(bm.globalScale.value);
    }

    _onAmbientEnabledChanged() {
        this._syncBrightnessIcon();
        const enabled = this._powerSettings.get_boolean('ambient-enabled');
        const bm = Main.brightnessManager;
        if (!bm)
            return;

        if (!enabled) {
            // Seamless handoff to manual mode without brightness flash
            const curEff = this._getCurrentEffectiveBrightness();
            this._stopAutoBrightnessTimers();
            this._abGoal = -1.0;
            bm._abTarget = -1.0;
            if (bm.globalScale) {
                bm._inhibitUpdates = true;
                bm.globalScale.value = curEff;
                for (const s of bm.scales)
                    s.syncWithScale(bm.globalScale);
                bm._inhibitUpdates = false;
            }
            bm._sync({showOSD: false});
        } else {
            // Seamless handoff to auto mode starting from exact current brightness
            const curEff = this._getCurrentEffectiveBrightness();
            this._stopAutoBrightnessTimers();
            if (bm.globalScale) {
                bm._inhibitUpdates = true;
                bm.globalScale.value = 0.5;
                for (const s of bm.scales)
                    s.syncWithScale(bm.globalScale);
                bm._inhibitUpdates = false;
            }
            bm._abTarget = curEff;
            this._abGoal = curEff;
            bm._sync({showOSD: false});

            if (this._lastLux >= 0.0)
                this._scheduleSmoothTarget(luxToPerceptualTarget(this._lastLux), true);
        }
    }

    _onExternalAutoBrightnessTarget(target) {
        const bm = Main.brightnessManager;
        if (!bm)
            return;

        if (target < 0.0) {
            if (!this._powerSettings.get_boolean('ambient-enabled')) {
                this._stopAutoBrightnessTimers();
                this._abGoal = -1.0;
                bm._abTarget = -1.0;
                bm._sync({showOSD: false});
            }
            return;
        }

        if (!this._powerSettings.get_boolean('ambient-enabled'))
            return;

        if (this._hasLightSensor && this._lastLux >= 0.0)
            this._scheduleSmoothTarget(luxToPerceptualTarget(this._lastLux), bm._abTarget < 0.0);
        else
            this._scheduleSmoothTarget(clamp01(target), bm._abTarget < 0.0);
    }

    _onLuxUpdated(lux) {
        this._lastLux = Math.max(0.0, lux);
        if (!this._powerSettings || !this._powerSettings.get_boolean('ambient-enabled'))
            return;
        const bm = Main.brightnessManager;
        if (!bm)
            return;
        const target = luxToPerceptualTarget(this._lastLux);
        this._scheduleSmoothTarget(target, bm._abTarget < 0.0);
    }

    _scheduleSmoothTarget(target, immediate = false) {
        const bm = Main.brightnessManager;
        if (!bm)
            return;

        if (bm._abTarget < 0.0) {
            const curEff = this._getCurrentEffectiveBrightness();
            const bias = bm.globalScale ? (bm.globalScale.value - 0.5) : 0.0;
            bm._abTarget = clamp01(curEff - bias);
            this._abGoal = bm._abTarget;
        }

        const current = bm._abTarget;
        if (!immediate && this._abGoal >= 0.0 && Math.abs(target - this._abGoal) < TARGET_HYSTERESIS)
            return;

        this._abPendingLuxTarget = target;

        if (this._abDebounceId) {
            GLib.source_remove(this._abDebounceId);
            this._abDebounceId = 0;
        }

        if (immediate) {
            this._abGoal = target;
            this._ensureRampRunning();
            return;
        }

        const delayMs = target > current ? DEBOUNCE_BRIGHTEN_MS : DEBOUNCE_DIM_MS;
        this._abDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._abDebounceId = 0;
            if (this._destroyed || !this._powerSettings?.get_boolean('ambient-enabled'))
                return GLib.SOURCE_REMOVE;
            this._abGoal = this._abPendingLuxTarget;
            this._ensureRampRunning();
            return GLib.SOURCE_REMOVE;
        });
    }

    _ensureRampRunning() {
        if (this._abRampId)
            return;
        this._abLastTickUs = GLib.get_monotonic_time();
        this._abRampId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RAMP_TICK_MS, () => {
            return this._onRampTick();
        });
    }

    _onRampTick() {
        const bm = Main.brightnessManager;
        if (this._destroyed || !bm || this._abGoal < 0.0 ||
            !this._powerSettings?.get_boolean('ambient-enabled')) {
            this._abRampId = 0;
            this._abLastTickUs = 0;
            return GLib.SOURCE_REMOVE;
        }

        const nowUs = GLib.get_monotonic_time();
        const dtSec = Math.min(0.1, Math.max(0.004, (nowUs - this._abLastTickUs) / 1e6));
        this._abLastTickUs = nowUs;

        const cur = bm._abTarget >= 0.0 ? bm._abTarget : this._abGoal;
        const diff = this._abGoal - cur;

        if (Math.abs(diff) <= TARGET_EPSILON) {
            bm._abTarget = this._abGoal;
            bm._sync({showOSD: false});
            this._abRampId = 0;
            this._abLastTickUs = 0;
            return GLib.SOURCE_REMOVE;
        }

        const tau = diff > 0 ? TAU_BRIGHTEN_SEC : TAU_DIM_SEC;
        const alpha = 1.0 - Math.exp(-dtSec / tau);
        let step = diff * alpha;
        const minStep = 0.0004;
        if (Math.abs(step) < minStep)
            step = Math.sign(diff) * Math.min(Math.abs(diff), minStep);

        bm._abTarget = clamp01(cur + step);
        bm._sync({showOSD: false});
        return GLib.SOURCE_CONTINUE;
    }

    // -------------------------------------------------------------------------
    // 4. Guarantee Lock-Screen Virtual Keyboard (portrait/landscape + BT mouse)
    // -------------------------------------------------------------------------
    _setupLockScreenOsk() {
        this._sessionModeId = Main.sessionMode.connect('updated', () => {
            this._onSessionModeUpdated();
        });
        this._onSessionModeUpdated();
    }

    _onSessionModeUpdated() {
        if (this._lockOskTimerId) {
            GLib.source_remove(this._lockOskTimerId);
            this._lockOskTimerId = 0;
        }

        if (Main.sessionMode.currentMode === 'unlock-dialog') {
            this._lockOskTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                this._lockOskTimerId = 0;
                if (!this._destroyed && Main.sessionMode.currentMode === 'unlock-dialog') {
                    if (!this._a11ySettings.get_boolean('screen-keyboard-enabled'))
                        this._a11ySettings.set_boolean('screen-keyboard-enabled', true);
                }
                return GLib.SOURCE_REMOVE;
            });
        }

        this._syncFallbackAutoRotate();
    }

    // -------------------------------------------------------------------------
    // 5. SensorProxy bridge (Lux for smooth auto-brightness + BT-mouse auto-rotate)
    // -------------------------------------------------------------------------
    _nowMs() {
        return Math.floor(GLib.get_monotonic_time() / 1000);
    }

    _inPreserveWindow() {
        return this._preserveTarget !== null && this._nowMs() <= this._preserveUntilMs;
    }

    _clearPreserveGuard() {
        for (const id of this._preserveTimerIds) {
            try {
                GLib.source_remove(id);
            } catch (_e) {
            }
        }
        this._preserveTimerIds = [];
        this._preserveTarget = null;
        this._preserveUntilMs = 0;
    }

    _startPreserveGuard(targetTransform) {
        if (this._statePollTimerId) {
            GLib.source_remove(this._statePollTimerId);
            this._statePollTimerId = 0;
        }
        this._clearPreserveGuard();
        this._preserveTarget = targetTransform;
        this._preserveUntilMs = this._nowMs() + 2500;

        // Enforce across both sync and async Mutter KMS reconfigurations after pointer attach
        for (const delayMs of [30, 180, 500, 1100]) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                this._preserveTimerIds = this._preserveTimerIds.filter(x => x !== id);
                if (!this._destroyed &&
                    !this._monitorManager.get_panel_orientation_managed() &&
                    this._inPreserveWindow()) {
                    this._applyTransform(this._preserveTarget, true);
                }
                return GLib.SOURCE_REMOVE;
            });
            this._preserveTimerIds.push(id);
        }
    }

    _readCurrentTransform(callback) {
        Gio.DBus.session.call(
            DISPLAY_BUS,
            DISPLAY_PATH,
            DISPLAY_IFACE,
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [_serial, monitors, logicalMonitors] = reply.recursiveUnpack();
                    if (monitors.length !== 1 || logicalMonitors.length !== 1) {
                        callback(null);
                        return;
                    }
                    const [_spec, _modes, monProps] = monitors[0];
                    const isBuiltin = monProps['is-builtin']?.deep_unpack?.() ?? monProps['is-builtin'];
                    if (!isBuiltin) {
                        callback(null);
                        return;
                    }
                    const currentTransform = logicalMonitors[0][3];
                    callback(typeof currentTransform === 'number' ? currentTransform : null);
                } catch (_e) {
                    callback(null);
                }
            }
        );
    }

    _scheduleTransformPoll() {
        if (this._statePollTimerId) {
            GLib.source_remove(this._statePollTimerId);
            this._statePollTimerId = 0;
        }
        this._statePollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._statePollTimerId = 0;
            if (this._destroyed || this._inPreserveWindow())
                return GLib.SOURCE_REMOVE;
            this._readCurrentTransform(t => {
                if (!this._destroyed && t !== null && !this._inPreserveWindow())
                    this._savedTransform = t;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _setupSensorProxyAndAutoRotate() {
        this._rotateToggle = new FallbackAutoRotateToggle(this._touchSettings);
        this._rotateIndicator = new SystemIndicator();
        this._rotateIndicator.quickSettingsItems.push(this._rotateToggle);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._rotateIndicator);

        this._wasPanelManaged = this._monitorManager.get_panel_orientation_managed();
        this._readCurrentTransform(t => {
            if (!this._destroyed && t !== null)
                this._savedTransform = t;
        });

        this._panelOrientId = this._monitorManager.connect(
            'notify::panel-orientation-managed',
            () => {
                const nowManaged = this._monitorManager.get_panel_orientation_managed();
                const wasManaged = this._wasPanelManaged;
                this._wasPanelManaged = nowManaged;

                if (wasManaged && !nowManaged) {
                    // External mouse/pointer connected: keep current screen orientation
                    // (default landscape = 0) instead of Mutter's portrait reset.
                    const keepTransform = (this._savedTransform !== null && this._savedTransform !== undefined)
                        ? this._savedTransform : 0;
                    this._startPreserveGuard(keepTransform);
                } else if (!wasManaged && nowManaged) {
                    this._clearPreserveGuard();
                }

                this._syncFallbackAutoRotate();
            }
        );
        this._monitorsChangedId = this._monitorManager.connect(
            'monitors-changed',
            () => {
                this._onStylusMonitorsChanged();
                this._syncFallbackAutoRotate();
                if (!this._monitorManager.get_panel_orientation_managed() && this._inPreserveWindow()) {
                    this._applyTransform(this._preserveTarget, true);
                    return;
                }
                this._scheduleTransformPoll();
            }
        );
        this._touchLockId = this._touchSettings.connect(
            'changed::orientation-lock',
            () => this._syncFallbackAutoRotate()
        );

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.NONE,
            null,
            SENSOR_BUS,
            SENSOR_PATH,
            SENSOR_IFACE,
            null,
            (_src, res) => {
                if (this._destroyed)
                    return;
                try {
                    this._sensorProxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    console.warn(`DBR-W10: failed to create SensorProxy: ${e.message}`);
                    return;
                }

                this._sensorPropsId = this._sensorProxy.connect(
                    'g-properties-changed',
                    (_proxy, changed) => this._onSensorPropsChanged(changed)
                );
                this._sensorOwnerId = this._sensorProxy.connect(
                    'notify::g-name-owner',
                    () => {
                        this._accelClaimed = false;
                        this._readSensorState();
                        this._syncFallbackAutoRotate();
                    }
                );

                this._readSensorState();
                this._syncFallbackAutoRotate();
            }
        );
    }

    _readSensorState() {
        if (!this._sensorProxy || !this._sensorProxy.g_name_owner) {
            this._hasAccel = false;
            this._hasLightSensor = false;
            return;
        }
        const vAccel = this._sensorProxy.get_cached_property('HasAccelerometer');
        this._hasAccel = vAccel ? vAccel.get_boolean() : false;
        const vLight = this._sensorProxy.get_cached_property('HasAmbientLight');
        this._hasLightSensor = vLight ? vLight.get_boolean() : false;
        const vLux = this._sensorProxy.get_cached_property('LightLevel');
        if (vLux && this._hasLightSensor) {
            const lux = vLux.get_double();
            if (lux >= 0.0)
                this._onLuxUpdated(lux);
        }
    }

    _isFallbackMode() {
        if (!this._sensorProxy || !this._sensorProxy.g_name_owner)
            return false;
        if (!this._hasAccel)
            return false;
        if (this._monitorManager.get_panel_orientation_managed())
            return false;
        return Main.layoutManager.monitors.length === 1;
    }

    _syncFallbackAutoRotate() {
        if (this._destroyed)
            return;

        const fallback = this._isFallbackMode();
        if (this._rotateToggle)
            this._rotateToggle.visible = fallback;

        const locked = this._touchSettings.get_boolean('orientation-lock');
        const wantClaim = fallback && !locked;

        if (wantClaim && !this._accelClaimed) {
            this._accelClaimed = true;
            this._sensorProxy.call(
                'ClaimAccelerometer',
                null,
                Gio.DBusCallFlags.NONE,
                3000,
                null,
                (proxy, res) => {
                    try {
                        proxy.call_finish(res);
                        // Sync current physical orientation if tilted (unless preserve guard already handles it)
                        const tilt = proxy.get_cached_property('AccelerometerTilt')?.get_string?.() ?? '';
                        const orient = proxy.get_cached_property('AccelerometerOrientation')?.get_string?.() ?? '';
                        if (!this._inPreserveWindow() && tilt !== 'flat' && orient in ORIENT_TO_TRANSFORM && this._accelClaimed && this._isFallbackMode()) {
                            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                                if (!this._destroyed && !this._inPreserveWindow() && this._accelClaimed && this._isFallbackMode() &&
                                    !this._touchSettings.get_boolean('orientation-lock')) {
                                    this._applyOrientation(orient);
                                }
                                return GLib.SOURCE_REMOVE;
                            });
                        }
                    } catch (e) {
                        this._accelClaimed = false;
                        console.warn(`DBR-W10: ClaimAccelerometer failed: ${e.message}`);
                    }
                }
            );
        } else if (!wantClaim && this._accelClaimed) {
            this._accelClaimed = false;
            if (this._sensorProxy && this._sensorProxy.g_name_owner) {
                this._sensorProxy.call(
                    'ReleaseAccelerometer',
                    null,
                    Gio.DBusCallFlags.NONE,
                    3000,
                    null,
                    (proxy, res) => {
                        try {
                            proxy.call_finish(res);
                        } catch (_e) {
                        }
                    }
                );
            }
        }
    }

    _onSensorPropsChanged(changed) {
        if (this._destroyed)
            return;

        const dict = changed.recursiveUnpack();
        if ('HasAccelerometer' in dict) {
            this._hasAccel = Boolean(dict['HasAccelerometer']);
            this._syncFallbackAutoRotate();
        }
        if ('HasAmbientLight' in dict) {
            this._hasLightSensor = Boolean(dict['HasAmbientLight']);
        }
        if ('LightLevel' in dict) {
            const lux = Number(dict['LightLevel']);
            if (Number.isFinite(lux) && lux >= 0.0)
                this._onLuxUpdated(lux);
        }
        if ('AccelerometerOrientation' in dict) {
            const orient = dict['AccelerometerOrientation'];
            if (this._accelClaimed && this._isFallbackMode() &&
                !this._touchSettings.get_boolean('orientation-lock') &&
                orient in ORIENT_TO_TRANSFORM) {
                this._clearPreserveGuard();
                this._applyOrientation(orient);
            }
        }
    }

    _applyOrientation(orient) {
        const targetTransform = ORIENT_TO_TRANSFORM[orient];
        if (targetTransform === undefined)
            return;
        this._applyTransform(targetTransform, false);
    }

    _applyTransform(targetTransform, isPreserve = false) {
        if (targetTransform === undefined || targetTransform === null)
            return;

        if (this._applyInFlight) {
            this._pendingApply = {targetTransform, isPreserve};
            return;
        }
        this._applyInFlight = true;
        this._pendingApply = null;

        Gio.DBus.session.call(
            DISPLAY_BUS,
            DISPLAY_PATH,
            DISPLAY_IFACE,
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                if (this._destroyed) {
                    this._applyInFlight = false;
                    return;
                }
                let reply;
                try {
                    reply = conn.call_finish(res);
                } catch (e) {
                    this._finishApply(`GetCurrentState failed: ${e.message}`);
                    return;
                }

                try {
                    const [serial, monitors, logicalMonitors] = reply.recursiveUnpack();
                    if (monitors.length !== 1 || logicalMonitors.length !== 1) {
                        this._finishApply();
                        return;
                    }

                    const [spec, modes, monProps] = monitors[0];
                    const isBuiltin = monProps['is-builtin']?.deep_unpack?.() ?? monProps['is-builtin'];
                    if (!isBuiltin) {
                        this._finishApply();
                        return;
                    }

                    const connector = spec[0];
                    let currentModeId = null;
                    for (const mode of modes) {
                        const modeId = mode[0];
                        const modeProps = mode[6];
                        const isCurrent = modeProps['is-current']?.deep_unpack?.() ?? modeProps['is-current'];
                        if (isCurrent) {
                            currentModeId = modeId;
                            break;
                        }
                    }
                    if (!currentModeId) {
                        this._finishApply();
                        return;
                    }

                    const [x, y, scale, currentTransform, primary] = logicalMonitors[0];
                    if (currentTransform === targetTransform) {
                        this._savedTransform = currentTransform;
                        this._finishApply();
                        return;
                    }

                    const params = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [
                        serial,
                        1,
                        [[x, y, scale, targetTransform, primary, [[connector, currentModeId, {}]]]],
                        {},
                    ]);

                    Gio.DBus.session.call(
                        DISPLAY_BUS,
                        DISPLAY_PATH,
                        DISPLAY_IFACE,
                        'ApplyMonitorsConfig',
                        params,
                        null,
                        Gio.DBusCallFlags.NONE,
                        3000,
                        null,
                        (c2, r2) => {
                            try {
                                c2.call_finish(r2);
                                this._savedTransform = targetTransform;
                            } catch (e2) {
                                console.warn(`DBR-W10: ApplyMonitorsConfig failed: ${e2.message}`);
                            }
                            this._finishApply();
                        }
                    );
                } catch (e) {
                    this._finishApply(`Parse display state failed: ${e.message}`);
                }
            }
        );
    }

    _finishApply(warnMsg = null) {
        if (warnMsg)
            console.warn(`DBR-W10: ${warnMsg}`);
        this._applyInFlight = false;
        const next = this._pendingApply;
        this._pendingApply = null;
        if (!this._destroyed && next) {
            if (next.isPreserve) {
                if (!this._monitorManager.get_panel_orientation_managed())
                    this._applyTransform(next.targetTransform, true);
            } else if (this._accelClaimed && this._isFallbackMode()) {
                this._applyTransform(next.targetTransform, false);
            }
        }
    }

    // -------------------------------------------------------------------------
    // 6. M-Pencil Magnetic Attach Charging Floating Pill Notification
    // -------------------------------------------------------------------------
    _setupPenChargeNotifier() {
        this._checkPenChargerStatus(true);
        this._refreshPenBatteryCache();

        // Keep M-Pencil battery % live-cached via BlueZ PropertiesChanged (0ms popup latency)
        try {
            this._penBatterySubId = Gio.DBus.system.signal_subscribe(
                'org.bluez',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                'org.bluez.Battery1',
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [ifaceName, changed] = params.recursiveUnpack();
                        if (ifaceName === 'org.bluez.Battery1' && 'Percentage' in changed) {
                            // Verify this BlueZ path belongs to M-Pencil (refresh cache cleanly)
                            this._refreshPenBatteryCache(path);
                        }
                    } catch (_e) {
                    }
                }
            );
        } catch (_e) {
            this._penBatterySubId = 0;
        }

        // Monitor /run/dbr-pen-charger directory: catches atomic os.replace() in < 1ms via inotify!
        try {
            const dir = Gio.File.new_for_path(PEN_CHARGER_STATUS_DIR);
            if (dir.query_exists(null)) {
                this._penFileMonitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            } else {
                const file = Gio.File.new_for_path(PEN_CHARGER_LEGACY_PATH);
                this._penFileMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            }
            this._penFileChangedId = this._penFileMonitor.connect('changed', (_mon, file, _other, evType) => {
                if (this._destroyed)
                    return;
                const name = file ? file.get_basename() : '';
                if (name && name.endsWith('.tmp'))
                    return;
                if (evType === Gio.FileMonitorEvent.CHANGED ||
                    evType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    evType === Gio.FileMonitorEvent.CREATED ||
                    evType === Gio.FileMonitorEvent.MOVED_IN ||
                    evType === Gio.FileMonitorEvent.RENAMED) {
                    this._checkPenChargerStatus(false);
                }
            });
        } catch (e) {
            console.warn(`DBR-W10: pen status monitor failed: ${e.message}`);
        }

        // Gentle safety poll only as backup if directory wasn't present at login
        this._penPollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._checkPenChargerStatus(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _readPenChargerStatus() {
        for (const p of [PEN_CHARGER_STATUS_PATH, PEN_CHARGER_LEGACY_PATH]) {
            try {
                const [ok, bytes] = GLib.file_get_contents(p);
                if (!ok || !bytes)
                    continue;
                const text = new TextDecoder('utf-8').decode(bytes);
                const kv = {};
                for (const line of text.split('\n')) {
                    const idx = line.indexOf('=');
                    if (idx > 0)
                        kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
                }
                if (Object.keys(kv).length > 0)
                    return kv;
            } catch (_e) {
            }
        }
        return null;
    }

    _checkPenChargerStatus(isInitial) {
        const st = this._readPenChargerStatus();
        if (!st)
            return;

        const state = st.state || 'IDLE';
        const attachSeq = Number.parseInt(st.attach_seq || '0', 10) || 0;
        const fullSeq = Number.parseInt(st.full_seq || '0', 10) || 0;

        if (isInitial || !this._penStatusInited) {
            this._penStatusInited = true;
            this._lastAttachSeq = attachSeq;
            this._lastFullSeq = fullSeq;
            this._lastPenState = state;
            return;
        }

        const newAttach = attachSeq > this._lastAttachSeq;
        const newFull = fullSeq > this._lastFullSeq;
        const fallbackChargingEdge = (attachSeq === 0 && state === 'CHARGING' && this._lastPenState !== 'CHARGING');

        this._lastAttachSeq = attachSeq;
        this._lastFullSeq = fullSeq;
        this._lastPenState = state;

        if (newFull) {
            // Instant display using cached %, then live-refresh from BlueZ in background
            this._showPenChargePill('full', this._penBatteryPct ?? 100);
            this._refreshPenBatteryCache(null, pct => {
                if (!this._destroyed && this._penPill && this._penPill.visible &&
                    this._pillActiveOwner === 'pen' && pct !== null)
                    this._updatePenPillBattery('full', pct);
            });
        } else if (newAttach || fallbackChargingEdge) {
            this._showPenChargePill('charging', this._penBatteryPct);
            this._refreshPenBatteryCache(null, pct => {
                if (!this._destroyed && this._penPill && this._penPill.visible &&
                    this._pillActiveOwner === 'pen' && pct !== null)
                    this._updatePenPillBattery('charging', pct);
            });
        }
    }

    _refreshPenBatteryCache(_hintPath = null, onDone = null) {
        Gio.DBus.system.call(
            'org.bluez',
            '/',
            'org.freedesktop.DBus.ObjectManager',
            'GetManagedObjects',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            1500,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                let pct = null;
                try {
                    const reply = conn.call_finish(res);
                    const [objects] = reply.recursiveUnpack();
                    for (const ifaces of Object.values(objects)) {
                        const dev = ifaces['org.bluez.Device1'];
                        if (!dev)
                            continue;
                        const name = String(dev['Name'] ?? dev['Alias'] ?? '').toLowerCase();
                        const modalias = String(dev['Modalias'] ?? '').toLowerCase();
                        if (!name.includes('m-pencil') && !modalias.includes('v12d1p10a5'))
                            continue;
                        const bat = ifaces['org.bluez.Battery1'];
                        if (bat && bat['Percentage'] !== undefined) {
                            const val = Number(bat['Percentage']);
                            if (Number.isFinite(val) && val >= 0 && val <= 100) {
                                pct = Math.round(val);
                                break;
                            }
                        }
                    }
                } catch (_e) {
                }
                if (pct !== null)
                    this._penBatteryPct = pct;
                if (onDone)
                    onDone(pct);
            }
        );
    }

    _ensurePenChargePill() {
        if (this._penPill)
            return;

        this._penPill = new St.BoxLayout({
            vertical: false,
            reactive: false,
            can_focus: false,
            visible: false,
            style: [
                'background-color: rgba(24, 27, 34, 0.92);',
                'border: 1px solid rgba(255, 255, 255, 0.16);',
                'border-radius: 999px;',
                'padding: 9px 18px 9px 12px;',
                'box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);',
                'spacing: 12px;',
            ].join(' '),
        });

        this._penPillIcon = new St.Icon({
            icon_name: 'input-tablet-symbolic',
            icon_size: 18,
            style: 'color: #34d399;',
        });
        this._penPillIconBadge = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: [
                'width: 34px;',
                'height: 34px;',
                'border-radius: 17px;',
                'background-color: rgba(52, 211, 153, 0.20);',
            ].join(' '),
            child: this._penPillIcon,
        });
        this._penPill.add_child(this._penPillIconBadge);

        const textBox = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 1px;',
        });
        this._penPillTitle = new St.Label({
            text: 'HUAWEI M-Pencil',
            style: 'font-size: 13px; font-weight: 700; color: #f8fafc;',
        });
        this._penPillSub = new St.Label({
            text: '磁吸无线充电中',
            style: 'font-size: 11px; font-weight: 500; color: #34d399;',
        });
        textBox.add_child(this._penPillTitle);
        textBox.add_child(this._penPillSub);
        this._penPill.add_child(textBox);

        const batBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 7px; margin-left: 6px;',
        });

        this._penPillBarWrap = new St.Bin({
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            style: [
                'width: 34px;',
                'height: 16px;',
                'border-radius: 5px;',
                'border: 1.5px solid rgba(255, 255, 255, 0.58);',
                'padding: 2px;',
                'background-color: rgba(255, 255, 255, 0.08);',
            ].join(' '),
        });
        this._penPillBarFill = new St.Widget({
            style: 'width: 22px; height: 9px; border-radius: 2.5px; background-color: #34d399;',
        });
        this._penPillBarWrap.set_child(this._penPillBarFill);
        batBox.add_child(this._penPillBarWrap);

        this._penPillPct = new St.Label({
            text: '⚡',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 13px; font-weight: 700; color: #f8fafc;',
        });
        batBox.add_child(this._penPillPct);

        this._penPill.add_child(batBox);
        Main.layoutManager.uiGroup.add_child(this._penPill);
    }

    _applyFloatingPillVisual({
        owner,
        iconName,
        accentColor,
        badgeBg,
        title,
        subtitle,
        pct,
        isFull = false,
        showBolt = true,
    }) {
        if (!this._penPill)
            return;
        this._pillActiveOwner = owner;
        this._penPillIcon.icon_name = iconName;
        this._penPillIcon.set_style(`color: ${accentColor};`);
        this._penPillIconBadge.set_style(
            `width: 34px; height: 34px; border-radius: 17px; background-color: ${badgeBg};`
        );
        this._penPillTitle.text = title;
        this._penPillSub.text = subtitle;
        this._penPillSub.set_style(`font-size: 11px; font-weight: 500; color: ${accentColor};`);

        if (pct !== null && pct !== undefined && Number.isFinite(pct)) {
            const clamped = Math.max(0, Math.min(100, Math.round(pct)));
            const fillW = Math.max(3, Math.round((clamped / 100) * 27));
            const barColor = clamped <= 15 ? '#ef4444' : (clamped <= 25 ? '#f59e0b' : (showBolt ? accentColor : '#34d399'));
            this._penPillBarWrap.visible = true;
            this._penPillBarFill.set_style(
                `width: ${fillW}px; height: 9px; border-radius: 2.5px; background-color: ${barColor};`
            );
            this._penPillPct.visible = true;
            this._penPillPct.text = (showBolt && !isFull) ? `${clamped}% ⚡` : `${clamped}%`;
        } else if (showBolt) {
            this._penPillBarWrap.visible = false;
            this._penPillPct.visible = true;
            this._penPillPct.text = '⚡';
        } else {
            this._penPillBarWrap.visible = false;
            this._penPillPct.visible = false;
            this._penPillPct.text = '';
        }
    }

    _recenterFloatingPill() {
        if (!this._penPill || !this._penPill.visible)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        const [, natW] = this._penPill.get_preferred_width(-1);
        const panelH = Main.panel ? Main.panel.height : 32;
        this._penPill.set_position(
            monitor.x + Math.round((monitor.width - natW) / 2),
            monitor.y + panelH + 16
        );
    }

    _updatePenPillBattery(kind, pct) {
        const isFull = kind === 'full';
        this._applyFloatingPillVisual({
            owner: 'pen',
            iconName: 'input-tablet-symbolic',
            accentColor: '#34d399',
            badgeBg: 'rgba(52, 211, 153, 0.20)',
            title: 'HUAWEI M-Pencil',
            subtitle: isFull ? '磁吸充电已完成' : '磁吸无线充电中',
            pct,
            isFull,
        });
    }

    _showFloatingPill(visualOpts) {
        if (this._destroyed)
            return;
        this._ensurePenChargePill();
        this._applyFloatingPillVisual(visualOpts);

        if (this._penPillHideId) {
            GLib.source_remove(this._penPillHideId);
            this._penPillHideId = 0;
        }

        this._penPill.remove_all_transitions();
        this._penPill.visible = true;
        Main.layoutManager.uiGroup.set_child_above_sibling(this._penPill, null);

        const monitor = Main.layoutManager.primaryMonitor;
        const [, natW] = this._penPill.get_preferred_width(-1);
        const panelH = Main.panel ? Main.panel.height : 32;
        const x = monitor.x + Math.round((monitor.width - natW) / 2);
        const y = monitor.y + panelH + 16;
        this._penPill.set_position(x, y);

        this._penPill.opacity = 0;
        this._penPill.translation_y = -20;
        this._penPill.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });

        this._penPillHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CHARGE_PILL_HOLD_MS, () => {
            this._penPillHideId = 0;
            if (!this._destroyed && this._penPill) {
                this._penPill.ease({
                    opacity: 0,
                    translation_y: -16,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (this._penPill)
                            this._penPill.visible = false;
                    },
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _showPenChargePill(kind, pct) {
        const isFull = kind === 'full';
        this._showFloatingPill({
            owner: 'pen',
            iconName: 'input-tablet-symbolic',
            accentColor: '#34d399',
            badgeBg: 'rgba(52, 211, 153, 0.20)',
            title: 'HUAWEI M-Pencil',
            subtitle: isFull ? '磁吸充电已完成' : '磁吸无线充电中',
            pct,
            isFull,
        });
    }

    // -------------------------------------------------------------------------
    // 6b. MatePad 11 USB-C Charging Floating Pill Notification (UPower D-Bus)
    // -------------------------------------------------------------------------
    _readSysfsText(path) {
        try {
            const [ok, bytes] = GLib.file_get_contents(path);
            if (!ok || !bytes)
                return null;
            return new TextDecoder('utf-8').decode(bytes).trim();
        } catch (_e) {
            return null;
        }
    }

    _readTabletChargeInfo() {
        const onlineStr = this._readSysfsText(TABLET_CHG_ONLINE_PATH);
        const capStr = this._readSysfsText(`${TABLET_FG_DIR}/capacity`);
        const statusStr = this._readSysfsText(`${TABLET_FG_DIR}/status`) || '';
        const tcpmVStr = this._readSysfsText(`${TABLET_TCPM_DIR}/voltage_now`);
        const tcpmIStr = this._readSysfsText(`${TABLET_TCPM_DIR}/current_now`);
        const usbTypeStr = this._readSysfsText(`${TABLET_TCPM_DIR}/usb_type`) || '';
        const bpRaw = this._readSysfsText(TABLET_BYPASS_STATUS_PATH);
        let bypassActive = false;
        let bypassMode = '';
        let bypassLimit = 0;
        if (bpRaw) {
            const kv = {};
            for (const tok of bpRaw.split(/\s+/)) {
                const idx = tok.indexOf('=');
                if (idx > 0)
                    kv[tok.slice(0, idx)] = tok.slice(idx + 1);
            }
            bypassActive = kv.active === '1';
            bypassMode = kv.mode || '';
            bypassLimit = Number.parseInt(kv.limit_pct || '0', 10) || 0;
        }

        const online = onlineStr === '1';
        const pct = capStr !== null && capStr !== '' ? Number.parseInt(capStr, 10) : this._tabletPct;
        const vV = tcpmVStr ? Number.parseInt(tcpmVStr, 10) / 1e6 : 0;
        const iA = tcpmIStr ? Number.parseInt(tcpmIStr, 10) / 1e6 : 0;
        const pdWatts = (vV > 0 && iA > 0) ? Math.round(vV * iA) : 0;
        const isFast = vV >= 8.5 || pdWatts >= 15 || usbTypeStr.includes('[PD_PPS]');

        return {online, pct, statusStr, pdWatts, isFast, bypassActive, bypassMode, bypassLimit};
    }

    _buildTabletPillVisual(kind, info) {
        const isBypass = kind === 'bypass' || (info.online && info.bypassActive && info.bypassMode !== 'full' && kind !== 'charging');
        const isFull = !isBypass && (kind === 'full' || info.statusStr === 'Full');
        const isFast = !isFull && !isBypass && info.isFast;
        const accentColor = isBypass ? '#2dd4bf' : (isFast ? '#38bdf8' : '#34d399');
        const badgeBg = isBypass
            ? 'rgba(45, 212, 191, 0.22)'
            : (isFast ? 'rgba(56, 189, 248, 0.22)' : 'rgba(52, 211, 153, 0.20)');

        let subtitle;
        if (isBypass) {
            if (info.bypassMode === 'limit' && info.bypassLimit > 0)
                subtitle = `已达 ${info.bypassLimit}% 上限 · 硬件旁路直供`;
            else
                subtitle = '硬件旁路直供中 · 电芯休眠';
        } else if (isFull) {
            subtitle = '电池已充满 · 旁路直供中';
        } else if (isFast) {
            subtitle = info.pdWatts >= 15 ? `PD 快速充电 · ${info.pdWatts}W` : 'PD 快速充电中';
        } else if (info.pdWatts >= 8) {
            subtitle = `正在充电 · ${info.pdWatts}W`;
        } else {
            subtitle = '正在充电';
        }

        return {
            owner: 'tablet',
            iconName: (isFull || isBypass) ? 'battery-full-charged-symbolic' : 'battery-full-charging-symbolic',
            accentColor,
            badgeBg,
            title: 'MatePad 11',
            subtitle,
            pct: info.pct,
            isFull: isFull || isBypass,
        };
    }

    _setupTabletChargeNotifier() {
        const initInfo = this._readTabletChargeInfo();
        this._tabletOnline = initInfo.online;
        this._tabletPct = initInfo.pct;
        if (initInfo.statusStr === 'Charging')
            this._tabletLastState = 1;
        else if (initInfo.statusStr === 'Full')
            this._tabletLastState = 4;
        else if (initInfo.statusStr === 'Discharging')
            this._tabletLastState = 2;

        try {
            this._upowerSubId = Gio.DBus.system.signal_subscribe(
                'org.freedesktop.UPower',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                'org.freedesktop.UPower.Device',
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, path, _iface, _signal, params) => {
                    if (this._destroyed || !path)
                        return;
                    try {
                        const [ifaceName, changed] = params.recursiveUnpack();
                        if (ifaceName !== 'org.freedesktop.UPower.Device')
                            return;

                        if (path.includes('line_power_dby_chg') && 'Online' in changed) {
                            const online = Boolean(changed['Online']);
                            const wasOnline = this._tabletOnline;
                            this._tabletOnline = online;
                            if (!wasOnline && online) {
                                const cur = this._readTabletChargeInfo();
                                const kind = (cur.bypassActive && cur.bypassMode !== 'full') ? 'bypass' : 'charging';
                                this._triggerTabletChargePill(kind);
                            } else if (wasOnline && !online && this._tabletPdRefreshId) {
                                GLib.source_remove(this._tabletPdRefreshId);
                                this._tabletPdRefreshId = 0;
                            }
                        } else if (path.endsWith('/battery_dby_fg')) {
                            if ('Percentage' in changed) {
                                const p = Math.round(Number(changed['Percentage']));
                                if (Number.isFinite(p))
                                    this._tabletPct = p;
                            }
                            if ('State' in changed) {
                                const state = Number(changed['State']);
                                const prev = this._tabletLastState;
                                this._tabletLastState = state;
                                if (state === 1 && prev !== 1) {
                                    this._tabletOnline = true;
                                    this._triggerTabletChargePill('charging');
                                } else if (state === 4 && prev !== 4 && this._tabletOnline) {
                                    this._triggerTabletChargePill('full');
                                } else if (state === 5 && prev !== 5 && this._tabletOnline) {
                                    const cur = this._readTabletChargeInfo();
                                    if (cur.bypassActive && cur.bypassMode !== 'full')
                                        this._triggerTabletChargePill('bypass');
                                }
                            }
                        }
                    } catch (_e) {
                    }
                }
            );
        } catch (e) {
            console.warn(`DBR-W10: UPower charge monitor failed: ${e.message}`);
            this._upowerSubId = 0;
        }
    }

    _triggerTabletChargePill(kind) {
        if (this._destroyed)
            return;
        const now = this._nowMs();
        if (kind === this._tabletLastPopKind && (now - this._tabletLastPopMs) < 2500)
            return;
        this._tabletLastPopMs = now;
        this._tabletLastPopKind = kind;

        const info = this._readTabletChargeInfo();
        this._showFloatingPill(this._buildTabletPillVisual(kind, info));

        if (this._tabletPdRefreshId) {
            GLib.source_remove(this._tabletPdRefreshId);
            this._tabletPdRefreshId = 0;
        }
        if (kind === 'charging') {
            // Refresh once after ~1.2s so negotiated USB-C PD fast-charge voltage/wattage updates live
            this._tabletPdRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                this._tabletPdRefreshId = 0;
                if (!this._destroyed && this._tabletOnline &&
                    this._penPill && this._penPill.visible && this._pillActiveOwner === 'tablet') {
                    const updated = this._readTabletChargeInfo();
                    if (updated.online) {
                        this._applyFloatingPillVisual(this._buildTabletPillVisual('charging', updated));
                        this._recenterFloatingPill();
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // -------------------------------------------------------------------------
    // 6c. Bluetooth Headset / Keyboard / Mouse Connect + Battery Floating Pill
    // -------------------------------------------------------------------------
    _classifyBtAccessory(info) {
        const icon = String(info.icon || '').toLowerCase();
        const name = String(info.name || '').toLowerCase();
        const modalias = String(info.modalias || '').toLowerCase();
        const uuids = (info.uuids || []).map(u => String(u).toLowerCase());
        const hasAudioUuid = uuids.some(u =>
            u.startsWith('0000110b') || u.startsWith('0000111e') ||
            u.startsWith('00001108') || u.startsWith('0000184e') || u.startsWith('00001853')
        );
        const hasHidUuid = uuids.some(u => u.startsWith('00001812') || u.startsWith('00001124'));

        if (name.includes('m-pencil') || modalias.includes('v12d1p10a5')) {
            return {
                kind: 'stylus',
                iconName: 'input-tablet-symbolic',
                subtitle: '手写笔已连接',
                accentColor: '#34d399',
                badgeBg: 'rgba(52, 211, 153, 0.20)',
            };
        }
        if (icon.includes('headphone') || icon.includes('headset') ||
            name.includes('buds') || name.includes('pods') || name.includes('headphone') ||
            name.includes('headset') || name.includes('earbud') || name.includes('freebuds')) {
            return {
                kind: 'audio',
                iconName: icon.includes('headset') ? 'audio-headset-symbolic' : 'audio-headphones-symbolic',
                subtitle: '蓝牙耳机已连接',
                accentColor: '#818cf8',
                badgeBg: 'rgba(129, 140, 248, 0.22)',
            };
        }
        if (icon.includes('speaker') || icon.includes('audio-card') || hasAudioUuid) {
            return {
                kind: 'audio',
                iconName: icon.includes('speaker') ? 'audio-speakers-symbolic' : 'audio-headphones-symbolic',
                subtitle: icon.includes('speaker') ? '蓝牙音箱已连接' : '蓝牙音频已连接',
                accentColor: '#818cf8',
                badgeBg: 'rgba(129, 140, 248, 0.22)',
            };
        }
        if (icon.includes('keyboard') || name.includes('keyboard') || name.includes('kbd')) {
            return {
                kind: 'keyboard',
                iconName: 'input-keyboard-symbolic',
                subtitle: '蓝牙键盘已连接',
                accentColor: '#38bdf8',
                badgeBg: 'rgba(56, 189, 248, 0.22)',
            };
        }
        if (icon.includes('mouse') || icon.includes('touchpad') || name.includes('mouse')) {
            return {
                kind: 'mouse',
                iconName: 'input-mouse-symbolic',
                subtitle: '蓝牙鼠标已连接',
                accentColor: '#38bdf8',
                badgeBg: 'rgba(56, 189, 248, 0.22)',
            };
        }
        if (icon.includes('gaming') || hasHidUuid) {
            return {
                kind: 'hid',
                iconName: 'bluetooth-active-symbolic',
                subtitle: '蓝牙外设已连接',
                accentColor: '#38bdf8',
                badgeBg: 'rgba(56, 189, 248, 0.22)',
            };
        }
        return null;
    }

    _upsertBtDeviceFromIfaces(path, ifaces) {
        const dev = ifaces['org.bluez.Device1'];
        const bat = ifaces['org.bluez.Battery1'];
        let entry = this._btDevices.get(path);
        if (!entry) {
            entry = {
                name: '',
                icon: '',
                modalias: '',
                uuids: [],
                connected: false,
                pct: null,
                lastPopMs: 0,
            };
            this._btDevices.set(path, entry);
        }
        if (dev) {
            if (dev['Alias'] || dev['Name'])
                entry.name = String(dev['Alias'] || dev['Name']);
            if (dev['Icon'] !== undefined)
                entry.icon = String(dev['Icon']);
            if (dev['Modalias'] !== undefined)
                entry.modalias = String(dev['Modalias']);
            if (Array.isArray(dev['UUIDs']))
                entry.uuids = dev['UUIDs'].map(String);
            if ('Connected' in dev)
                entry.connected = Boolean(dev['Connected']);
        }
        if (bat && bat['Percentage'] !== undefined) {
            const p = Math.round(Number(bat['Percentage']));
            if (Number.isFinite(p) && p >= 0 && p <= 100)
                entry.pct = p;
        }
        return entry;
    }

    _setupBluetoothConnectNotifier() {
        // Snapshot already-connected BlueZ devices at login so we never spam on startup
        Gio.DBus.system.call(
            'org.bluez',
            '/',
            'org.freedesktop.DBus.ObjectManager',
            'GetManagedObjects',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [objects] = reply.recursiveUnpack();
                    for (const [path, ifaces] of Object.entries(objects)) {
                        if (ifaces['org.bluez.Device1'])
                            this._upsertBtDeviceFromIfaces(path, ifaces);
                    }
                } catch (_e) {
                }
            }
        );

        try {
            this._btIfaceAddSubId = Gio.DBus.system.signal_subscribe(
                'org.bluez',
                'org.freedesktop.DBus.ObjectManager',
                'InterfacesAdded',
                '/',
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _objPath, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [path, ifaces] = params.recursiveUnpack();
                        if (!path || !ifaces)
                            return;
                        const hadEntry = this._btDevices.has(path);
                        const wasConnected = hadEntry ? this._btDevices.get(path).connected : false;
                        const entry = this._upsertBtDeviceFromIfaces(path, ifaces);

                        if (ifaces['org.bluez.Battery1'] && entry.pct !== null)
                            this._maybeLiveUpdateBtPillBattery(path, entry);

                        if (ifaces['org.bluez.Device1'] && !wasConnected && entry.connected)
                            this._scheduleBtConnectPill(path);
                    } catch (_e) {
                    }
                }
            );
        } catch (_e) {
            this._btIfaceAddSubId = 0;
        }

        try {
            this._btPropsSubId = Gio.DBus.system.signal_subscribe(
                'org.bluez',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, path, _iface, _signal, params) => {
                    if (this._destroyed || !path || !path.startsWith('/org/bluez/'))
                        return;
                    try {
                        const [ifaceName, changed] = params.recursiveUnpack();
                        if (ifaceName === 'org.bluez.Device1') {
                            const prev = this._btDevices.get(path);
                            const wasConnected = prev ? prev.connected : false;
                            const entry = this._upsertBtDeviceFromIfaces(path, {'org.bluez.Device1': changed});
                            if (!wasConnected && entry.connected) {
                                this._scheduleBtConnectPill(path);
                            } else if (wasConnected && !entry.connected) {
                                this._cancelBtPopTimers(path);
                            }
                        } else if (ifaceName === 'org.bluez.Battery1' && 'Percentage' in changed) {
                            const entry = this._upsertBtDeviceFromIfaces(path, {'org.bluez.Battery1': changed});
                            this._maybeLiveUpdateBtPillBattery(path, entry);
                        }
                    } catch (_e) {
                    }
                }
            );
        } catch (_e) {
            this._btPropsSubId = 0;
        }
    }

    _cancelBtPopTimers(path) {
        const ids = this._btPopTimers.get(path);
        if (ids) {
            for (const id of ids) {
                try {
                    GLib.source_remove(id);
                } catch (_e) {
                }
            }
            this._btPopTimers.delete(path);
        }
    }

    _fetchBtDeviceMetadataAndBattery(path, callback) {
        Gio.DBus.system.call(
            'org.bluez',
            path,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', ['org.bluez.Device1']),
            null,
            Gio.DBusCallFlags.NONE,
            1200,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [props] = conn.call_finish(res).recursiveUnpack();
                    this._upsertBtDeviceFromIfaces(path, {'org.bluez.Device1': props});
                } catch (_e) {
                }

                // Also query org.bluez.Battery1 directly, falling back to UPower for HID battery devices
                Gio.DBus.system.call(
                    'org.bluez',
                    path,
                    'org.freedesktop.DBus.Properties',
                    'Get',
                    new GLib.Variant('(ss)', ['org.bluez.Battery1', 'Percentage']),
                    null,
                    Gio.DBusCallFlags.NONE,
                    1200,
                    null,
                    (c2, r2) => {
                        if (this._destroyed)
                            return;
                        let gotPct = false;
                        try {
                            const [val] = c2.call_finish(r2).recursiveUnpack();
                            const p = Math.round(Number(val));
                            if (Number.isFinite(p) && p >= 0 && p <= 100) {
                                const entry = this._btDevices.get(path);
                                if (entry)
                                    entry.pct = p;
                                gotPct = true;
                            }
                        } catch (_e) {
                        }
                        if (gotPct) {
                            callback(this._btDevices.get(path) || null);
                            return;
                        }
                        // Fallback: check UPower devices matching dev_XX_XX_XX_XX_XX_XX
                        const devTag = path.split('/').pop();
                        if (!devTag || !devTag.startsWith('dev_')) {
                            callback(this._btDevices.get(path) || null);
                            return;
                        }
                        Gio.DBus.system.call(
                            'org.freedesktop.UPower',
                            '/org/freedesktop/UPower',
                            'org.freedesktop.UPower',
                            'EnumerateDevices',
                            null,
                            null,
                            Gio.DBusCallFlags.NONE,
                            1200,
                            null,
                            (c3, r3) => {
                                if (this._destroyed)
                                    return;
                                let upPath = null;
                                try {
                                    const [paths] = c3.call_finish(r3).recursiveUnpack();
                                    upPath = paths.find(p => String(p).endsWith(devTag)) || null;
                                } catch (_e) {
                                }
                                if (!upPath) {
                                    callback(this._btDevices.get(path) || null);
                                    return;
                                }
                                Gio.DBus.system.call(
                                    'org.freedesktop.UPower',
                                    upPath,
                                    'org.freedesktop.DBus.Properties',
                                    'Get',
                                    new GLib.Variant('(ss)', ['org.freedesktop.UPower.Device', 'Percentage']),
                                    null,
                                    Gio.DBusCallFlags.NONE,
                                    1200,
                                    null,
                                    (c4, r4) => {
                                        if (this._destroyed)
                                            return;
                                        try {
                                            const [val] = c4.call_finish(r4).recursiveUnpack();
                                            const p = Math.round(Number(val));
                                            if (Number.isFinite(p) && p > 0 && p <= 100) {
                                                const entry = this._btDevices.get(path);
                                                if (entry)
                                                    entry.pct = p;
                                            }
                                        } catch (_e) {
                                        }
                                        callback(this._btDevices.get(path) || null);
                                    }
                                );
                            }
                        );
                    }
                );
            }
        );
    }

    _scheduleBtConnectPill(path) {
        const entry = this._btDevices.get(path);
        const now = this._nowMs();
        if (entry && (now - entry.lastPopMs) < 3000)
            return;

        this._cancelBtPopTimers(path);
        const timers = [];
        this._btPopTimers.set(path, timers);

        const removeTimerId = tid => {
            const arr = this._btPopTimers.get(path);
            if (!arr)
                return;
            const idx = arr.indexOf(tid);
            if (idx >= 0)
                arr.splice(idx, 1);
        };

        // Short 380ms head-start lets BLE GATT / HFP deliver Battery1.Percentage before first paint
        const showId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
            removeTimerId(showId);
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._fetchBtDeviceMetadataAndBattery(path, dev => {
                if (this._destroyed || !dev || !dev.connected)
                    return;
                const cls = this._classifyBtAccessory(dev);
                if (!cls)
                    return;
                // Do not override an active M-Pencil magnetic wireless charging pill
                if (cls.kind === 'stylus' && this._penPill && this._penPill.visible &&
                    this._pillActiveOwner === 'pen')
                    return;

                dev.lastPopMs = this._nowMs();
                this._btActivePath = path;
                this._showFloatingPill({
                    owner: 'bt',
                    iconName: cls.iconName,
                    accentColor: cls.accentColor,
                    badgeBg: cls.badgeBg,
                    title: dev.name || '蓝牙设备',
                    subtitle: cls.subtitle,
                    pct: dev.pct,
                    isFull: false,
                    showBolt: false,
                });

                // If battery wasn't populated yet, check again at +1.1s and +2.2s (slow GATT/HFP devices)
                if (dev.pct === null) {
                    for (const extraMs of [1100, 2200]) {
                        const retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, extraMs, () => {
                            removeTimerId(retryId);
                            if (this._destroyed || this._btActivePath !== path ||
                                !this._penPill || !this._penPill.visible || this._pillActiveOwner !== 'bt')
                                return GLib.SOURCE_REMOVE;
                            this._fetchBtDeviceMetadataAndBattery(path, refreshed => {
                                if (!this._destroyed && refreshed && refreshed.pct !== null)
                                    this._maybeLiveUpdateBtPillBattery(path, refreshed);
                            });
                            return GLib.SOURCE_REMOVE;
                        });
                        timers.push(retryId);
                    }
                }
            });
            return GLib.SOURCE_REMOVE;
        });
        timers.push(showId);
    }

    _maybeLiveUpdateBtPillBattery(path, entry) {
        if (this._destroyed || !entry || entry.pct === null)
            return;
        if (this._btActivePath !== path || !this._penPill || !this._penPill.visible ||
            this._pillActiveOwner !== 'bt')
            return;
        const cls = this._classifyBtAccessory(entry);
        if (!cls)
            return;
        this._applyFloatingPillVisual({
            owner: 'bt',
            iconName: cls.iconName,
            accentColor: cls.accentColor,
            badgeBg: cls.badgeBg,
            title: entry.name || '蓝牙设备',
            subtitle: cls.subtitle,
            pct: entry.pct,
            isFull: false,
            showBolt: false,
        });
        this._recenterFloatingPill();
    }

    // -------------------------------------------------------------------------
    // 7. Custom M-Pencil Hover / Draw / Eraser Cursor (v4: Pre-Wayland Event Tap)
    //    DBR-W10 v4: Uses proven integer-px St.Bin + center dot (immune to Cairo
    //    surface loss across 360-deg rotation) AND listens on actor 'event'
    //    dispatched by libdbr-stylus-cursor.so v4 BEFORE MetaWaylandCompositor
    //    consumes zwp_tablet_v2 events (so it works 100% over DING desktop,
    //    GIMP, Chrome, Terminal, Top Bar, Dock, and fullscreen apps).
    // -------------------------------------------------------------------------
    _setStylusVisualMode(mode) {
        if (!this._stylusCursor || !this._stylusDot)
            return;
        if (this._stylusMode === mode && this._stylusStyleApplied)
            return;
        this._stylusMode = mode;
        this._stylusStyleApplied = true;

        if (mode === 'draw') {
            this._stylusHalf = 6;
            this._stylusCursor.set_style([
                'width: 12px;',
                'height: 12px;',
                'border-radius: 6px;',
                'border: 2px solid rgba(56, 189, 248, 0.98);',
                'background-color: rgba(56, 189, 248, 0.24);',
                'box-shadow: 0 0 3px rgba(0, 0, 0, 0.65);',
            ].join(' '));
            this._stylusDot.set_style([
                'width: 4px;',
                'height: 4px;',
                'border-radius: 2px;',
                'background-color: #ffffff;',
            ].join(' '));
        } else if (mode === 'eraser') {
            this._stylusHalf = 12;
            this._stylusCursor.set_style([
                'width: 24px;',
                'height: 24px;',
                'border-radius: 12px;',
                'border: 2px solid rgba(251, 113, 133, 0.96);',
                'background-color: rgba(251, 113, 133, 0.22);',
                'box-shadow: 0 0 4px rgba(0, 0, 0, 0.55);',
            ].join(' '));
            this._stylusDot.set_style([
                'width: 4px;',
                'height: 4px;',
                'border-radius: 2px;',
                'background-color: rgba(255, 255, 255, 0.92);',
            ].join(' '));
        } else {
            this._stylusHalf = 9;
            this._stylusCursor.set_style([
                'width: 18px;',
                'height: 18px;',
                'border-radius: 9px;',
                'border: 2px solid rgba(255, 255, 255, 0.96);',
                'background-color: rgba(56, 189, 248, 0.16);',
                'box-shadow: 0 0 4px rgba(0, 0, 0, 0.72);',
            ].join(' '));
            this._stylusDot.set_style([
                'width: 4px;',
                'height: 4px;',
                'border-radius: 2px;',
                'background-color: #ffffff;',
                'box-shadow: 0 0 2px rgba(0, 0, 0, 0.85);',
            ].join(' '));
        }
    }

    _handleStylusEvent(event) {
        if (this._destroyed || !event)
            return Clutter.EVENT_PROPAGATE;

        const et = event.type();
        const tool = typeof event.get_device_tool === 'function' ? event.get_device_tool() : null;
        const srcDev = typeof event.get_source_device === 'function' ? event.get_source_device() : null;
        const devType = srcDev ? srcDev.get_device_type() : -1;

        const isTabletEv = Boolean(tool) ||
            devType === Clutter.InputDeviceType.TABLET_DEVICE ||
            devType === Clutter.InputDeviceType.PEN_DEVICE ||
            devType === Clutter.InputDeviceType.ERASER_DEVICE;

        if (!isTabletEv) {
            if (this._stylusVisible &&
                ((devType === Clutter.InputDeviceType.POINTER_DEVICE && et === Clutter.EventType.MOTION) ||
                 et === Clutter.EventType.TOUCH_BEGIN) &&
                (this._nowMs() - this._stylusLastEvMs) > 250) {
                this._hideStylusCursor();
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (et === Clutter.EventType.PROXIMITY_OUT) {
            this._hideStylusCursor();
            return Clutter.EVENT_PROPAGATE;
        }

        if (et === Clutter.EventType.PROXIMITY_IN ||
            et === Clutter.EventType.MOTION ||
            et === Clutter.EventType.BUTTON_PRESS ||
            et === Clutter.EventType.BUTTON_RELEASE) {
            if (et === Clutter.EventType.BUTTON_PRESS)
                this._stylusDown = true;
            else if (et === Clutter.EventType.BUTTON_RELEASE || et === Clutter.EventType.PROXIMITY_IN)
                this._stylusDown = false;

            const [x, y] = event.get_coords();
            if (et === Clutter.EventType.PROXIMITY_IN && x === 0 && y === 0)
                return Clutter.EVENT_PROPAGATE;

            // HarmonyOS / Apple Pencil Hover style: show reticle while hovering,
            // hide immediately while nib is pressed down drawing (clean in GIMP/notes/etc.)
            if (this._stylusDown) {
                if (this._stylusVisible) {
                    this._stylusVisible = false;
                    if (this._stylusCursor)
                        this._stylusCursor.visible = false;
                }
                this._stylusLastEvMs = this._nowMs();
                return Clutter.EVENT_PROPAGATE;
            }

            const isEraser = (tool && tool.get_tool_type() === Clutter.InputDeviceToolType.ERASER) ||
                devType === Clutter.InputDeviceType.ERASER_DEVICE;
            const mode = isEraser ? 'eraser' : 'hover';
            this._updateStylusCursor(x, y, mode);
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _setupCustomStylusCursor() {
        this._stylusStyleApplied = false;
        this._stylusLoggedOnce = false;
        this._stylusHalf = 9;
        this._stylusDot = new St.Widget({
            reactive: false,
            can_focus: false,
        });
        this._stylusCursor = new St.Bin({
            name: 'dbr-stylus-cursor',
            reactive: false,
            can_focus: false,
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._stylusDot,
        });
        this._setStylusVisualMode('hover');
        Main.layoutManager.uiGroup.add_child(this._stylusCursor);

        // Primary path: pre-Wayland event tap forwarded by libdbr-stylus-cursor.so v4
        // (fires over DING desktop, GIMP, Chrome, Terminal, and all Wayland windows!)
        this._stylusCaptureId = this._stylusCursor.connect('event', (_actor, event) => {
            return this._handleStylusEvent(event);
        });
    }

    _onStylusMonitorsChanged() {
        this._hideStylusCursor();
        if (!this._stylusCursor)
            return;
        this._stylusCursor.set_position(0, 0);
        if (this._stylusCursor.get_parent() !== Main.layoutManager.uiGroup) {
            this._stylusCursor.get_parent()?.remove_child(this._stylusCursor);
            Main.layoutManager.uiGroup.add_child(this._stylusCursor);
        }
        Main.layoutManager.uiGroup.set_child_above_sibling(this._stylusCursor, null);
    }

    _updateStylusCursor(x, y, mode) {
        if (!this._stylusCursor || !Number.isFinite(x) || !Number.isFinite(y))
            return;
        this._setStylusVisualMode(mode);
        if (!this._stylusVisible) {
            this._stylusVisible = true;
            if (this._stylusCursor.get_parent() !== Main.layoutManager.uiGroup) {
                this._stylusCursor.get_parent()?.remove_child(this._stylusCursor);
                Main.layoutManager.uiGroup.add_child(this._stylusCursor);
            }
            this._stylusCursor.visible = true;
            Main.layoutManager.uiGroup.set_child_above_sibling(this._stylusCursor, null);
            if (!this._stylusLoggedOnce) {
                this._stylusLoggedOnce = true;
                console.log('DBR-W10: stylus cursor active via pre-Wayland event tap');
            }
        }
        const [, , natW, natH] = this._stylusCursor.get_preferred_size();
        const halfW = (natW > 0 ? natW : this._stylusHalf * 2) / 2;
        const halfH = (natH > 0 ? natH : this._stylusHalf * 2) / 2;
        this._stylusCursor.set_position(
            Math.round(x - halfW),
            Math.round(y - halfH)
        );
        this._stylusLastEvMs = this._nowMs();
    }

    _hideStylusCursor() {
        this._stylusDown = false;
        this._stylusVisible = false;
        if (this._stylusCursor)
            this._stylusCursor.visible = false;
    }

    disable() {
        this._destroyed = true;
        this._clearPreserveGuard();

        if (this._btPropsSubId) {
            Gio.DBus.system.signal_unsubscribe(this._btPropsSubId);
            this._btPropsSubId = 0;
        }
        if (this._btIfaceAddSubId) {
            Gio.DBus.system.signal_unsubscribe(this._btIfaceAddSubId);
            this._btIfaceAddSubId = 0;
        }
        for (const path of Array.from(this._btPopTimers.keys()))
            this._cancelBtPopTimers(path);
        this._btDevices.clear();
        this._btActivePath = null;

        if (this._upowerSubId) {
            Gio.DBus.system.signal_unsubscribe(this._upowerSubId);
            this._upowerSubId = 0;
        }
        if (this._tabletPdRefreshId) {
            GLib.source_remove(this._tabletPdRefreshId);
            this._tabletPdRefreshId = 0;
        }
        if (this._penBatterySubId) {
            Gio.DBus.system.signal_unsubscribe(this._penBatterySubId);
            this._penBatterySubId = 0;
        }
        if (this._penPollTimerId) {
            GLib.source_remove(this._penPollTimerId);
            this._penPollTimerId = 0;
        }
        if (this._penPillHideId) {
            GLib.source_remove(this._penPillHideId);
            this._penPillHideId = 0;
        }
        if (this._penFileMonitor) {
            if (this._penFileChangedId) {
                this._penFileMonitor.disconnect(this._penFileChangedId);
                this._penFileChangedId = 0;
            }
            this._penFileMonitor.cancel();
            this._penFileMonitor = null;
        }
        if (this._penPill) {
            this._penPill.remove_all_transitions();
            this._penPill.destroy();
            this._penPill = null;
            this._penPillIconBadge = null;
            this._penPillIcon = null;
            this._penPillTitle = null;
            this._penPillSub = null;
            this._penPillPct = null;
            this._penPillBarFill = null;
            this._penPillBarWrap = null;
        }

        if (this._stylusCaptureId && this._stylusCursor) {
            this._stylusCursor.disconnect(this._stylusCaptureId);
            this._stylusCaptureId = 0;
        }
        if (this._stylusCursor) {
            if (this._stylusRepaintId) {
                this._stylusCursor.disconnect(this._stylusRepaintId);
                this._stylusRepaintId = 0;
            }
            this._stylusCursor.destroy();
            this._stylusCursor = null;
            this._stylusRing = null;
            this._stylusDot = null;
        }

        if (this._statePollTimerId) {
            GLib.source_remove(this._statePollTimerId);
            this._statePollTimerId = 0;
        }
        if (this._mountRetryId) {
            GLib.source_remove(this._mountRetryId);
            this._mountRetryId = 0;
        }
        if (this._lockOskTimerId) {
            GLib.source_remove(this._lockOskTimerId);
            this._lockOskTimerId = 0;
        }

        if (this._sessionModeId) {
            Main.sessionMode.disconnect(this._sessionModeId);
            this._sessionModeId = 0;
        }
        if (this._panelOrientId && this._monitorManager) {
            this._monitorManager.disconnect(this._panelOrientId);
            this._panelOrientId = 0;
        }
        if (this._monitorsChangedId && this._monitorManager) {
            this._monitorManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._touchLockId && this._touchSettings) {
            this._touchSettings.disconnect(this._touchLockId);
            this._touchLockId = 0;
        }
        if (this._powerChangedId && this._powerSettings) {
            this._powerSettings.disconnect(this._powerChangedId);
            this._powerChangedId = 0;
        }

        if (this._brightnessItem) {
            if (this._iconClickId) {
                this._brightnessItem.disconnect(this._iconClickId);
                this._iconClickId = 0;
            }
            this._brightnessItem.iconReactive = false;
            this._brightnessItem.gicon = this._manualGIcon;
            this._brightnessItem.iconLabel = '';
            this._brightnessItem = null;
        }

        this._uninstallSmoothAutoBrightness();

        if (this._accelClaimed && this._sensorProxy && this._sensorProxy.g_name_owner) {
            this._accelClaimed = false;
            try {
                this._sensorProxy.call_sync(
                    'ReleaseAccelerometer',
                    null,
                    Gio.DBusCallFlags.NONE,
                    1000,
                    null
                );
            } catch (_e) {
            }
        }
        if (this._sensorProxy) {
            if (this._sensorPropsId)
                this._sensorProxy.disconnect(this._sensorPropsId);
            if (this._sensorOwnerId)
                this._sensorProxy.disconnect(this._sensorOwnerId);
            this._sensorPropsId = 0;
            this._sensorOwnerId = 0;
            this._sensorProxy = null;
        }

        if (this._rotateIndicator) {
            this._rotateIndicator.quickSettingsItems.forEach(item => item.destroy());
            this._rotateIndicator.destroy();
            this._rotateIndicator = null;
            this._rotateToggle = null;
        }

        this._unpatchKeyboardNullGuard();

        this._monitorManager = null;
        this._powerSettings = null;
        this._touchSettings = null;
        this._a11ySettings = null;
    }
}
