import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const BAT_FG_DIR = '/sys/class/power_supply/dby-fg';
const BAT_CHG_ONLINE = '/sys/class/power_supply/dby-chg/online';
const BYPASS_ENABLE_PATH = '/sys/module/dby_chg/parameters/bypass_enable';
const BYPASS_LIMIT_PATH = '/sys/module/dby_chg/parameters/charge_limit_pct';
const BYPASS_STATUS_PATH = '/sys/module/dby_chg/parameters/bypass_status';
const BYPASS_LIMIT_PRESETS = [0, 80, 85, 90];
const BYPASS_CONF_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'dbr-w10']);
const BYPASS_CONF_PATH = GLib.build_filenamev([BYPASS_CONF_DIR, 'bypass-chg.json']);
const VCAM_RUNTIME_DIR = GLib.get_user_runtime_dir();
const VCAM_SOURCE_PATH = GLib.build_filenamev([VCAM_RUNTIME_DIR, 'dbr-vcam-video20-source']);
const VCAM_STATUS_PATH = GLib.build_filenamev([VCAM_RUNTIME_DIR, 'dbr-vcam-status.json']);
const VCAM_ZOOM_PATH = GLib.build_filenamev([VCAM_RUNTIME_DIR, 'dbr-cam-zoom']);
const VCAM_AF_CTRL_PATH = GLib.build_filenamev([VCAM_RUNTIME_DIR, 'dbr-cam-af-ctrl']);
const VCAM_ISP_STATUS_PATH = GLib.build_filenamev([VCAM_RUNTIME_DIR, 'dbr-cam-isp-status.json']);
const CAM_ZOOM_PRESETS = [
    {label: '1x', value: 1.0},
    {label: '1.5x', value: 1.5},
    {label: '2x', value: 2.0},
    {label: '3x', value: 3.0},
];
const CAM_FOCUS_PRESETS = [
    {label: '远景', value: 120},
    {label: '常规', value: 260},
    {label: '近景', value: 460},
    {label: '微距', value: 720},
];
const TCPM_DIR = '/sys/class/power_supply/tcpm-source-psy-c440000.spmi:pmic@2:typec@1500';
const GPU_DIR = '/sys/class/devfreq/3d00000.gpu';
const BL_DIR = '/sys/class/backlight/rt4539-backlight';

const CLOSED_POLL_MS = 2000;
const OPEN_POLL_MS = 1000;
const SPARK_LEN = 24;

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return null;
        return new TextDecoder('utf-8').decode(bytes).trim();
    } catch (_e) {
        return null;
    }
}

function readInt(path, fallback = 0) {
    const t = readText(path);
    if (t === null || t === '')
        return fallback;
    const n = Number.parseInt(t, 10);
    return Number.isFinite(n) ? n : fallback;
}

function writeSysfs(path, text) {
    try {
        const f = Gio.File.new_for_path(path);
        const stream = f.open_readwrite(null);
        const out = stream.get_output_stream();
        out.write_all(new TextEncoder().encode(`${text}\n`), null);
        out.flush(null);
        stream.close(null);
        return true;
    } catch (e) {
        console.warn(`DBR-SysMon: writeSysfs(${path}, ${text}) failed: ${e.message}`);
        return false;
    }
}

function readBypassStatus() {
    const raw = readText(BYPASS_STATUS_PATH);
    if (!raw)
        return null;
    const kv = {};
    for (const tok of raw.split(/\s+/)) {
        const idx = tok.indexOf('=');
        if (idx > 0)
            kv[tok.slice(0, idx)] = tok.slice(idx + 1);
    }
    return {
        ready: kv.ready === '1',
        active: kv.active === '1',
        mode: kv.mode || 'unknown',
        online: Number.parseInt(kv.online || '0', 10) === 1,
        enableReg: kv.enable_reg || '',
        wantEnable: kv.want_enable === '1',
        bypassEn: Number.parseInt(kv.bypass_en || '0', 10) === 1,
        limitPct: Number.parseInt(kv.limit_pct || '0', 10) || 0,
        limitAct: kv.limit_act === '1',
        lowBatt: kv.low_batt === '1',
        full: kv.full === '1',
        cooldownS: Number.parseInt(kv.cooldown_s || '0', 10) || 0,
        budgetRem: Number.parseInt(kv.budget_rem || '12', 10) || 0,
        stopped: kv.stopped || '0x0',
    };
}

function formatRate(bps) {
    if (!Number.isFinite(bps) || bps < 0)
        return '0 B/s';
    if (bps < 1024)
        return `${Math.round(bps)} B/s`;
    if (bps < 1024 * 1024) {
        const kb = bps / 1024;
        return kb >= 100 ? `${Math.round(kb)} KB/s` : `${kb.toFixed(kb >= 10 ? 0 : 1)} KB/s`;
    }
    const mb = bps / (1024 * 1024);
    return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB/s`;
}

function formatBarRate(bps) {
    if (!Number.isFinite(bps) || bps < 51)
        return '0 KB/s';
    if (bps < 1024 * 1024) {
        const kb = bps / 1024;
        return kb >= 10 ? `${Math.round(kb)} KB/s` : `${kb.toFixed(1)} KB/s`;
    }
    const mb = bps / (1024 * 1024);
    return `${mb.toFixed(1)} MB/s`;
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb < 1024)
        return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
}

function formatCompactBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '0M';
    const mb = bytes / (1024 * 1024);
    if (mb < 1024)
        return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)}M`;
    return `${(mb / 1024).toFixed(1)}G`;
}

function formatKiB(kib) {
    if (!Number.isFinite(kib) || kib <= 0)
        return '0 MB';
    const mib = kib / 1024;
    if (mib < 1024)
        return `${Math.round(mib)} MB`;
    return `${(mib / 1024).toFixed(1)} GB`;
}

function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0)
        return '';
    const mins = Math.floor(sec / 60);
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    const days = Math.floor(hrs / 24);
    const remH = hrs % 24;
    if (days > 0)
        return `${days} 天 ${remH} 小时`;
    if (hrs > 0)
        return `${hrs} 小时 ${remM} 分钟`;
    return `${Math.max(1, remM)} 分钟`;
}

function formatCount(n) {
    if (!Number.isFinite(n) || n < 0)
        return '0';
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function createRoundedRectPath(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

function makeKvRow(keyText, initVal = '--') {
    const row = new St.BoxLayout({vertical: false, x_expand: true});
    const k = new St.Label({
        text: keyText,
        style_class: 'dbr-sysmon-kv-key',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const spacer = new St.Widget({x_expand: true});
    const v = new St.Label({
        text: initVal,
        style_class: 'dbr-sysmon-kv-val',
        y_align: Clutter.ActorAlign.CENTER,
    });
    row.add_child(k);
    row.add_child(spacer);
    row.add_child(v);
    return {row, keyLabel: k, valLabel: v};
}

const SysMonIndicator = GObject.registerClass(
class SysMonIndicator extends PanelMenu.Button {
    _init(extDir) {
        super._init(0.5, 'DBR-W10 Hardware Status Monitor', false);
        this._extDir = extDir;
        this._destroyed = false;
        this._isDark = true;
        this._detailsExpanded = true;
        this._menuOpen = false;

        this._pollTimerId = 0;
        this._tickCount = 0;

        // Sampling delta state
        this._prevCpu = null;
        this._prevNet = null;
        this._prevNetUs = 0;
        this._activeIface = 'wlp1s0';
        this._activeIp = '--';
        this._upowerEtaSec = 0;
        this._upowerState = 0;
        this._thermalMap = this._discoverThermalZones();
        this._kernelVer = (readText('/proc/sys/kernel/osrelease') || '6.12.0').split('-')[0];
        this._osPretty = this._readOsPretty();

        // Sparkline & bar states
        this._cpuHistory = new Array(SPARK_LEN).fill(0);
        this._netHistory = new Array(SPARK_LEN).fill(0);
        this._memFrac = 0.0;
        this._memTone = 'green';
        this._batFrac = 0.0;
        this._batTone = 'green';

        // 2-step safe reboot button state & refresh animation timer
        this._armedTarget = null;
        this._armTimerId = 0;
        this._refreshAnimTimerId = 0;
        this._bypassRefreshTimerId = 0;
        this._lastBypass = null;
        this._camFocusVal = 260;
        this._camFocusBtns = [];
        this._camIsRear = false;

        this.add_style_class_name('dbr-sysmon-panel-btn');

        this._interfaceSettings = new Gio.Settings({schema_id: INTERFACE_SCHEMA});
        this._themeChangedId = this._interfaceSettings.connect(
            'changed::color-scheme',
            () => this._syncTheme()
        );

        this._buildTopBar();
        this._buildPopover();
        this._syncTheme();

        this._openStateId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            this._menuOpen = isOpen;
            if (!isOpen)
                this._disarmReboot();
            if (isOpen) {
                this._queryInterfaceIpAsync(this._activeIface);
                this._queryUPowerEtaAsync();
                this._sampleAndRender(true);
            }
            this._restartTimer();
        });

        // Initial baseline sample + restore saved charge limit + start lightweight background timer
        this._restoreSavedChargeLimit();
        this._sampleAndRender(false);
        this._restartTimer();
    }

    _restoreSavedChargeLimit() {
        try {
            if (!GLib.file_test(BYPASS_LIMIT_PATH, GLib.FileTest.EXISTS))
                return;
            const raw = readText(BYPASS_CONF_PATH);
            if (!raw)
                return;
            const cfg = JSON.parse(raw);
            const lim = Number.parseInt(String(cfg.charge_limit_pct ?? 0), 10);
            if (lim === 0 || (lim >= 50 && lim <= 95)) {
                const cur = readInt(BYPASS_LIMIT_PATH, 0);
                if (cur !== lim)
                    writeSysfs(BYPASS_LIMIT_PATH, String(lim));
            }
        } catch (e) {
            console.warn(`DBR-SysMon: restoreSavedChargeLimit failed: ${e.message}`);
        }
    }

    _saveChargeLimit(lim) {
        try {
            GLib.mkdir_with_parents(BYPASS_CONF_DIR, 0o755);
            const json = JSON.stringify({charge_limit_pct: lim}, null, 2);
            GLib.file_set_contents(BYPASS_CONF_PATH, `${json}\n`);
        } catch (e) {
            console.warn(`DBR-SysMon: saveChargeLimit failed: ${e.message}`);
        }
    }

    _scheduleBypassRefresh() {
        if (this._bypassRefreshTimerId) {
            GLib.source_remove(this._bypassRefreshTimerId);
            this._bypassRefreshTimerId = 0;
        }
        this._bypassRefreshTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._bypassRefreshTimerId = 0;
            if (!this._destroyed)
                this._sampleAndRender(this._menuOpen);
            return GLib.SOURCE_REMOVE;
        });
    }

    _onToggleBypassClicked() {
        const bp = readBypassStatus();
        if (!bp)
            return;
        const nextVal = bp.bypassEn ? 0 : 1;
        if (writeSysfs(BYPASS_ENABLE_PATH, String(nextVal))) {
            this._sampleAndRender(true);
            this._scheduleBypassRefresh();
        }
    }

    _onCycleLimitClicked() {
        const bp = readBypassStatus();
        if (!bp)
            return;
        const idx = BYPASS_LIMIT_PRESETS.indexOf(bp.limitPct);
        const nextLim = BYPASS_LIMIT_PRESETS[(idx + 1) % BYPASS_LIMIT_PRESETS.length];
        if (writeSysfs(BYPASS_LIMIT_PATH, String(nextLim))) {
            this._saveChargeLimit(nextLim);
            this._sampleAndRender(true);
            this._scheduleBypassRefresh();
        }
    }

    _readCameraState() {
        let source = (readText(VCAM_SOURCE_PATH) || 'front').toLowerCase();
        if (source !== 'front' && source !== 'rear')
            source = 'front';
        let streaming = false;
        let activeLens = null;
        let fps = 0;
        try {
            const raw = readText(VCAM_STATUS_PATH);
            if (raw) {
                const st = JSON.parse(raw);
                streaming = Boolean(st.streaming);
                activeLens = st.active_lens || null;
                fps = Number(st.fps || 0);
            }
        } catch (_e) {
        }
        let zoom = 1.0;
        try {
            const zr = Number.parseFloat(readText(VCAM_ZOOM_PATH) || '1.0');
            if (Number.isFinite(zr))
                zoom = Math.max(1.0, Math.min(4.0, zr));
        } catch (_e) {
        }
        let afMode = 'caf';
        try {
            const ar = readText(VCAM_AF_CTRL_PATH);
            if (ar) {
                const a = JSON.parse(ar);
                if (a && a.mode)
                    afMode = String(a.mode);
            }
        } catch (_e) {
        }
        let ispLive = false;
        let ispHasLens = false;
        try {
            const ir = readText(VCAM_ISP_STATUS_PATH);
            if (ir) {
                const ist = JSON.parse(ir);
                const nowSec = Date.now() / 1000.0;
                if (ist && ist.streaming && (nowSec - Number(ist.updated_at || 0)) < 2.5) {
                    ispLive = true;
                    ispHasLens = Boolean(ist.has_lens);
                }
            }
        } catch (_e) {
        }
        return {source, streaming, activeLens, fps, zoom, afMode, ispLive, ispHasLens};
    }

    _writeAfCtrl(patch) {
        let cur = {mode: 'caf', manual_pos: 260, trigger_seq: 0};
        try {
            const raw = readText(VCAM_AF_CTRL_PATH);
            if (raw)
                cur = Object.assign(cur, JSON.parse(raw));
        } catch (_e) {
        }
        if (patch.mode !== undefined)
            cur.mode = patch.mode;
        if (patch.manual_pos !== undefined)
            cur.manual_pos = patch.manual_pos;
        if (patch.trigger)
            cur.trigger_seq = Number(cur.trigger_seq || 0) + 1;
        GLib.mkdir_with_parents(VCAM_RUNTIME_DIR, 0o700);
        GLib.file_set_contents(VCAM_AF_CTRL_PATH, JSON.stringify(cur));
    }

    _setCameraZoom(z) {
        try {
            const val = Math.max(1.0, Math.min(4.0, Number(z)));
            GLib.mkdir_with_parents(VCAM_RUNTIME_DIR, 0o700);
            GLib.file_set_contents(VCAM_ZOOM_PATH, `${val.toFixed(2)}\n`);
            this._spawnDetached(['systemctl', '--user', 'kill', '-s', 'USR1', 'dbr-vcam-relay.service']);
            const tag = Math.abs(val - Math.round(val)) < 0.04 ? `${Math.round(val)}x` : `${val.toFixed(1)}x`;
            this._sendCameraNotify('画面变焦', `当前数字变焦：${tag}`);
            this._refreshCameraUi();
        } catch (e) {
            this._sendCameraNotify('设置变焦失败', e.message);
        }
    }

    _triggerAutoFocus(enableCaf) {
        try {
            if (enableCaf) {
                this._writeAfCtrl({mode: 'caf', trigger: true});
                this._sendCameraNotify('后置自动对焦', '已开启连续自动对焦 (CAF)');
            } else {
                this._writeAfCtrl({trigger: true});
                this._sendCameraNotify('后置对焦', '已触发一键自动对焦');
            }
            this._refreshCameraUi();
        } catch (e) {
            this._sendCameraNotify('自动对焦失败', e.message);
        }
    }

    _spawnDetached(argv) {
        try {
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.warn(`DBR-SysMon: spawn(${argv.join(' ')}) failed: ${e.message}`);
        }
    }

    _sendCameraNotify(title, body) {
        this._spawnDetached([
            'notify-send', '-a', '相机助手',
            '-i', 'camera-switch-symbolic', '-t', '2000',
            title, body,
        ]);
    }

    _switchCameraLens(lens) {
        try {
            GLib.mkdir_with_parents(VCAM_RUNTIME_DIR, 0o700);
            GLib.file_set_contents(VCAM_SOURCE_PATH, `${lens}\n`);
            this._spawnDetached(['systemctl', '--user', 'kill', '-s', 'USR1', 'dbr-vcam-relay.service']);
            const cn = lens === 'rear' ? '后置摄像头' : '前置摄像头（默认）';
            this._sendCameraNotify('已切换通话镜头', `当前已切换为：${cn}`);
            this._refreshCameraUi();
        } catch (e) {
            this._sendCameraNotify('切换镜头失败', e.message);
        }
    }

    _findFp5510Subdev() {
        try {
            const dir = Gio.File.new_for_path('/sys/class/video4linux');
            const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null) {
                const name = info.get_name();
                if (!name.startsWith('v4l-subdev'))
                    continue;
                const drv = readText(`/sys/class/video4linux/${name}/name`) || '';
                if (drv.startsWith('fp5510'))
                    return `/dev/${name}`;
            }
        } catch (_e) {
        }
        return null;
    }

    _applyRearFocusPreset(label, value) {
        try {
            this._writeAfCtrl({mode: 'manual', manual_pos: value, trigger: false});
        } catch (_e) {
        }
        const subdev = this._findFp5510Subdev();
        if (!subdev) {
            this._sendCameraNotify('后置对焦提示', '未检测到后置对焦马达');
            return;
        }
        try {
            const proc = Gio.Subprocess.new(
                ['v4l2-ctl', '-d', subdev, '--set-ctrl', `focus_absolute=${value}`],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    p.communicate_utf8_finish(res);
                    if (p.get_successful()) {
                        this._camFocusVal = value;
                        if (!this._destroyed)
                            this._refreshCameraUi();
                        this._sendCameraNotify(`后置手动对焦 · ${label}`, `后置已对焦至 ${value}`);
                    } else {
                        this._sendCameraNotify('后置对焦提示', '已切换手动焦距，开启后置预览后生效');
                    }
                } catch (_e) {
                    this._sendCameraNotify('后置对焦提示', '请先开启后置摄像头预览后再调焦');
                }
            });
        } catch (e) {
            this._sendCameraNotify('后置对焦提示', e.message);
        }
    }

    _refreshCameraUi() {
        if (!this._camBadge || !this._camFrontBtn || !this._camRearBtn)
            return;
        const st = this._readCameraState();
        const isRear = st.source === 'rear';
        this._camIsRear = isRear;
        const liveLens = st.activeLens || st.source;
        const zoomTag = st.zoom > 1.04
            ? ` · ${Math.abs(st.zoom - Math.round(st.zoom)) < 0.04 ? Math.round(st.zoom) : st.zoom.toFixed(1)}x`
            : '';

        this._camBadge.remove_style_class_name('dbr-sysmon-pill-blue');
        this._camBadge.remove_style_class_name('dbr-sysmon-pill-green');
        this._camBadge.remove_style_class_name('dbr-sysmon-pill-teal');
        if (st.streaming) {
            const fpsTag = st.fps >= 1 ? ` ${Math.round(st.fps)}` : '';
            this._camBadge.text = `● ${liveLens === 'rear' ? '后置' : '前置'}${fpsTag}${zoomTag}`;
            this._camBadge.add_style_class_name('dbr-sysmon-pill-green');
        } else if (st.ispLive) {
            this._camBadge.text = `● ${st.ispHasLens ? '后置' : '前置'}${zoomTag}`;
            this._camBadge.add_style_class_name('dbr-sysmon-pill-green');
        } else if (isRear) {
            this._camBadge.text = `后置${zoomTag}`;
            this._camBadge.add_style_class_name('dbr-sysmon-pill-teal');
        } else {
            this._camBadge.text = `前置${zoomTag}`;
            this._camBadge.add_style_class_name('dbr-sysmon-pill-blue');
        }

        this._camFrontBtn.remove_style_class_name('dbr-sysmon-mini-btn-blue');
        this._camRearBtn.remove_style_class_name('dbr-sysmon-mini-btn-active');
        if (isRear)
            this._camRearBtn.add_style_class_name('dbr-sysmon-mini-btn-active');
        else
            this._camFrontBtn.add_style_class_name('dbr-sysmon-mini-btn-blue');

        if (this._camZoomSection)
            this._camZoomSection.visible = this._detailsExpanded;
        for (const item of (this._camZoomBtns || [])) {
            item.btn.remove_style_class_name('dbr-sysmon-focus-btn-active');
            if (Math.abs(st.zoom - item.value) <= 0.08)
                item.btn.add_style_class_name('dbr-sysmon-focus-btn-active');
        }

        const showRearFocus = (isRear || (st.ispLive && st.ispHasLens)) && this._detailsExpanded;
        if (this._camFocusSection)
            this._camFocusSection.visible = showRearFocus;

        if (this._camAfAutoBtn) {
            this._camAfAutoBtn.remove_style_class_name('dbr-sysmon-focus-btn-active');
            if (st.afMode === 'caf')
                this._camAfAutoBtn.add_style_class_name('dbr-sysmon-focus-btn-active');
        }
        for (const item of this._camFocusBtns) {
            item.btn.remove_style_class_name('dbr-sysmon-focus-btn-active');
            item.btn.remove_style_class_name('dbr-sysmon-focus-btn-muted');
            if (st.afMode === 'manual' && item.value === this._camFocusVal)
                item.btn.add_style_class_name('dbr-sysmon-focus-btn-active');
        }
    }

    _loadGIcon(filename, fallbackName) {
        const f = this._extDir.get_child('icons').get_child(filename);
        if (f.query_exists(null))
            return Gio.FileIcon.new(f);
        return Gio.ThemedIcon.new(fallbackName);
    }

    _readOsPretty() {
        const raw = readText('/etc/os-release') || '';
        const m = raw.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
        if (!m)
            return 'Ubuntu 26.04';
        return m[1].replace(/\s+LTS$/i, '').trim();
    }

    _discoverThermalZones() {
        const zones = {cpu: [], gpu: [], pmic: []};
        try {
            const dir = Gio.File.new_for_path('/sys/class/thermal');
            const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null) {
                const name = info.get_name();
                if (!name.startsWith('thermal_zone'))
                    continue;
                const base = `/sys/class/thermal/${name}`;
                const type = (readText(`${base}/type`) || '').toLowerCase();
                const tempPath = `${base}/temp`;
                if (type.includes('cpu7') || type.includes('cluster0') || type.includes('cluster1'))
                    zones.cpu.push(tempPath);
                else if (type.includes('gpu-top') || type.includes('gpu-bottom'))
                    zones.gpu.push(tempPath);
                else if (type === 'pm8150-thermal' || type === 'pm8150b-thermal')
                    zones.pmic.push(tempPath);
            }
            en.close(null);
        } catch (_e) {
        }
        return zones;
    }

    _readMaxTempC(paths) {
        let best = null;
        for (const p of paths) {
            const v = readInt(p, -999999);
            if (v > -50000 && v < 150000) {
                const c = v > 1000 ? v / 1000.0 : v;
                if (best === null || c > best)
                    best = c;
            }
        }
        return best;
    }

    // -------------------------------------------------------------------------
    // Top Status Bar Pill
    // -------------------------------------------------------------------------
    _buildTopBar() {
        const box = new St.BoxLayout({
            vertical: false,
            style_class: 'dbr-sysmon-bar-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const cpuItem = new St.BoxLayout({style_class: 'dbr-sysmon-bar-item', y_align: Clutter.ActorAlign.CENTER});
        cpuItem.add_child(new St.Icon({
            gicon: this._loadGIcon('sysmon-cpu-symbolic.svg', 'computer-symbolic'),
            style_class: 'dbr-sysmon-bar-icon dbr-sysmon-bar-cpu-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._barCpuLabel = new St.Label({
            text: '0%',
            style_class: 'dbr-sysmon-bar-label dbr-sysmon-bar-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        cpuItem.add_child(this._barCpuLabel);

        const memItem = new St.BoxLayout({style_class: 'dbr-sysmon-bar-item', y_align: Clutter.ActorAlign.CENTER});
        memItem.add_child(new St.Icon({
            gicon: this._loadGIcon('sysmon-ram-symbolic.svg', 'drive-harddisk-symbolic'),
            style_class: 'dbr-sysmon-bar-icon dbr-sysmon-bar-ram-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._barMemLabel = new St.Label({
            text: '0%',
            style_class: 'dbr-sysmon-bar-label dbr-sysmon-bar-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        memItem.add_child(this._barMemLabel);

        const netItem = new St.BoxLayout({style_class: 'dbr-sysmon-bar-item', y_align: Clutter.ActorAlign.CENTER});
        netItem.add_child(new St.Label({
            text: '↓',
            style_class: 'dbr-sysmon-bar-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._barNetLabel = new St.Label({
            text: '0 KB/s',
            style_class: 'dbr-sysmon-bar-label dbr-sysmon-bar-net',
            y_align: Clutter.ActorAlign.CENTER,
        });
        netItem.add_child(this._barNetLabel);

        box.add_child(cpuItem);
        box.add_child(memItem);
        box.add_child(netItem);
        this.add_child(box);
    }

    // -------------------------------------------------------------------------
    // Popover Panel UI
    // -------------------------------------------------------------------------
    _buildPopover() {
        this.menu.box.set_style('padding: 4px;');

        this._root = new St.BoxLayout({
            vertical: true,
            style_class: 'dbr-sysmon-root dbr-sysmon-dark',
        });
        this.menu.box.add_child(this._root);

        this._detailBlocks = [];

        // 1. Header
        const header = new St.BoxLayout({vertical: false, style_class: 'dbr-sysmon-header'});
        const hdrBadge = new St.Bin({
            style_class: 'dbr-sysmon-hdr-badge',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                gicon: this._loadGIcon('sysmon-tablet-symbolic.svg', 'computer-symbolic'),
                style_class: 'dbr-sysmon-hdr-icon',
            }),
        });
        header.add_child(hdrBadge);

        const hdrText = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const titleRow = new St.BoxLayout({vertical: false, style: 'spacing: 7px;'});
        titleRow.add_child(new St.Label({
            text: 'MatePad 11 (2023)',
            style_class: 'dbr-sysmon-hdr-title',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        titleRow.add_child(new St.Label({
            text: 'DBR-W10',
            style_class: 'dbr-sysmon-hdr-tag',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        hdrText.add_child(titleRow);

        const subRow = new St.BoxLayout({vertical: false, style: 'spacing: 4px;'});
        subRow.add_child(new St.Label({
            text: `${this._osPretty} ·`,
            style_class: 'dbr-sysmon-hdr-sub',
        }));
        subRow.add_child(new St.Label({
            text: `SM8250 ${this._kernelVer}`,
            style_class: 'dbr-sysmon-hdr-sub dbr-sysmon-accent-text',
        }));
        hdrText.add_child(subRow);
        header.add_child(hdrText);

        this._refreshIcon = new St.Icon({
            icon_name: 'view-refresh-symbolic',
            icon_size: 14,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._refreshBtn = new St.Button({
            style_class: 'dbr-sysmon-refresh-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._refreshIcon,
        });
        this._refreshBtn.connect('clicked', () => {
            this._animateRefresh();
            this._queryInterfaceIpAsync(this._activeIface);
            this._queryUPowerEtaAsync();
            this._sampleAndRender(true);
        });
        header.add_child(this._refreshBtn);
        this._root.add_child(header);

        // 2. Two-column CPU & RAM Row (strict 50/50 homogeneous width)
        const gridRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'dbr-sysmon-grid-row',
        });
        gridRow.layout_manager.homogeneous = true;
        this._root.add_child(gridRow);

        // --- CPU Card ---
        const cpuCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card'});
        const cpuTop = new St.BoxLayout({vertical: false, x_expand: true});
        const cpuTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 5px;', y_align: Clutter.ActorAlign.CENTER});
        cpuTitleBox.add_child(new St.Icon({
            gicon: this._loadGIcon('sysmon-cpu-symbolic.svg', 'computer-symbolic'),
            icon_size: 13,
            style: 'color: #38bdf8;',
        }));
        cpuTitleBox.add_child(new St.Label({text: '处理器', style_class: 'dbr-sysmon-card-title'}));
        cpuTop.add_child(cpuTitleBox);
        cpuTop.add_child(new St.Widget({x_expand: true}));
        this._cpuPctLabel = new St.Label({text: '--%', style_class: 'dbr-sysmon-big-num'});
        cpuTop.add_child(this._cpuPctLabel);
        cpuCard.add_child(cpuTop);

        this._cpuSpark = new St.DrawingArea({x_expand: true, height: 26});
        this._cpuSparkRepaintId = this._cpuSpark.connect('repaint', area => {
            this._drawSparkline(area, this._cpuHistory, [0.22, 0.74, 0.97], 40);
        });
        cpuCard.add_child(this._cpuSpark);

        const cpuSumRow = new St.BoxLayout({vertical: false, x_expand: true, style: 'spacing: 0px;'});
        this._cpuFreqLabel = new St.Label({text: '-- GHz · ', style_class: 'dbr-sysmon-summary'});
        this._cpuTempLabel = new St.Label({text: '--°C', style_class: 'dbr-sysmon-summary dbr-sysmon-accent-text'});
        cpuSumRow.add_child(this._cpuFreqLabel);
        cpuSumRow.add_child(this._cpuTempLabel);
        cpuCard.add_child(cpuSumRow);

        const cpuDetails = new St.BoxLayout({vertical: true, style_class: 'dbr-sysmon-details'});
        this._kvCpuLoad = makeKvRow('负载');
        this._kvCpuSplit = makeKvRow('占比');
        this._kvCpuPrime = makeKvRow('1×超大');
        this._kvCpuClusters = makeKvRow('3大4小');
        cpuDetails.add_child(this._kvCpuLoad.row);
        cpuDetails.add_child(this._kvCpuSplit.row);
        cpuDetails.add_child(this._kvCpuPrime.row);
        cpuDetails.add_child(this._kvCpuClusters.row);
        cpuCard.add_child(cpuDetails);
        this._detailBlocks.push(cpuDetails);
        gridRow.add_child(cpuCard);

        // --- Memory Card ---
        const memCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card'});
        const memTop = new St.BoxLayout({vertical: false, x_expand: true});
        const memTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 5px;', y_align: Clutter.ActorAlign.CENTER});
        memTitleBox.add_child(new St.Icon({
            gicon: this._loadGIcon('sysmon-ram-symbolic.svg', 'drive-harddisk-symbolic'),
            icon_size: 13,
            style: 'color: #34d399;',
        }));
        memTitleBox.add_child(new St.Label({text: '内存', style_class: 'dbr-sysmon-card-title'}));
        memTop.add_child(memTitleBox);
        memTop.add_child(new St.Widget({x_expand: true}));
        this._memPctLabel = new St.Label({text: '--%', style_class: 'dbr-sysmon-big-num'});
        memTop.add_child(this._memPctLabel);
        memCard.add_child(memTop);

        const memBarWrap = new St.Bin({x_expand: true, height: 26, y_align: Clutter.ActorAlign.CENTER});
        this._memBarArea = new St.DrawingArea({x_expand: true, height: 7});
        this._memBarRepaintId = this._memBarArea.connect('repaint', area => {
            this._drawProgressBar(area, this._memFrac, this._memTone);
        });
        memBarWrap.set_child(this._memBarArea);
        memCard.add_child(memBarWrap);

        const memSumRow = new St.BoxLayout({vertical: false, x_expand: true});
        this._memSummaryLabel = new St.Label({text: '-- / -- GB', style_class: 'dbr-sysmon-summary'});
        memSumRow.add_child(this._memSummaryLabel);
        memSumRow.add_child(new St.Widget({x_expand: true}));
        this._memStatusLabel = new St.Label({text: '● 正常', style_class: 'dbr-sysmon-summary dbr-sysmon-ok-text'});
        memSumRow.add_child(this._memStatusLabel);
        memCard.add_child(memSumRow);

        const memDetails = new St.BoxLayout({vertical: true, style_class: 'dbr-sysmon-details'});
        this._kvMemApp = makeKvRow('应用');
        this._kvMemCache = makeKvRow('缓存');
        this._kvMemShmem = makeKvRow('共享');
        this._kvMemAvail = makeKvRow('可用/换');
        memDetails.add_child(this._kvMemApp.row);
        memDetails.add_child(this._kvMemCache.row);
        memDetails.add_child(this._kvMemShmem.row);
        memDetails.add_child(this._kvMemAvail.row);
        memCard.add_child(memDetails);
        this._detailBlocks.push(memDetails);
        gridRow.add_child(memCard);

        // 3. Full-Width Live Network Card
        const netCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card'});
        const netHdr = new St.BoxLayout({vertical: false, x_expand: true});
        const netTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 6px;', y_align: Clutter.ActorAlign.CENTER});
        netTitleBox.add_child(new St.Icon({
            icon_name: 'network-wireless-signal-excellent-symbolic',
            icon_size: 13,
            style: 'color: #38bdf8;',
        }));
        netTitleBox.add_child(new St.Label({text: '实时网速', style_class: 'dbr-sysmon-card-title'}));
        this._netBadge = new St.Label({text: 'Wi-Fi', style_class: 'dbr-sysmon-pill-blue'});
        netTitleBox.add_child(this._netBadge);
        netHdr.add_child(netTitleBox);
        netHdr.add_child(new St.Widget({x_expand: true}));
        this._netTotalLabel = new St.Label({text: '累计 ↓ 0 MB · ↑ 0 MB', style_class: 'dbr-sysmon-kv-key', y_align: Clutter.ActorAlign.CENTER});
        netHdr.add_child(this._netTotalLabel);
        netCard.add_child(netHdr);

        const netMid = new St.BoxLayout({vertical: false, x_expand: true, style: 'spacing: 12px;'});
        const rxBox = new St.BoxLayout({vertical: false, style: 'spacing: 4px;', y_align: Clutter.ActorAlign.CENTER});
        rxBox.add_child(new St.Label({text: '↓', style: 'color: #38bdf8; font-weight: 700; font-size: 13px;'}));
        this._netRxLabel = new St.Label({text: '0 B/s', style_class: 'dbr-sysmon-med-num'});
        rxBox.add_child(this._netRxLabel);

        const txBox = new St.BoxLayout({vertical: false, style: 'spacing: 4px;', y_align: Clutter.ActorAlign.CENTER});
        txBox.add_child(new St.Label({text: '↑', style: 'color: #34d399; font-weight: 700; font-size: 13px;'}));
        this._netTxLabel = new St.Label({text: '0 B/s', style_class: 'dbr-sysmon-med-num'});
        txBox.add_child(this._netTxLabel);

        netMid.add_child(rxBox);
        netMid.add_child(txBox);
        netMid.add_child(new St.Widget({x_expand: true}));

        this._netSpark = new St.DrawingArea({width: 112, height: 20});
        this._netSparkRepaintId = this._netSpark.connect('repaint', area => {
            this._drawSparkline(area, this._netHistory, [0.22, 0.74, 0.97], 65536);
        });
        netMid.add_child(this._netSpark);
        netCard.add_child(netMid);

        const netDetails = new St.BoxLayout({vertical: true, style_class: 'dbr-sysmon-details'});
        this._kvNetIface = makeKvRow('活动接口');
        this._kvNetPkts = makeKvRow('报文计数');
        netDetails.add_child(this._kvNetIface.row);
        netDetails.add_child(this._kvNetPkts.row);
        netCard.add_child(netDetails);
        this._detailBlocks.push(netDetails);
        this._root.add_child(netCard);

        // 3b. Compact Full-Width Camera Assistant Bar (Layout B)
        const camCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card dbr-sysmon-cam-card'});
        const camTopRow = new St.BoxLayout({vertical: false, x_expand: true, style: 'spacing: 6px;'});
        const camTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 6px;', y_align: Clutter.ActorAlign.CENTER});
        camTitleBox.add_child(new St.Icon({
            icon_name: 'camera-photo-symbolic',
            icon_size: 13,
            style: 'color: #38bdf8;',
        }));
        camTitleBox.add_child(new St.Label({text: '相机助手', style_class: 'dbr-sysmon-card-title'}));
        this._camBadge = new St.Label({text: '前置', style_class: 'dbr-sysmon-pill-blue'});
        camTitleBox.add_child(this._camBadge);
        camTopRow.add_child(camTitleBox);
        camTopRow.add_child(new St.Widget({x_expand: true}));

        const camCtrlBox = new St.BoxLayout({vertical: false, style: 'spacing: 5px;', y_align: Clutter.ActorAlign.CENTER});
        this._camFrontBtn = new St.Button({
            style_class: 'dbr-sysmon-cam-btn dbr-sysmon-mini-btn dbr-sysmon-mini-btn-blue',
            can_focus: true,
            label: '前置',
        });
        this._camFrontBtn.connect('clicked', () => this._switchCameraLens('front'));

        this._camRearBtn = new St.Button({
            style_class: 'dbr-sysmon-cam-btn dbr-sysmon-mini-btn',
            can_focus: true,
            label: '后置',
        });
        this._camRearBtn.connect('clicked', () => this._switchCameraLens('rear'));

        const openPanelBtn = new St.Button({
            style_class: 'dbr-sysmon-cam-btn dbr-sysmon-mini-btn',
            can_focus: true,
            label: '控制',
        });
        openPanelBtn.connect('clicked', () => {
            this.menu.close();
            this._spawnDetached(['/usr/local/bin/dbr-camera-panel']);
        });

        const openCamBtn = new St.Button({
            style_class: 'dbr-sysmon-cam-btn dbr-sysmon-mini-btn',
            can_focus: true,
            label: '相机',
        });
        openCamBtn.connect('clicked', () => {
            this.menu.close();
            this._spawnDetached(['snapshot']);
        });

        camCtrlBox.add_child(this._camFrontBtn);
        camCtrlBox.add_child(this._camRearBtn);
        camCtrlBox.add_child(openPanelBtn);
        camCtrlBox.add_child(openCamBtn);
        camTopRow.add_child(camCtrlBox);
        camCard.add_child(camTopRow);

        // Digital zoom presets row (shows when details expanded, works for Front & Rear + GNOME Camera)
        this._camZoomSection = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'dbr-sysmon-details',
            style: 'spacing: 8px;',
            visible: false,
        });
        this._camZoomSection.add_child(new St.Label({
            text: '画面变焦',
            style_class: 'dbr-sysmon-kv-key',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const camZoomRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style: 'spacing: 5px;',
        });
        camZoomRow.layout_manager.homogeneous = true;
        this._camZoomBtns = [];
        for (const preset of CAM_ZOOM_PRESETS) {
            const btn = new St.Button({
                style_class: 'dbr-sysmon-focus-btn',
                x_expand: true,
                can_focus: true,
                label: preset.label,
            });
            btn.connect('clicked', () => this._setCameraZoom(preset.value));
            camZoomRow.add_child(btn);
            this._camZoomBtns.push({btn, value: preset.value, label: preset.label});
        }
        this._camZoomSection.add_child(camZoomRow);
        camCard.add_child(this._camZoomSection);

        // Rear focus presets row (auto-shows when Rear is active/selected & details expanded)
        this._camFocusSection = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'dbr-sysmon-details',
            style: 'spacing: 6px;',
            visible: false,
        });
        this._camFocusSection.add_child(new St.Label({
            text: '后置对焦',
            style_class: 'dbr-sysmon-kv-key',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const camFocusRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style: 'spacing: 4px;',
        });
        camFocusRow.layout_manager.homogeneous = true;
        this._camAfAutoBtn = new St.Button({
            style_class: 'dbr-sysmon-focus-btn',
            x_expand: true,
            can_focus: true,
            label: '自动',
        });
        this._camAfAutoBtn.connect('clicked', () => this._triggerAutoFocus(true));
        camFocusRow.add_child(this._camAfAutoBtn);

        this._camFocusBtns = [];
        for (const preset of CAM_FOCUS_PRESETS) {
            const btn = new St.Button({
                style_class: 'dbr-sysmon-focus-btn',
                x_expand: true,
                can_focus: true,
                label: preset.label,
            });
            btn.connect('clicked', () => this._applyRearFocusPreset(preset.label, preset.value));
            camFocusRow.add_child(btn);
            this._camFocusBtns.push({btn, value: preset.value, label: preset.label});
        }
        this._camFocusSection.add_child(camFocusRow);
        camCard.add_child(this._camFocusSection);
        this._root.add_child(camCard);

        // 4. Battery & Power Card
        const batCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card'});
        const batHdr = new St.BoxLayout({vertical: false, x_expand: true});
        const batTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 6px;', y_align: Clutter.ActorAlign.CENTER});
        this._batIcon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            icon_size: 14,
            style: 'color: #34d399;',
        });
        batTitleBox.add_child(this._batIcon);
        this._batTitleLabel = new St.Label({text: '电池供电 · --%', style_class: 'dbr-sysmon-card-title'});
        batTitleBox.add_child(this._batTitleLabel);
        batHdr.add_child(batTitleBox);
        batHdr.add_child(new St.Widget({x_expand: true}));
        this._batPowerBadge = new St.Label({text: '功耗 -- W', style_class: 'dbr-sysmon-pill-green'});
        batHdr.add_child(this._batPowerBadge);
        batCard.add_child(batHdr);

        this._batBarArea = new St.DrawingArea({x_expand: true, height: 7});
        this._batBarRepaintId = this._batBarArea.connect('repaint', area => {
            this._drawProgressBar(area, this._batFrac, this._batTone);
        });
        batCard.add_child(this._batBarArea);

        const batSubRow = new St.BoxLayout({vertical: false, x_expand: true});
        this._batEtaLabel = new St.Label({text: '计算中...', style_class: 'dbr-sysmon-summary'});
        batSubRow.add_child(this._batEtaLabel);
        batSubRow.add_child(new St.Widget({x_expand: true}));
        this._batThermLabel = new St.Label({text: '● 温控正常', style_class: 'dbr-sysmon-summary dbr-sysmon-ok-text'});
        batSubRow.add_child(this._batThermLabel);
        batCard.add_child(batSubRow);

        this._batBypassRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'dbr-sysmon-bypass-row',
            visible: false,
        });
        this._batBypassRow.layout_manager.homogeneous = true;

        this._batBypassBtn = new St.Button({
            style_class: 'dbr-sysmon-mini-btn',
            x_expand: true,
            can_focus: true,
            label: '⚡ 旁路直供',
        });
        this._batBypassBtn.connect('clicked', () => this._onToggleBypassClicked());

        this._batLimitBtn = new St.Button({
            style_class: 'dbr-sysmon-mini-btn',
            x_expand: true,
            can_focus: true,
            label: '充电上限：关',
        });
        this._batLimitBtn.connect('clicked', () => this._onCycleLimitClicked());

        this._batBypassRow.add_child(this._batBypassBtn);
        this._batBypassRow.add_child(this._batLimitBtn);
        batCard.add_child(this._batBypassRow);

        const batDetails = new St.BoxLayout({vertical: true, style_class: 'dbr-sysmon-details'});
        this._kvBatSample = makeKvRow('电芯采样');
        this._kvBatPower = makeKvRow('电芯 / 协议');
        this._kvBatThrottle = makeKvRow('温控调频');
        batDetails.add_child(this._kvBatSample.row);
        batDetails.add_child(this._kvBatPower.row);
        batDetails.add_child(this._kvBatThrottle.row);
        batCard.add_child(batDetails);
        this._detailBlocks.push(batDetails);
        this._root.add_child(batCard);

        // 5. Hardware & System Card
        const hwCard = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'dbr-sysmon-card'});
        const hwHdr = new St.BoxLayout({vertical: false, x_expand: true});
        const hwTitleBox = new St.BoxLayout({vertical: false, style: 'spacing: 6px;', y_align: Clutter.ActorAlign.CENTER});
        hwTitleBox.add_child(new St.Icon({
            icon_name: 'computer-symbolic',
            icon_size: 13,
            style: 'color: #38bdf8;',
        }));
        hwTitleBox.add_child(new St.Label({text: '硬件与系统', style_class: 'dbr-sysmon-card-title'}));
        hwHdr.add_child(hwTitleBox);
        hwHdr.add_child(new St.Widget({x_expand: true}));
        hwHdr.add_child(new St.Label({text: `Linux ${this._kernelVer}`, style_class: 'dbr-sysmon-kv-key'}));
        hwCard.add_child(hwHdr);

        this._kvHwGpu = makeKvRow('图形显示');
        this._kvHwScreen = makeKvRow('屏幕 / 存储');
        this._kvHwUptime = makeKvRow('运行时长');
        hwCard.add_child(this._kvHwGpu.row);
        hwCard.add_child(this._kvHwScreen.row);
        hwCard.add_child(this._kvHwUptime.row);
        this._root.add_child(hwCard);

        // 6. Bottom Controls: Collapse Details + Dual Safe Reboot Buttons
        this._toggleDetailsBtn = new St.Button({
            style_class: 'dbr-sysmon-btn',
            x_expand: true,
            can_focus: true,
            label: '∧  收起详细参数',
        });
        this._toggleDetailsBtn.connect('clicked', () => {
            this._detailsExpanded = !this._detailsExpanded;
            for (const blk of this._detailBlocks)
                blk.visible = this._detailsExpanded;
            if (this._camFocusSection)
                this._camFocusSection.visible = this._camIsRear && this._detailsExpanded;
            this._toggleDetailsBtn.label = this._detailsExpanded
                ? '∧  收起详细参数'
                : '∨  展开详细参数';
        });
        this._root.add_child(this._toggleDetailsBtn);

        const rebootRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style: 'spacing: 8px;',
        });
        rebootRow.layout_manager.homogeneous = true;

        this._ubootBtn = new St.Button({
            style_class: 'dbr-sysmon-btn',
            x_expand: true,
            can_focus: true,
            label: '⚙ 重启到 U-Boot',
        });
        this._ubootBtn.connect('clicked', () => this._handleRebootClick('recovery', this._ubootBtn));

        this._fastbootBtn = new St.Button({
            style_class: 'dbr-sysmon-btn',
            x_expand: true,
            can_focus: true,
            label: '⚡ 重启到 Fastboot',
        });
        this._fastbootBtn.connect('clicked', () => this._handleRebootClick('bootloader', this._fastbootBtn));

        rebootRow.add_child(this._ubootBtn);
        rebootRow.add_child(this._fastbootBtn);
        this._root.add_child(rebootRow);
    }

    _animateRefresh() {
        if (this._destroyed || !this._refreshIcon || !this._refreshBtn)
            return;
        if (this._refreshAnimTimerId) {
            GLib.source_remove(this._refreshAnimTimerId);
            this._refreshAnimTimerId = 0;
        }
        if (this._bypassRefreshTimerId) {
            GLib.source_remove(this._bypassRefreshTimerId);
            this._bypassRefreshTimerId = 0;
        }
        this._refreshBtn.add_style_class_name('dbr-sysmon-refresh-spinning');
        this._refreshIcon.remove_all_transitions();
        this._refreshIcon.rotation_angle_z = 0;
        this._refreshIcon.ease({
            rotation_angle_z: 360,
            duration: 460,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!this._destroyed && this._refreshIcon)
                    this._refreshIcon.rotation_angle_z = 0;
            },
        });
        this._refreshAnimTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 480, () => {
            this._refreshAnimTimerId = 0;
            if (!this._destroyed && this._refreshBtn)
                this._refreshBtn.remove_style_class_name('dbr-sysmon-refresh-spinning');
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncTheme() {
        if (!this._root)
            return;
        const scheme = this._interfaceSettings.get_string('color-scheme');
        this._isDark = scheme === 'prefer-dark';
        if (this._isDark) {
            this._root.add_style_class_name('dbr-sysmon-dark');
            this._root.remove_style_class_name('dbr-sysmon-light');
        } else {
            this._root.add_style_class_name('dbr-sysmon-light');
            this._root.remove_style_class_name('dbr-sysmon-dark');
        }
        this._memBarArea?.queue_repaint();
        this._batBarArea?.queue_repaint();
        this._cpuSpark?.queue_repaint();
        this._netSpark?.queue_repaint();
    }

    // -------------------------------------------------------------------------
    // Cairo Sparklines & Rounded Progress Bars
    // -------------------------------------------------------------------------
    _drawSparkline(area, data, rgb, minPeak) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        cr.save();
        cr.setOperator(0);
        cr.paint();
        cr.setOperator(2);

        const n = data.length;
        if (n >= 2 && w > 4 && h > 4) {
            let peak = minPeak;
            for (let i = 0; i < n; i++) {
                if (data[i] > peak)
                    peak = data[i];
            }
            const padY = 2.0;
            const usableH = Math.max(2.0, h - padY * 2.0);
            const stepX = w / (n - 1);

            cr.moveTo(0, h - padY - (Math.min(peak, data[0]) / peak) * usableH);
            for (let i = 1; i < n; i++) {
                const x = i * stepX;
                const y = h - padY - (Math.min(peak, data[i]) / peak) * usableH;
                cr.lineTo(x, y);
            }
            cr.setSourceRGBA(rgb[0], rgb[1], rgb[2], 0.95);
            cr.setLineWidth(Math.max(1.5, h / 16.0));
            cr.setLineJoin(1); // ROUND
            cr.strokePreserve();

            cr.lineTo(w, h);
            cr.lineTo(0, h);
            cr.closePath();
            cr.setSourceRGBA(rgb[0], rgb[1], rgb[2], 0.16);
            cr.fill();
        }

        cr.restore();
        cr.$dispose();
    }

    _drawProgressBar(area, frac, tone) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const f = Math.max(0.0, Math.min(1.0, frac));
        const r = h / 2.0;

        cr.save();
        cr.setOperator(0);
        cr.paint();
        cr.setOperator(2);

        // Track
        createRoundedRectPath(cr, 0, 0, w, h, r);
        if (this._isDark)
            cr.setSourceRGBA(1, 1, 1, 0.11);
        else
            cr.setSourceRGBA(0.06, 0.09, 0.16, 0.11);
        cr.fill();

        // Fill
        const fillW = Math.max(f > 0 ? h : 0, w * f);
        if (fillW > 0) {
            createRoundedRectPath(cr, 0, 0, fillW, h, r);
            if (tone === 'blue')
                cr.setSourceRGBA(0.22, 0.74, 0.97, 0.96);
            else if (tone === 'teal')
                cr.setSourceRGBA(0.18, 0.83, 0.75, 0.96);
            else if (tone === 'amber')
                cr.setSourceRGBA(0.96, 0.62, 0.04, 0.96);
            else if (tone === 'red')
                cr.setSourceRGBA(0.94, 0.27, 0.27, 0.96);
            else
                cr.setSourceRGBA(0.20, 0.83, 0.60, 0.96);
            cr.fill();
        }

        cr.restore();
        cr.$dispose();
    }

    // -------------------------------------------------------------------------
    // Safe 2-Step Reboot to U-Boot (recovery) or Fastboot (bootloader)
    // -------------------------------------------------------------------------
    _disarmReboot() {
        if (this._armTimerId) {
            GLib.source_remove(this._armTimerId);
            this._armTimerId = 0;
        }
        this._armedTarget = null;
        if (this._ubootBtn) {
            this._ubootBtn.label = '⚙ 重启到 U-Boot';
            this._ubootBtn.remove_style_class_name('dbr-sysmon-btn-armed');
        }
        if (this._fastbootBtn) {
            this._fastbootBtn.label = '⚡ 重启到 Fastboot';
            this._fastbootBtn.remove_style_class_name('dbr-sysmon-btn-armed');
        }
    }

    _handleRebootClick(param, btn) {
        if (this._armedTarget !== param) {
            this._disarmReboot();
            this._armedTarget = param;
            btn.label = '再点一次确认重启';
            btn.add_style_class_name('dbr-sysmon-btn-armed');
            this._armTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3500, () => {
                this._armTimerId = 0;
                this._disarmReboot();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        this._disarmReboot();
        this.menu.close();

        Gio.DBus.system.call(
            'org.freedesktop.login1',
            '/org/freedesktop/login1',
            'org.freedesktop.login1.Manager',
            'SetRebootParameter',
            new GLib.Variant('(s)', [param]),
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    console.warn(`DBR-SysMon: SetRebootParameter(${param}) failed: ${e.message}`);
                }
                Gio.DBus.system.call(
                    'org.freedesktop.login1',
                    '/org/freedesktop/login1',
                    'org.freedesktop.login1.Manager',
                    'Reboot',
                    new GLib.Variant('(b)', [true]),
                    null,
                    Gio.DBusCallFlags.NONE,
                    3000,
                    null,
                    (c2, r2) => {
                        try {
                            c2.call_finish(r2);
                        } catch (e2) {
                            console.warn(`DBR-SysMon: Reboot failed: ${e2.message}`);
                        }
                    }
                );
            }
        );
    }

    // -------------------------------------------------------------------------
    // Telemetry Sampling (lightweight in background, full detail when open)
    // -------------------------------------------------------------------------
    _isScreenBacklightOff() {
        const raw = readText('/sys/class/backlight/rt4539-backlight/bl_power');
        if (!raw)
            return false;
        const val = Number.parseInt(raw.trim(), 10);
        return Number.isFinite(val) && val !== 0;
    }

    _restartTimer() {
        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
        const ms = this._menuOpen ? OPEN_POLL_MS : CLOSED_POLL_MS;
        this._pollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            // Pause background top-bar redraws while screen backlight is off so
            // Mutter/Adreno 650 GPU can enter runtime suspend instead of waking every 2s.
            if (!this._menuOpen && this._isScreenBacklightOff())
                return GLib.SOURCE_CONTINUE;
            this._sampleAndRender(this._menuOpen);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _sampleCpu() {
        const raw = readText('/proc/stat');
        let pct = 0;
        let userPct = 0;
        let sysPct = 0;
        if (raw) {
            const first = raw.split('\n')[0];
            const parts = first.trim().split(/\s+/).slice(1).map(Number);
            if (parts.length >= 7) {
                const user = parts[0] + parts[1];
                const sys = parts[2] + parts[5] + parts[6];
                const idle = parts[3] + parts[4];
                const total = user + sys + idle + (parts[7] || 0);
                if (this._prevCpu) {
                    const dt = total - this._prevCpu.total;
                    if (dt > 0) {
                        userPct = Math.round(((user - this._prevCpu.user) / dt) * 100);
                        sysPct = Math.round(((sys - this._prevCpu.sys) / dt) * 100);
                        pct = Math.max(0, Math.min(100, Math.round(((dt - (idle - this._prevCpu.idle)) / dt) * 100)));
                    }
                }
                this._prevCpu = {user, sys, idle, total};
            }
        }
        this._cpuHistory.push(pct);
        if (this._cpuHistory.length > SPARK_LEN)
            this._cpuHistory.shift();
        return {pct, userPct, sysPct};
    }

    _sampleMem() {
        const raw = readText('/proc/meminfo') || '';
        const m = {};
        for (const line of raw.split('\n')) {
            const match = line.match(/^([^:]+):\s+(\d+)/);
            if (match)
                m[match[1]] = Number.parseInt(match[2], 10);
        }
        const total = m['MemTotal'] || 1;
        const avail = m['MemAvailable'] ?? m['MemFree'] ?? 0;
        const used = Math.max(0, total - avail);
        const pct = Math.max(0, Math.min(100, Math.round((used / total) * 100)));
        const app = m['AnonPages'] || 0;
        const cache = (m['Buffers'] || 0) + (m['Cached'] || 0) + (m['SReclaimable'] || 0);
        const shmem = m['Shmem'] || 0;
        const swapUsed = Math.max(0, (m['SwapTotal'] || 0) - (m['SwapFree'] || 0));
        return {total, avail, used, pct, app, cache, shmem, swapUsed};
    }

    _sampleNet() {
        const raw = readText('/proc/net/dev') || '';
        const nowUs = GLib.get_monotonic_time();
        const stats = {};
        for (const line of raw.split('\n').slice(2)) {
            const idx = line.indexOf(':');
            if (idx < 0)
                continue;
            const iface = line.slice(0, idx).trim();
            if (iface === 'lo' || iface.startsWith('docker') || iface.startsWith('veth'))
                continue;
            const vals = line.slice(idx + 1).trim().split(/\s+/).map(Number);
            if (vals.length >= 16) {
                stats[iface] = {
                    rxBytes: vals[0],
                    rxPkts: vals[1],
                    rxErrs: vals[2],
                    txBytes: vals[8],
                    txPkts: vals[9],
                    txErrs: vals[10],
                };
            }
        }

        // Prefer wlp* / wlan* when present, else pick highest-traffic interface
        let chosen = Object.keys(stats).find(k => k.startsWith('wl'));
        if (!chosen) {
            let bestBytes = -1;
            for (const [k, s] of Object.entries(stats)) {
                if (s.rxBytes + s.txBytes > bestBytes) {
                    bestBytes = s.rxBytes + s.txBytes;
                    chosen = k;
                }
            }
        }
        if (chosen)
            this._activeIface = chosen;

        const cur = chosen ? stats[chosen] : null;
        let rxRate = 0;
        let txRate = 0;
        if (cur && this._prevNet && this._prevNet.iface === chosen && this._prevNetUs > 0) {
            const dt = (nowUs - this._prevNetUs) / 1e6;
            if (dt > 0.05) {
                rxRate = Math.max(0, (cur.rxBytes - this._prevNet.rxBytes) / dt);
                txRate = Math.max(0, (cur.txBytes - this._prevNet.txBytes) / dt);
            }
        }
        if (cur) {
            this._prevNet = {iface: chosen, rxBytes: cur.rxBytes, txBytes: cur.txBytes};
            this._prevNetUs = nowUs;
        }

        this._netHistory.push(rxRate + txRate);
        if (this._netHistory.length > SPARK_LEN)
            this._netHistory.shift();

        return {iface: chosen || 'wlan0', cur, rxRate, txRate};
    }

    _queryInterfaceIpAsync(iface) {
        if (!iface)
            return;
        try {
            const proc = Gio.Subprocess.new(
                ['ip', '-4', '-o', 'addr', 'show', iface],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    const m = (stdout || '').match(/inet\s+([0-9.]+)/);
                    this._activeIp = m ? m[1] : '未连接';
                    if (this._menuOpen && this._kvNetIface)
                        this._kvNetIface.valLabel.text = `${this._activeIface} · ${this._activeIp}`;
                } catch (_e) {
                }
            });
        } catch (_e) {
        }
    }

    _queryUPowerEtaAsync() {
        Gio.DBus.system.call(
            'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/battery_dby_fg',
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']),
            null,
            Gio.DBusCallFlags.NONE,
            1200,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [props] = conn.call_finish(res).recursiveUnpack();
                    const state = Number(props['State'] ?? 0);
                    this._upowerState = state;
                    this._upowerEtaSec = state === 1
                        ? Number(props['TimeToFull'] ?? 0)
                        : Number(props['TimeToEmpty'] ?? 0);
                } catch (_e) {
                }
            }
        );
    }

    _sampleAndRender(fullDetail) {
        if (this._destroyed)
            return;
        this._tickCount++;

        const cpu = this._sampleCpu();
        const mem = this._sampleMem();
        const net = this._sampleNet();

        // Always update compact top status bar pill
        this._barCpuLabel.text = `${cpu.pct}%`;
        this._barMemLabel.text = `${mem.pct}%`;
        this._barNetLabel.text = formatBarRate(net.rxRate);

        if (!fullDetail)
            return;

        // Refresh IP & UPower ETA periodically while popover stays open
        if (this._tickCount % 5 === 0) {
            this._queryInterfaceIpAsync(this._activeIface);
            this._queryUPowerEtaAsync();
        }

        // --- CPU Card ---
        const f0 = readInt('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq') / 1e6;
        const f4 = readInt('/sys/devices/system/cpu/cpu4/cpufreq/scaling_cur_freq') / 1e6;
        const f7 = readInt('/sys/devices/system/cpu/cpu7/cpufreq/scaling_cur_freq') / 1e6;
        const max7 = readInt('/sys/devices/system/cpu/cpu7/cpufreq/cpuinfo_max_freq', 2841600) / 1e6;
        const lim7 = readInt('/sys/devices/system/cpu/cpu7/cpufreq/scaling_max_freq', 2841600) / 1e6;
        const throttlePct = max7 > 0 ? Math.min(100, Math.round((lim7 / max7) * 100)) : 100;

        const cpuTemp = this._readMaxTempC(this._thermalMap.cpu);
        const gpuTemp = this._readMaxTempC(this._thermalMap.gpu);
        const pmicTemp = this._readMaxTempC(this._thermalMap.pmic);

        this._cpuPctLabel.text = `${cpu.pct}%`;
        this._cpuFreqLabel.text = `${f7.toFixed(2)} / ${f4.toFixed(2)} GHz · `;
        this._cpuTempLabel.text = cpuTemp !== null ? `${Math.round(cpuTemp)}°C` : '--°C';
        this._cpuTempLabel.remove_style_class_name('dbr-sysmon-accent-text');
        this._cpuTempLabel.remove_style_class_name('dbr-sysmon-warn-text');
        this._cpuTempLabel.remove_style_class_name('dbr-sysmon-crit-text');
        if (cpuTemp !== null && cpuTemp >= 80)
            this._cpuTempLabel.add_style_class_name('dbr-sysmon-crit-text');
        else if (cpuTemp !== null && cpuTemp >= 68)
            this._cpuTempLabel.add_style_class_name('dbr-sysmon-warn-text');
        else
            this._cpuTempLabel.add_style_class_name('dbr-sysmon-accent-text');

        const loadParts = (readText('/proc/loadavg') || '0.00 0.00 0.00').split(/\s+/);
        this._kvCpuLoad.valLabel.text = `${loadParts[0]} / ${loadParts[1]} / ${loadParts[2]}`;
        this._kvCpuSplit.valLabel.text = `用户 ${cpu.userPct}% · 系统 ${cpu.sysPct}%`;
        this._kvCpuPrime.valLabel.text = `${f7.toFixed(2)} / ${max7.toFixed(2)} GHz`;
        this._kvCpuClusters.valLabel.text = `${f4.toFixed(2)} / ${f0.toFixed(2)} GHz`;
        this._cpuSpark.queue_repaint();

        // --- Memory Card ---
        this._memPctLabel.text = `${mem.pct}%`;
        this._memFrac = mem.pct / 100.0;
        this._memTone = mem.pct >= 88 ? 'red' : (mem.pct >= 74 ? 'amber' : 'green');
        this._memBarArea.queue_repaint();

        this._memSummaryLabel.text = `${(mem.used / 1048576).toFixed(1)} / ${(mem.total / 1048576).toFixed(1)} GB`;
        this._memStatusLabel.remove_style_class_name('dbr-sysmon-ok-text');
        this._memStatusLabel.remove_style_class_name('dbr-sysmon-warn-text');
        this._memStatusLabel.remove_style_class_name('dbr-sysmon-crit-text');
        if (mem.pct >= 88) {
            this._memStatusLabel.text = '● 紧张';
            this._memStatusLabel.add_style_class_name('dbr-sysmon-crit-text');
        } else if (mem.pct >= 74) {
            this._memStatusLabel.text = '● 偏高';
            this._memStatusLabel.add_style_class_name('dbr-sysmon-warn-text');
        } else {
            this._memStatusLabel.text = '● 正常';
            this._memStatusLabel.add_style_class_name('dbr-sysmon-ok-text');
        }
        this._kvMemApp.valLabel.text = formatKiB(mem.app);
        this._kvMemCache.valLabel.text = formatKiB(mem.cache);
        this._kvMemShmem.valLabel.text = formatKiB(mem.shmem);
        this._kvMemAvail.valLabel.text = `${formatKiB(mem.avail)} / ${formatKiB(mem.swapUsed)}`;

        // --- Network Card & Camera Assistant Bar ---
        const isWifi = net.iface.startsWith('wl');
        this._netBadge.text = isWifi ? 'Wi-Fi' : (net.iface.startsWith('usb') ? 'USB' : net.iface);
        this._netRxLabel.text = formatRate(net.rxRate);
        this._netTxLabel.text = formatRate(net.txRate);
        if (net.cur) {
            this._netTotalLabel.text = `累计 ↓ ${formatBytes(net.cur.rxBytes)} · ↑ ${formatBytes(net.cur.txBytes)}`;
            this._kvNetPkts.valLabel.text = `收 ${formatCount(net.cur.rxPkts)} · 发 ${formatCount(net.cur.txPkts)} · 错 ${net.cur.rxErrs + net.cur.txErrs}`;
        }
        this._kvNetIface.valLabel.text = `${net.iface} · ${this._activeIp}`;
        this._netSpark.queue_repaint();
        this._refreshCameraUi();

        // --- Battery & Power Card ---
        const cap = readInt(`${BAT_FG_DIR}/capacity`, 0);
        const vNow = readInt(`${BAT_FG_DIR}/voltage_now`, 0) / 1e6;
        const iNow = readInt(`${BAT_FG_DIR}/current_now`, 0) / 1e6; // + charging, - discharging
        const status = readText(`${BAT_FG_DIR}/status`) || '';
        const chgOnline = readText(BAT_CHG_ONLINE) === '1';
        const bp = readBypassStatus();
        this._lastBypass = bp;
        const usbType = readText(`${TCPM_DIR}/usb_type`) || '';
        const tcpmV = readInt(`${TCPM_DIR}/voltage_now`, 0) / 1e6;
        const tcpmI = readInt(`${TCPM_DIR}/current_now`, 0) / 1e6;
        const watts = vNow * iNow;
        const absW = Math.abs(watts);
        const isFull = status === 'Full' || (bp && bp.active && bp.mode === 'full');
        const isBypass = chgOnline && (
            (bp && bp.ready && bp.active && !isFull) ||
            (!bp && status === 'Not charging')
        );
        const isCharging = !isBypass && (status === 'Charging' || (chgOnline && !isFull && iNow > 0.05));
        const isFast = isCharging && (tcpmV >= 8.5 || tcpmV * tcpmI >= 15 || usbType.includes('[PD_PPS]'));

        this._batTitleLabel.text = `电池供电 · ${cap}%`;
        this._batIcon.icon_name = (isFull || isBypass)
            ? 'battery-full-charged-symbolic'
            : (isCharging ? 'battery-full-charging-symbolic' : 'battery-good-symbolic');
        this._batIcon.set_style(
            `color: ${isBypass ? '#2dd4bf' : (isFast ? '#38bdf8' : (cap <= 20 && !isCharging ? '#f59e0b' : '#34d399'))};`
        );

        this._batFrac = cap / 100.0;
        this._batTone = isBypass
            ? 'teal'
            : (isFast ? 'blue' : (cap <= 15 && !isCharging ? 'red' : (cap <= 25 && !isCharging ? 'amber' : 'green')));
        this._batBarArea.queue_repaint();

        this._batPowerBadge.remove_style_class_name('dbr-sysmon-pill-blue');
        this._batPowerBadge.remove_style_class_name('dbr-sysmon-pill-green');
        this._batPowerBadge.remove_style_class_name('dbr-sysmon-pill-amber');
        this._batPowerBadge.remove_style_class_name('dbr-sysmon-pill-teal');
        if (isBypass) {
            if (bp && bp.mode === 'pending_off') {
                this._batPowerBadge.text = `恢复充电 (${bp.cooldownS}s)`;
                this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-amber');
            } else if (bp && bp.mode === 'limit') {
                this._batPowerBadge.text = `限充直供 · ${bp.limitPct}%`;
                this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-teal');
            } else if (bp && bp.mode === 'guard') {
                this._batPowerBadge.text = '温压保护停充';
                this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-amber');
            } else {
                this._batPowerBadge.text = '旁路直供中';
                this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-teal');
            }
        } else if (isFull) {
            this._batPowerBadge.text = '已充满 · 直供';
            this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-green');
        } else if (isCharging) {
            if (bp && bp.mode === 'pending_on') {
                this._batPowerBadge.text = `待切旁路 (${bp.cooldownS}s)`;
                this._batPowerBadge.add_style_class_name('dbr-sysmon-pill-amber');
            } else {
                this._batPowerBadge.text = `充电 +${absW.toFixed(1)} W`;
                this._batPowerBadge.add_style_class_name(isFast ? 'dbr-sysmon-pill-blue' : 'dbr-sysmon-pill-green');
            }
        } else {
            this._batPowerBadge.text = `功耗 ${absW.toFixed(1)} W`;
            this._batPowerBadge.add_style_class_name(absW >= 10 ? 'dbr-sysmon-pill-amber' : 'dbr-sysmon-pill-green');
        }

        const etaText = formatDuration(this._upowerEtaSec);
        if (isBypass) {
            if (bp && bp.mode === 'limit')
                this._batEtaLabel.text = `外接直供中 · ≤${bp.limitPct - 5}% 自动回充`;
            else if (bp && bp.mode === 'pending_off')
                this._batEtaLabel.text = `冷却倒计时 ${bp.cooldownS}s 后自动恢复充电`;
            else
                this._batEtaLabel.text = '硬件旁路直供中 · 电芯零循环';
        } else if (isFull) {
            this._batEtaLabel.text = '已充满 · 外接旁路直供中';
        } else if (isCharging) {
            if (bp && bp.mode === 'low_batt')
                this._batEtaLabel.text = '电量 ≤20% 触发保底回充';
            else if (bp && bp.mode === 'pending_on')
                this._batEtaLabel.text = `冷却倒计时 ${bp.cooldownS}s 后切入旁路`;
            else
                this._batEtaLabel.text = etaText ? `充电中 · 约 ${etaText}充满` : '正在充电';
        } else {
            this._batEtaLabel.text = etaText ? `约 ${etaText}剩余` : '电池供电中';
        }

        // Update bypass control buttons when kernel bypass interface is present
        if (bp && bp.ready) {
            this._batBypassRow.visible = true;
            this._batBypassBtn.remove_style_class_name('dbr-sysmon-mini-btn-active');
            this._batBypassBtn.remove_style_class_name('dbr-sysmon-mini-btn-warn');
            if (bp.bypassEn) {
                if (bp.lowBatt && chgOnline) {
                    this._batBypassBtn.label = '⚡ 旁路(低电保底)';
                    this._batBypassBtn.add_style_class_name('dbr-sysmon-mini-btn-warn');
                } else if (bp.mode === 'pending_on') {
                    this._batBypassBtn.label = `⚡ 旁路(${bp.cooldownS}s)`;
                    this._batBypassBtn.add_style_class_name('dbr-sysmon-mini-btn-warn');
                } else {
                    this._batBypassBtn.label = '⚡ 旁路直供：开';
                    this._batBypassBtn.add_style_class_name('dbr-sysmon-mini-btn-active');
                }
            } else if (bp.mode === 'pending_off') {
                this._batBypassBtn.label = `⚡ 恢复中(${bp.cooldownS}s)`;
                this._batBypassBtn.add_style_class_name('dbr-sysmon-mini-btn-warn');
            } else if (bp.active && chgOnline) {
                // Hardware bypass is actually active (auto-triggered by charge limit or full charge)
                if (bp.mode === 'limit')
                    this._batBypassBtn.label = '⚡ 旁路直供：自动';
                else if (bp.mode === 'full')
                    this._batBypassBtn.label = '⚡ 旁路直供：满电';
                else
                    this._batBypassBtn.label = '⚡ 旁路直供：生效';
                this._batBypassBtn.add_style_class_name('dbr-sysmon-mini-btn-active');
            } else {
                this._batBypassBtn.label = '⚡ 旁路直供：关';
            }

            this._batLimitBtn.remove_style_class_name('dbr-sysmon-mini-btn-active');
            if (bp.limitPct > 0) {
                this._batLimitBtn.label = bp.limitAct
                    ? `● 限充：${bp.limitPct}% ✓`
                    : `● 限充：${bp.limitPct}%`;
                this._batLimitBtn.add_style_class_name('dbr-sysmon-mini-btn-active');
            } else {
                this._batLimitBtn.label = '○ 限充：关';
            }
        } else {
            this._batBypassRow.visible = false;
        }

        const boardT = pmicTemp !== null ? Math.round(pmicTemp) : (gpuTemp !== null ? Math.round(gpuTemp) : null);
        const hot = (cpuTemp !== null && cpuTemp >= 70) || (boardT !== null && boardT >= 58) || throttlePct < 95;
        this._batThermLabel.remove_style_class_name('dbr-sysmon-ok-text');
        this._batThermLabel.remove_style_class_name('dbr-sysmon-warn-text');
        this._batThermLabel.add_style_class_name(hot ? 'dbr-sysmon-warn-text' : 'dbr-sysmon-ok-text');
        this._batThermLabel.text = `${hot ? '● 温控限频' : '● 温控正常'}${boardT !== null ? ` · 电源 ${boardT}°C` : ''}`;

        const sign = iNow >= 0 ? '+' : '';
        const curText = Math.abs(iNow) < 0.05
            ? `${Math.round(iNow * 1000)} mA`
            : `${sign}${iNow.toFixed(2)} A`;
        this._kvBatSample.valLabel.text = `${vNow.toFixed(2)} V · ${curText}`;
        let proto = '电池放电';
        if (isCharging || chgOnline) {
            if (usbType.includes('[PD_PPS]'))
                proto = `USB-C PD ${tcpmV >= 8.5 ? Math.round(tcpmV) + 'V' : 'PPS'}`.trim();
            else if (usbType.includes('[PD]'))
                proto = `USB-C PD ${tcpmV >= 8.5 ? Math.round(tcpmV) + 'V' : ''}`.trim();
            else
                proto = 'USB-C 供电';
        }
        if (isBypass || (isFull && chgOnline && absW < 0.1))
            this._kvBatPower.valLabel.text = `电芯 ~0 W · ${proto} 直供`;
        else
            this._kvBatPower.valLabel.text = `电芯 ${watts >= 0 ? '+' : ''}${watts.toFixed(1)} W · ${proto}`;
        this._kvBatThrottle.valLabel.text = `CPU ${cpuTemp !== null ? Math.round(cpuTemp) + '°C' : '--'} · 限幅 ${throttlePct}% · ${hot ? '降频' : '正常'}`;

        // --- Hardware & System Card ---
        const gpuCur = Math.round(readInt(`${GPU_DIR}/cur_freq`, 0) / 1e6);
        const gpuMax = Math.round(readInt(`${GPU_DIR}/max_freq`, 587000000) / 1e6);
        this._kvHwGpu.valLabel.text = `Adreno 650 · ${gpuCur} / ${gpuMax} MHz${gpuTemp !== null ? ` · ${Math.round(gpuTemp)}°C` : ''}`;

        const blCur = readInt(`${BL_DIR}/brightness`, 0);
        const blMax = readInt(`${BL_DIR}/max_brightness`, 3932);
        const blPct = blMax > 0 ? Math.round((blCur / blMax) * 100) : 0;

        let diskText = '--';
        try {
            const fsInfo = Gio.File.new_for_path('/').query_filesystem_info(
                'filesystem::size,filesystem::free',
                null
            );
            const totalGb = Math.round(fsInfo.get_attribute_uint64('filesystem::size') / 1e9);
            const freeGb = Math.round(fsInfo.get_attribute_uint64('filesystem::free') / 1e9);
            const usedGb = Math.max(0, totalGb - freeGb);
            diskText = `${usedGb}/${totalGb} GB`;
        } catch (_e) {
        }
        this._kvHwScreen.valLabel.text = `2560×1600@120Hz · ${blPct}% · ${diskText}`;

        const upSec = Number.parseFloat((readText('/proc/uptime') || '0').split(/\s+/)[0]) || 0;
        this._kvHwUptime.valLabel.text = `已运行 ${formatDuration(upSec) || '1 分钟'} · ${this._osPretty}`;
    }

    destroy() {
        this._destroyed = true;
        this._disarmReboot();

        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = 0;
        }
        if (this._refreshAnimTimerId) {
            GLib.source_remove(this._refreshAnimTimerId);
            this._refreshAnimTimerId = 0;
        }
        if (this._bypassRefreshTimerId) {
            GLib.source_remove(this._bypassRefreshTimerId);
            this._bypassRefreshTimerId = 0;
        }
        if (this._openStateId) {
            this.menu.disconnect(this._openStateId);
            this._openStateId = 0;
        }
        if (this._themeChangedId && this._interfaceSettings) {
            this._interfaceSettings.disconnect(this._themeChangedId);
            this._themeChangedId = 0;
        }
        if (this._cpuSparkRepaintId && this._cpuSpark) {
            this._cpuSpark.disconnect(this._cpuSparkRepaintId);
            this._cpuSparkRepaintId = 0;
        }
        if (this._netSparkRepaintId && this._netSpark) {
            this._netSpark.disconnect(this._netSparkRepaintId);
            this._netSparkRepaintId = 0;
        }
        if (this._memBarRepaintId && this._memBarArea) {
            this._memBarArea.disconnect(this._memBarRepaintId);
            this._memBarRepaintId = 0;
        }
        if (this._batBarRepaintId && this._batBarArea) {
            this._batBarArea.disconnect(this._batBarRepaintId);
            this._batBarRepaintId = 0;
        }
        this._interfaceSettings = null;
        super.destroy();
    }
});

export default class DbrSysMonExtension extends Extension {
    enable() {
        this._indicator = new SysMonIndicator(this.dir);
        Main.panel.addToStatusArea('dbr-sysmon', this._indicator, 0, 'right');
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
