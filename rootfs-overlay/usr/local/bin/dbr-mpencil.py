#!/usr/bin/env python3
"""
DBR-W10 Huawei M-Pencil 2nd Gen (CD54L) unified stylus daemon.

Combines:
- 240 Hz ILITEK_TDDI raw pen AFE frames from /proc/dbr_pen_frame
  (sub-pixel log-Gaussian Tip X/Y + Ring Tilt X/Y, 12x32 + 8x50 = 784 words)
- M-Pencil 2nd Gen BLE HID over BlueZ D-Bus (char0018: 0x55 4096-level
  pressure, 0x02 barrel double-tap KEY_F20; char0038: 0xfe41 HPP3 init &
  frequency sync; char003a: 0xfe42 keepalive)
Into a single Linux uinput direct-input graphics tablet ("DBR-W10 M-Pencil 2").

v3.4: adds M-Pencil 2nd Gen HPP3 (0xfe41) initialization handshake (timestamp,
capability, attach/detach, screen bright/dark, DBR-W10 W358AX1300/1100 Incell
sync parameters, and TX1/TX2 frequency lock 205/174 [0xcd, 0xae]) plus automatic
frequency-drift self-healing when 0x55/0x58 reports a mismatched TX frequency.
"""

from collections import deque
import fcntl
import glob
import math
import os
import pwd
import select
import signal
import struct
import subprocess
import sys
import threading
import time
import dbus
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

# Dynamic BlueZ discovery for any Huawei M-Pencil 2nd/3rd Gen (no hardcoded MAC/hci).
# Optional override: export DBR_PEN_MAC="AA:BB:CC:DD:EE:FF" (or full BlueZ object path).
ENV_PEN_MAC = os.environ.get("DBR_PEN_MAC", "").strip()
UUID_HID_SERVICE_PREFIX = "00001812"
UUID_HID_REPORT_PREFIX = "00002a4d"
UUID_VENDOR_SERVICE_PREFIX = "0000fe40"
UUID_VENDOR_WRITE_EXACT = "0000fe41-cc7a-482a-984a-7f2ed5b3e512"
UUID_VENDOR_KEEPALIVE_PREFIX = "0000fe42"

# DBR-W10 ILITEK TDDI (W358AX1300 / W358AX1100) active-pen HPP3 sync parameters.
# Panel detect freq indices are (TX1=205/0xcd, TX2=174/0xae) -> ILITEK tail (0xcc, 0xad).
HPP_TARGET_TX1 = 0xCD
HPP_TARGET_TX2 = 0xAE
HPP_CMD_TP_PARAM_W358 = bytes.fromhex("53 0f 33 33 33 33 fd 02 12 04 58 02 1a 41 0f 01 02")
HPP_CMD_SET_FREQ = bytes([0x40, 0x03, 0x03, HPP_TARGET_TX1, HPP_TARGET_TX2])
HPP_CMD_ATTACH_DETACHED = bytes([0x49, 0x01, 0x00])
HPP_CMD_ATTACH_ATTACHED = bytes([0x49, 0x01, 0x01])
HPP_CMD_BRIGHT_ON = bytes([0x59, 0x02, 0x03, 0x00])
HPP_CMD_BRIGHT_OFF = bytes([0x59, 0x02, 0x02, 0x00])
MBB_CMD_SUPPORT_FEATURE = bytes([0x2D, 0x06, 0x01, 0x01, 0x01])
HPP_WRITE_INTERVAL_MS = 80
HPP_FREQ_RESYNC_COOLDOWN_SEC = 3.0

PROC_CMD = "/proc/dbr_pen_cmd"
PROC_FRAME = "/proc/dbr_pen_frame"
BL_POWER_PATH = "/sys/class/backlight/rt4539-backlight/bl_power"
CHARGER_STATUS_PATH = "/run/dbr-pen-charger/status"
RECONNECT_BACKOFF_SECS = (1.5, 4.0, 10.0, 20.0)

# v3.3 reconnect policy:
# BlueZ keeps a *Trusted* LE HoG pen on passive auto-connect even after our pre-sleep
# Device1.Disconnect() (only untrusted devices get disable_auto_connect), so the pen
# reconnects by itself the moment it wakes up and advertises (tap / pick up / magnet).
# Field logs 12-27..01-02: 278 blind active Connect() attempts on screen-wake/startup/
# post-wake -> 0 successes, while all 57 real connections came in passively.
# Now: no active connect for trusted pens, except ONE long-timeout attempt when the pen
# is attached to the magnetic charger (it is awake & in range). Untrusted pens get one
# Connect() to re-arm BlueZ auto-connect.
# Set DBR_PEN_ACTIVE_RECONNECT=1 to restore the legacy 4-step backoff on every trigger.
LEGACY_ACTIVE_RECONNECT = os.environ.get("DBR_PEN_ACTIVE_RECONNECT", "").strip() == "1"
CONNECT_DBUS_TIMEOUT_SEC = 45.0   # > kernel L2CAP LE connect timeout (40 s): get BlueZ's real result, no NoReply
ACTIVE_CONNECT_REASONS = ("charger-attach",)


def is_screen_off():
    try:
        with open(BL_POWER_PATH, "r") as f:
            return int(f.read().strip()) != 0
    except OSError:
        return False


def build_mbb_timestamp_cmd():
    now_ms = int(time.time() * 1000)
    ms_be = struct.pack(">Q", now_ms)[2:]
    tz_min = int(round(time.localtime().tm_gmtoff / 60.0))
    tz_sign = 0x00 if tz_min > 0 else 0x01
    tz_qtr = min(255, abs(tz_min) // 15)
    return bytes([0x2D, 0x03, 0x01, 0x06]) + ms_be + bytes([0x02, 0x02, tz_sign, tz_qtr])


def read_charger_status():
    attach_seq = ""
    pen_attached = False
    try:
        with open(CHARGER_STATUS_PATH, "r") as f:
            for line in f:
                if line.startswith("attach_seq="):
                    attach_seq = line.split("=", 1)[1].strip()
                elif line.startswith("pen_attached="):
                    pen_attached = line.split("=", 1)[1].strip() == "1"
    except OSError:
        pass
    return attach_seq, pen_attached

# Native portrait screen space (1600x2560) x10 sub-pixel
# (GNOME Mutter rotates both ILITEK_TDDI and uinput ID_INPUT_TABLET by DSI-1's 90° CCW orientation)
ABS_X_MAX = 15999
ABS_Y_MAX = 25599
ABS_RES = 109          # ~109 units/mm (146.8mm x 234.9mm active area)
PRESSURE_MAX = 4095
TILT_MAX = 60          # degrees
TILT_RES = 57          # units/rad (~1 unit/degree)

# Signal amplitude thresholds (noise floor ~3..8, touch peak ~400..990)
ENTER_AMP = 40
LEAVE_AMP = 22
LEAVE_MISS_FRAMES = 3

# Pressure & tap timings
TOUCH_MIN_PRESSURE = 1
PRESSURE_TIMEOUT_SEC = 0.16
TAP_COALESCE_SEC = 0.15

# Linux uinput / evdev constants (aarch64)
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
UI_DEV_SETUP = 0x405C5503
UI_ABS_SETUP = 0x401C5504
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_ABSBIT = 0x40045567
UI_SET_PROPBIT = 0x4004556E

BUS_BLUETOOTH = 0x05
HUAWEI_VID = 0x12D1
PEN_PID = 0x10A5

EV_SYN = 0x00
EV_KEY = 0x01
EV_ABS = 0x03

SYN_REPORT = 0x00
BTN_TOOL_PEN = 0x140
BTN_TOOL_RUBBER = 0x141
BTN_TOUCH = 0x14A

ABS_X = 0x00
ABS_Y = 0x01
ABS_PRESSURE = 0x18
ABS_TILT_X = 0x1A
ABS_TILT_Y = 0x1B

INPUT_PROP_DIRECT = 0x01


def log(msg):
    print("dbr-mpencil: %s" % msg, file=sys.stderr, flush=True)


class OneEuroFilter:
    def __init__(self, min_cutoff=8.0, beta=0.006, d_cutoff=1.0):
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.x_prev = None
        self.dx_prev = 0.0
        self.t_prev = None

    def reset(self):
        self.x_prev = None
        self.dx_prev = 0.0
        self.t_prev = None

    @staticmethod
    def _alpha(cutoff, dt):
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, x, t):
        if self.x_prev is None:
            self.x_prev = x
            self.t_prev = t
            self.dx_prev = 0.0
            return x
        dt = max(1e-4, min(0.1, t - self.t_prev))
        self.t_prev = t
        dx = (x - self.x_prev) / dt
        a_d = self._alpha(self.d_cutoff, dt)
        dx_hat = a_d * dx + (1.0 - a_d) * self.dx_prev
        self.dx_prev = dx_hat
        cutoff = self.min_cutoff + self.beta * abs(dx_hat)
        a = self._alpha(cutoff, dt)
        x_hat = a * x + (1.0 - a) * self.x_prev
        self.x_prev = x_hat
        return x_hat


class UInputStylus:
    def __init__(self, name=b"DBR-W10 M-Pencil 2"):
        self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(self.fd, UI_SET_KEYBIT, BTN_TOOL_PEN)
        fcntl.ioctl(self.fd, UI_SET_KEYBIT, BTN_TOOL_RUBBER)
        fcntl.ioctl(self.fd, UI_SET_KEYBIT, BTN_TOUCH)

        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_ABS)
        for code in (ABS_X, ABS_Y, ABS_PRESSURE, ABS_TILT_X, ABS_TILT_Y):
            fcntl.ioctl(self.fd, UI_SET_ABSBIT, code)

        fcntl.ioctl(self.fd, UI_SET_PROPBIT, INPUT_PROP_DIRECT)

        self._abs_setup(ABS_X, 0, ABS_X_MAX, 0, 0, ABS_RES)
        self._abs_setup(ABS_Y, 0, ABS_Y_MAX, 0, 0, ABS_RES)
        self._abs_setup(ABS_PRESSURE, 0, PRESSURE_MAX, 0, 0, 0)
        self._abs_setup(ABS_TILT_X, -TILT_MAX, TILT_MAX, 0, 0, TILT_RES)
        self._abs_setup(ABS_TILT_Y, -TILT_MAX, TILT_MAX, 0, 0, TILT_RES)

        setup = struct.pack(
            "<HHHH80sI",
            BUS_BLUETOOTH,
            HUAWEI_VID,
            PEN_PID,
            0x0001,
            name[:79],
            0,
        )
        fcntl.ioctl(self.fd, UI_DEV_SETUP, setup)
        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        self._buf = bytearray()

    def _abs_setup(self, code, mn, mx, fuzz, flat, res):
        # struct uinput_abs_setup { u16 code; u16 pad; struct input_absinfo { s32 val,min,max,fuzz,flat,res } }
        pkt = struct.pack("<HHiiiiii", code, 0, 0, mn, mx, fuzz, flat, res)
        fcntl.ioctl(self.fd, UI_ABS_SETUP, pkt)

    def emit(self, ev_type, code, value):
        self._buf.extend(struct.pack("<qqHHi", 0, 0, ev_type, code, int(value)))

    def flush(self):
        if self._buf:
            self._buf.extend(struct.pack("<qqHHi", 0, 0, EV_SYN, SYN_REPORT, 0))
            os.write(self.fd, self._buf)
            self._buf.clear()

    def close(self):
        try:
            fcntl.ioctl(self.fd, UI_DEV_DESTROY)
        except OSError:
            pass
        try:
            os.close(self.fd)
        except OSError:
            pass


def send_ilitek_cmd(cmd_str):
    try:
        with open(PROC_CMD, "w") as f:
            f.write(cmd_str + "\n")
        log("sent ILITEK cmd: %s" % cmd_str)
        return True
    except OSError as e:
        log("ILITEK cmd '%s' failed: %s" % (cmd_str, e))
        return False


def fit_peak_log3(arr):
    n = len(arr)
    mxi = 0
    mxv = arr[0]
    for i in range(1, n):
        v = arr[i]
        if v > mxv:
            mxv = v
            mxi = i

    # Fast robust baseline from far-away channels (sample every 2nd channel)
    far = [arr[i] for i in range(0, n, 2) if abs(i - mxi) > 4]
    if far:
        far.sort()
        base = far[len(far) >> 1]
    else:
        base = 0

    c = mxv - base
    if c <= 0:
        return float(mxi), 0

    if 0 < mxi < n - 1:
        l = arr[mxi - 1] - base
        r = arr[mxi + 1] - base
        if l >= 1 and r >= 1:
            ll = math.log(l)
            lc = math.log(c)
            lr = math.log(r)
            den = ll - 2.0 * lc + lr
            if den < -1e-6:
                d = 0.5 * (ll - lr) / den
                if d < -0.5:
                    d = -0.5
                elif d > 0.5:
                    d = 0.5
                return mxi + d, c

    # Edge fallback: 3-point weighted centroid
    lo = mxi - 1 if mxi > 0 else 0
    hi = mxi + 1 if mxi + 1 < n else n - 1
    sw = 0.0
    sx = 0.0
    for i in range(lo, hi + 1):
        w = arr[i] - base
        if w > 0:
            sw += w
            sx += w * i
    return (sx / sw if sw > 0.0 else float(mxi)), c


def decode_pen_frame(seg_bytes):
    seg = struct.unpack(">784H", seg_bytes)

    # Tip X: 6 spatial bands x 32 channels (0..191) -> max across bands per channel
    tip_x = [0] * 32
    for c in range(32):
        v = seg[c]
        v1 = seg[32 + c]
        if v1 > v: v = v1
        v2 = seg[64 + c]
        if v2 > v: v = v2
        v3 = seg[96 + c]
        if v3 > v: v = v3
        v4 = seg[128 + c]
        if v4 > v: v = v4
        v5 = seg[160 + c]
        if v5 > v: v = v5
        tip_x[c] = v

    # Tip Y: 4 spatial bands x 50 channels (384..583) -> max across bands per channel
    tip_y = [0] * 50
    for r in range(50):
        v = seg[384 + r]
        v1 = seg[434 + r]
        if v1 > v: v = v1
        v2 = seg[484 + r]
        if v2 > v: v = v2
        v3 = seg[534 + r]
        if v3 > v: v = v3
        tip_y[r] = v

    px, ax = fit_peak_log3(tip_x)
    py, ay = fit_peak_log3(tip_y)

    # Quick early exit if tip signal too weak
    if ax < LEAVE_AMP or ay < LEAVE_AMP:
        return px, py, ax, ay, 0, 0

    # Ring X (192..383) and Ring Y (584..783) for tilt estimation
    ring_x = [0] * 32
    for c in range(32):
        v = seg[192 + c]
        v1 = seg[224 + c]
        if v1 > v: v = v1
        v2 = seg[256 + c]
        if v2 > v: v = v2
        v3 = seg[288 + c]
        if v3 > v: v = v3
        v4 = seg[320 + c]
        if v4 > v: v = v4
        v5 = seg[352 + c]
        if v5 > v: v = v5
        ring_x[c] = v

    ring_y = [0] * 50
    for r in range(50):
        v = seg[584 + r]
        v1 = seg[634 + r]
        if v1 > v: v = v1
        v2 = seg[684 + r]
        if v2 > v: v = v2
        v3 = seg[734 + r]
        if v3 > v: v = v3
        ring_y[r] = v

    rx, arx = fit_peak_log3(ring_x)
    ry, ary = fit_peak_log3(ring_y)

    tilt_x = 0
    tilt_y = 0
    if arx >= 30 and ary >= 30:
        # Ring is ~1.6 channels above tip at horizontal tilt
        tilt_x = int(max(-TILT_MAX, min(TILT_MAX, (rx - px) / 1.6 * 60.0)))
        tilt_y = int(max(-TILT_MAX, min(TILT_MAX, (ry - py) / 1.6 * 60.0)))

    return px, py, ax, ay, tilt_x, tilt_y


class MPencilDaemon:
    def __init__(self):
        self.stop_evt = threading.Event()
        self.state_lock = threading.Lock()
        self.stylus = UInputStylus()

        self.bt_connected = False
        self.system_sleeping = False
        self._pre_sleep_cb = None
        self._post_wake_cb = None
        self._resync_freq_cb = None
        self._last_freq_resync_ts = 0.0
        self.pen_in_prox = False
        self.active_tool = BTN_TOOL_PEN
        self.eraser_mode = False

        self.x = 0
        self.y = 0
        self.tilt_x = 0
        self.tilt_y = 0
        self.pressure = 0
        self.touching = False
        self.last_pressure_ts = 0.0
        self.last_tap_ts = 0.0
        self._last_emitted = None
        self.display_transform = 0
        self._orient_proc = None

        # Low-latency OneEuroFilter tuned for 120-240Hz SPI + GIMP/Krita responsiveness
        self.fx = OneEuroFilter(min_cutoff=22.0, beta=0.035, d_cutoff=2.0)
        self.fy = OneEuroFilter(min_cutoff=22.0, beta=0.035, d_cutoff=2.0)
        self.ftx = OneEuroFilter(min_cutoff=8.0, beta=0.02, d_cutoff=1.5)
        self.fty = OneEuroFilter(min_cutoff=8.0, beta=0.02, d_cutoff=1.5)

    def _emit_leave_locked(self):
        if not self.pen_in_prox:
            return
        self.stylus.emit(EV_KEY, BTN_TOUCH, 0)
        self.stylus.emit(EV_ABS, ABS_PRESSURE, 0)
        self.stylus.emit(EV_KEY, self.active_tool, 0)
        self.stylus.flush()
        self.pen_in_prox = False
        self.touching = False
        self.pressure = 0
        self._last_emitted = None
        self.fx.reset()
        self.fy.reset()
        self.ftx.reset()
        self.fty.reset()

    def _emit_frame_locked(self):
        if not self.pen_in_prox:
            return
        want_tool = BTN_TOOL_RUBBER if self.eraser_mode else BTN_TOOL_PEN
        touch_val = 1 if self.touching else 0
        sig = (want_tool, self.x, self.y, self.pressure, self.tilt_x, self.tilt_y, touch_val)
        if sig == self._last_emitted:
            return
        if want_tool != self.active_tool:
            # Clean tool switch for libinput / Wayland tablet protocol
            self.stylus.emit(EV_KEY, BTN_TOUCH, 0)
            self.stylus.emit(EV_ABS, ABS_PRESSURE, 0)
            self.stylus.emit(EV_KEY, self.active_tool, 0)
            self.stylus.flush()
            self.active_tool = want_tool

        self.stylus.emit(EV_KEY, self.active_tool, 1)
        self.stylus.emit(EV_ABS, ABS_X, self.x)
        self.stylus.emit(EV_ABS, ABS_Y, self.y)
        self.stylus.emit(EV_ABS, ABS_PRESSURE, self.pressure)
        self.stylus.emit(EV_ABS, ABS_TILT_X, self.tilt_x)
        self.stylus.emit(EV_ABS, ABS_TILT_Y, self.tilt_y)
        self.stylus.emit(EV_KEY, BTN_TOUCH, touch_val)
        self.stylus.flush()
        self._last_emitted = sig

    def _check_pen_freq(self, tx1, tx2, now):
        if tx1 and tx2 and (tx1 != HPP_TARGET_TX1 or tx2 != HPP_TARGET_TX2):
            if now - self._last_freq_resync_ts >= HPP_FREQ_RESYNC_COOLDOWN_SEC:
                self._last_freq_resync_ts = now
                cb = self._resync_freq_cb
                if cb is not None:
                    cb(tx1, tx2)

    def on_ble_hid(self, val):
        now = time.monotonic()
        if len(val) >= 17 and val[0] == 0x55:
            # Bytes [1..2] report current pen TX1/TX2 frequencies; self-heal if drifted
            self._check_pen_freq(val[1], val[2], now)
            # 4 signed 16-bit pressure samples at offsets 3,5,7,9; use newest sample [3]
            p = struct.unpack_from("<4h", val, 3)[3]
            if p < 0:
                p = 0
            elif p > PRESSURE_MAX:
                p = PRESSURE_MAX
            touching = p >= TOUCH_MIN_PRESSURE
            with self.state_lock:
                self.last_pressure_ts = now
                edge = (touching != self.touching)
                self.pressure = p
                self.touching = touching
                # Emit immediately only on pen-down / pen-up edges; merge continuous
                # pressure updates into the synchronized SPI stream to eliminate
                # duplicate-XY event flooding in GTK/GIMP.
                if edge and self.pen_in_prox:
                    self._emit_frame_locked()
        elif len(val) >= 7 and val[0] == 0x58:
            # DevInfo report: [4]=HPP ver, [5]=TX1 freq, [6]=TX2 freq
            self._check_pen_freq(val[5], val[6], now)
        elif len(val) >= 5 and val[0] == 0x57:
            log("M-Pencil freq ack: [0x%02x,0x%02x] -> [0x%02x,0x%02x]" % (
                val[1], val[2], val[3], val[4]
            ))
        elif len(val) >= 4 and val[0] == 0x02 and val[3] == 0x6F:
            # Barrel double-tap sends KEY_F20 (0x6f) twice within ~15ms
            with self.state_lock:
                if now - self.last_tap_ts >= TAP_COALESCE_SEC:
                    self.last_tap_ts = now
                    self.eraser_mode = not self.eraser_mode
                    log("double-tap -> mode=%s" % ("ERASER" if self.eraser_mode else "PEN"))
                    if self.pen_in_prox:
                        self._emit_frame_locked()

    def _discover_pen_bluez(self, bus):
        """Dynamically locate Huawei M-Pencil device & GATT notify characteristics via BlueZ ObjectManager."""
        try:
            om = dbus.Interface(bus.get_object("org.bluez", "/"), "org.freedesktop.DBus.ObjectManager")
            objects = om.GetManagedObjects()
        except dbus.DBusException:
            return None, False, False, False, set(), set(), None

        override_mac = ENV_PEN_MAC.upper().replace("-", ":") if ENV_PEN_MAC else ""
        candidates = []
        for path, ifaces in objects.items():
            dev = ifaces.get("org.bluez.Device1")
            if not dev:
                continue
            addr = str(dev.get("Address", "")).upper()
            name = str(dev.get("Name", "") or dev.get("Alias", "")).lower()
            modalias = str(dev.get("Modalias", "")).lower()
            uuids = [str(u).lower() for u in dev.get("UUIDs", [])]
            paired = bool(dev.get("Paired", False))
            connected = bool(dev.get("Connected", False))
            resolved = bool(dev.get("ServicesResolved", False))

            if override_mac:
                matched = (addr == override_mac) or (str(path) == ENV_PEN_MAC)
            else:
                matched = (
                    any(u.startswith(UUID_VENDOR_SERVICE_PREFIX) for u in uuids)
                    or ("v12d1p10a5" in modalias)
                    or ("m-pencil" in name)
                )
            if matched:
                # Prefer connected, then paired, then resolved devices
                score = (4 if connected else 0) + (2 if paired else 0) + (1 if resolved else 0)
                candidates.append((score, str(path), paired, connected, resolved))

        if not candidates:
            return None, False, False, False, set(), set(), None

        candidates.sort(key=lambda x: x[0], reverse=True)
        _, dev_path, paired, connected, resolved = candidates[0]

        hid_services = set()
        vendor_services = set()
        prefix = dev_path + "/"
        for path, ifaces in objects.items():
            spath = str(path)
            if not spath.startswith(prefix):
                continue
            svc = ifaces.get("org.bluez.GattService1")
            if svc:
                suuid = str(svc.get("UUID", "")).lower()
                if suuid.startswith(UUID_HID_SERVICE_PREFIX):
                    hid_services.add(spath)
                elif suuid.startswith(UUID_VENDOR_SERVICE_PREFIX):
                    vendor_services.add(spath)

        hid_report_chars = set()
        keepalive_chars = set()
        vendor_write_char = None
        for path, ifaces in objects.items():
            cpath = str(path)
            if not cpath.startswith(prefix):
                continue
            chr_i = ifaces.get("org.bluez.GattCharacteristic1")
            if not chr_i:
                continue
            cuuid = str(chr_i.get("UUID", "")).lower()
            flags = [str(f).lower() for f in chr_i.get("Flags", [])]
            svc_path = str(chr_i.get("Service", ""))
            if (
                cuuid == UUID_VENDOR_WRITE_EXACT
                and ("write-without-response" in flags or "write" in flags)
                and (not vendor_services or svc_path in vendor_services)
            ):
                vendor_write_char = cpath
            if "notify" not in flags:
                continue
            if cuuid.startswith(UUID_HID_REPORT_PREFIX) and (not hid_services or svc_path in hid_services):
                hid_report_chars.add(cpath)
            elif cuuid.startswith(UUID_VENDOR_KEEPALIVE_PREFIX) and (not vendor_services or svc_path in vendor_services):
                keepalive_chars.add(cpath)

        return dev_path, paired, connected, resolved, hid_report_chars, keepalive_chars, vendor_write_char

    def _pen_trusted(self, bus, dev_path):
        try:
            props = dbus.Interface(bus.get_object("org.bluez", dev_path), "org.freedesktop.DBus.Properties")
            return bool(props.Get("org.bluez.Device1", "Trusted"))
        except dbus.DBusException:
            return True  # unknown -> assume trusted (no blind connect spam)

    def ble_worker(self):
        DBusGMainLoop(set_as_default=True)
        bus = dbus.SystemBus()
        subscribed = set()
        active_dev_path = [None]
        active_dev_paired = [False]
        hid_report_paths = [set()]
        vendor_write_path = [None]
        hpp_inited = [False]
        hpp_queue = deque()
        hpp_timer_id = [0]

        poll_tick = [0]
        inhibit_fd = [None]
        reconnect_timer_id = [0]
        reconnect_idx = [0]
        reconnect_limit = [len(RECONNECT_BACKOFF_SECS)]
        passive_wait_logged = [False]
        connect_in_flight = [False]
        pending_wake_reconnect = [False]
        wake_grace_until = [0.0]
        last_screen_off = [is_screen_off()]
        init_seq, init_attached = read_charger_status()
        last_attach_seq = [init_seq]
        last_pen_attached = [init_attached]

        def clear_hpp_queue():
            hpp_queue.clear()
            if hpp_timer_id[0]:
                GLib.source_remove(hpp_timer_id[0])
                hpp_timer_id[0] = 0

        def write_hpp_cmd_now(payload, timeout=1.5):
            vw = vendor_write_path[0]
            if not vw:
                return False
            try:
                ch = dbus.Interface(bus.get_object("org.bluez", vw), "org.bluez.GattCharacteristic1")
                ch.WriteValue(
                    dbus.Array([dbus.Byte(b) for b in payload], signature="y"),
                    {"type": dbus.String("command")},
                    timeout=timeout,
                )
                return True
            except dbus.DBusException as e:
                log("HPP3 write %s failed: %s" % (payload[:2].hex(), e))
                return False

        def pump_hpp_queue():
            hpp_timer_id[0] = 0
            if self.stop_evt.is_set() or self.system_sleeping or not self.bt_connected:
                hpp_queue.clear()
                return False
            if not hpp_queue:
                return False
            payload = hpp_queue.popleft()
            write_hpp_cmd_now(payload)
            if hpp_queue:
                hpp_timer_id[0] = GLib.timeout_add(HPP_WRITE_INTERVAL_MS, pump_hpp_queue)
            return False

        def enqueue_hpp_cmds(cmds, tag=None):
            if not vendor_write_path[0] or not self.bt_connected or self.system_sleeping:
                return
            for cmd in cmds:
                hpp_queue.append(cmd)
            if tag:
                log("HPP3 queued (%s, %d cmds)" % (tag, len(cmds)))
            if not hpp_timer_id[0]:
                hpp_timer_id[0] = GLib.timeout_add(30, pump_hpp_queue)

        def queue_hpp_init(reason, cur_screen_off, cur_attached):
            cmds = [
                build_mbb_timestamp_cmd(),
                MBB_CMD_SUPPORT_FEATURE,
                HPP_CMD_ATTACH_ATTACHED if cur_attached else HPP_CMD_ATTACH_DETACHED,
                HPP_CMD_BRIGHT_OFF if cur_screen_off else HPP_CMD_BRIGHT_ON,
                HPP_CMD_TP_PARAM_W358,
                HPP_CMD_SET_FREQ,
            ]
            enqueue_hpp_cmds(cmds, tag="%s/W358/freq=0x%02x,0x%02x" % (
                reason, HPP_TARGET_TX1, HPP_TARGET_TX2
            ))

        def queue_hpp_resync(tx1, tx2):
            if not self.bt_connected or self.system_sleeping or not vendor_write_path[0]:
                return False
            _, cur_attached = read_charger_status()
            cur_off = is_screen_off()
            log("M-Pencil freq mismatch (0x%02x,0x%02x != 0x%02x,0x%02x) -> auto re-syncing via 0xfe41" % (
                tx1, tx2, HPP_TARGET_TX1, HPP_TARGET_TX2
            ))
            cmds = []
            if not cur_attached:
                cmds.append(HPP_CMD_ATTACH_DETACHED)
            if not cur_off:
                cmds.append(HPP_CMD_BRIGHT_ON)
            cmds.append(HPP_CMD_TP_PARAM_W358)
            cmds.append(HPP_CMD_SET_FREQ)
            enqueue_hpp_cmds(cmds, tag="freq-resync")
            return False

        def acquire_sleep_inhibitor():
            if inhibit_fd[0] is not None:
                return
            try:
                mgr = dbus.Interface(
                    bus.get_object("org.freedesktop.login1", "/org/freedesktop/login1"),
                    "org.freedesktop.login1.Manager",
                )
                fd_obj = mgr.Inhibit(
                    "sleep",
                    "dbr-mpencil",
                    "Graceful M-Pencil BLE disconnect before suspend",
                    "delay",
                )
                inhibit_fd[0] = fd_obj.take()
            except Exception as e:
                log("sleep inhibitor unavailable: %s" % e)

        def release_sleep_inhibitor():
            fd = inhibit_fd[0]
            inhibit_fd[0] = None
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

        def cancel_reconnect():
            if reconnect_timer_id[0]:
                GLib.source_remove(reconnect_timer_id[0])
                reconnect_timer_id[0] = 0

        def reconnect_budget(reason):
            if LEGACY_ACTIVE_RECONNECT:
                return len(RECONNECT_BACKOFF_SECS)
            if reason in ACTIVE_CONNECT_REASONS:
                return 1
            dev_path = active_dev_path[0]
            if dev_path and not self._pen_trusted(bus, dev_path):
                return 1
            return 0

        def schedule_reconnect(reason, reset_backoff=False):
            if self.stop_evt.is_set() or self.system_sleeping or self.bt_connected:
                return
            if reset_backoff:
                budget = reconnect_budget(reason)
                if budget == 0:
                    if not passive_wait_logged[0]:
                        passive_wait_logged[0] = True
                        log("%s: M-Pencil is trusted -> waiting for BlueZ passive auto-connect "
                            "(tap the pen or attach it to the magnet to wake it)" % reason)
                    return
                reconnect_limit[0] = budget
                reconnect_idx[0] = 0
            if reconnect_idx[0] >= reconnect_limit[0]:
                return
            cancel_reconnect()
            delay_s = RECONNECT_BACKOFF_SECS[reconnect_idx[0]]
            reconnect_timer_id[0] = GLib.timeout_add(
                int(delay_s * 1000),
                attempt_reconnect,
                reason,
            )

        def attempt_reconnect(reason):
            reconnect_timer_id[0] = 0
            if self.stop_evt.is_set() or self.system_sleeping or self.bt_connected:
                return False
            if is_screen_off():
                pending_wake_reconnect[0] = True
                return False
            if connect_in_flight[0]:
                return False

            dev_path, paired, conn, _resolved, _hc, _kc, _vw = self._discover_pen_bluez(bus)
            if dev_path:
                active_dev_path[0] = dev_path
                active_dev_paired[0] = paired
            if not dev_path or not paired:
                return False
            if conn:
                try_subscribe(force=True)
                return False

            attempt_no = reconnect_idx[0] + 1
            reconnect_idx[0] = attempt_no
            connect_in_flight[0] = True
            log("auto-reconnect attempt %d/%d (%s): %s" % (
                attempt_no, reconnect_limit[0], reason, dev_path.rsplit("/", 1)[-1]
            ))

            def on_conn_ok():
                connect_in_flight[0] = False
                reconnect_idx[0] = 0
                pending_wake_reconnect[0] = False
                log("auto-reconnect succeeded (%s)" % reason)
                try_subscribe(force=True)

            def on_conn_err(err):
                connect_in_flight[0] = False
                err_s = str(err)
                if "AlreadyConnected" in err_s:
                    reconnect_idx[0] = 0
                    try_subscribe(force=True)
                    return
                if "InProgress" in err_s:
                    # BlueZ already has an active LE connect attempt in flight; wait politely
                    log("auto-reconnect already in progress (%s), backing off" % reason)
                    if (
                        LEGACY_ACTIVE_RECONNECT
                        and not self.bt_connected
                        and not self.system_sleeping
                        and not is_screen_off()
                        and reconnect_idx[0] < len(RECONNECT_BACKOFF_SECS)
                    ):
                        reconnect_timer_id[0] = GLib.timeout_add(
                            12000,
                            attempt_reconnect,
                            reason,
                        )
                    return
                log("auto-reconnect failed (%s): %s" % (reason, err_s[:160]))
                if reconnect_idx[0] >= reconnect_limit[0]:
                    log("auto-reconnect (%s): pen not reachable, stop active connect; "
                        "passive auto-connect stays armed" % reason)
                    return
                if not self.bt_connected and not self.system_sleeping and not is_screen_off():
                    schedule_reconnect(reason, reset_backoff=False)

            try:
                dev = dbus.Interface(bus.get_object("org.bluez", dev_path), "org.bluez.Device1")
                dev.Connect(
                    reply_handler=on_conn_ok,
                    error_handler=on_conn_err,
                    timeout=CONNECT_DBUS_TIMEOUT_SEC,
                )
            except dbus.DBusException as e:
                connect_in_flight[0] = False
                log("auto-reconnect D-Bus error (%s): %s" % (reason, e))
                schedule_reconnect(reason, reset_backoff=False)
            return False

        def handle_pre_sleep(source):
            self.system_sleeping = True
            cancel_reconnect()
            clear_hpp_queue()
            hpp_inited[0] = False
            pending_wake_reconnect[0] = False
            wake_grace_until[0] = 0.0
            with self.state_lock:
                self._emit_leave_locked()

            dev_path = active_dev_path[0]
            if self.bt_connected and dev_path:
                write_hpp_cmd_now(HPP_CMD_BRIGHT_OFF, timeout=0.6)
                send_ilitek_cmd("a6 00")
                try:
                    dev = dbus.Interface(bus.get_object("org.bluez", dev_path), "org.bluez.Device1")
                    dev.Disconnect(timeout=3.5)
                    log("pre-sleep (%s): disconnected M-Pencil cleanly" % source)
                except dbus.DBusException as e:
                    log("pre-sleep (%s): M-Pencil disconnect skipped/err: %s" % (source, e))
                self.bt_connected = False
                subscribed.clear()
            else:
                log("pre-sleep (%s): M-Pencil already disconnected" % source)
            if source == "PrepareForSleep":
                release_sleep_inhibitor()
            return False

        def handle_post_wake(source):
            self.system_sleeping = False
            acquire_sleep_inhibitor()
            wake_grace_until[0] = time.monotonic() + 8.0
            if is_screen_off():
                pending_wake_reconnect[0] = True
                log("post-wake (%s): screen still off, deferring reconnect" % source)
                return False
            pending_wake_reconnect[0] = False
            was_conn = self.bt_connected
            try_subscribe(force=True)
            if not self.bt_connected:
                # schedule_reconnect() logs its own decision (attempt / passive-wait, once)
                schedule_reconnect(source, reset_backoff=True)
            elif was_conn:
                # Only re-arm ILITEK & HPP3 if already connected (new conn already runs full init)
                send_ilitek_cmd("a6 01")
                _, cur_attached = read_charger_status()
                enqueue_hpp_cmds([
                    HPP_CMD_ATTACH_ATTACHED if cur_attached else HPP_CMD_ATTACH_DETACHED,
                    HPP_CMD_BRIGHT_ON,
                    HPP_CMD_SET_FREQ,
                ], tag="post-wake")
            return False

        def on_prepare_for_sleep(sleeping):
            if bool(sleeping):
                handle_pre_sleep("PrepareForSleep")
            else:
                handle_post_wake("PrepareForSleep")

        def try_subscribe(force=False):
            nonlocal subscribed
            poll_tick[0] += 1
            cur_screen_off = is_screen_off()
            woke_screen = last_screen_off[0] and (not cur_screen_off)
            went_screen_off = (not last_screen_off[0]) and cur_screen_off
            last_screen_off[0] = cur_screen_off

            cur_attach_seq, cur_pen_attached = read_charger_status()
            attach_changed = bool(cur_attach_seq) and (cur_attach_seq != last_attach_seq[0])
            attach_state_changed = (cur_pen_attached != last_pen_attached[0])
            if cur_attach_seq:
                last_attach_seq[0] = cur_attach_seq
            last_pen_attached[0] = cur_pen_attached

            if went_screen_off and self.bt_connected and not self.system_sleeping:
                enqueue_hpp_cmds([HPP_CMD_BRIGHT_OFF], tag="screen-off")

            if woke_screen and not self.system_sleeping:
                force = True

            if not force:
                if cur_screen_off or self.system_sleeping:
                    return not self.stop_evt.is_set()
                if attach_changed and not self.bt_connected:
                    schedule_reconnect("charger-attach", reset_backoff=True)
                if attach_state_changed and self.bt_connected and vendor_write_path[0]:
                    if cur_pen_attached:
                        enqueue_hpp_cmds([HPP_CMD_ATTACH_ATTACHED], tag="charger-attach")
                    else:
                        enqueue_hpp_cmds(
                            [HPP_CMD_ATTACH_DETACHED, HPP_CMD_BRIGHT_ON, HPP_CMD_SET_FREQ],
                            tag="charger-detach",
                        )
                if self.bt_connected and subscribed and hpp_inited[0] and (poll_tick[0] % 4 != 0):
                    return not self.stop_evt.is_set()

            dev_path, paired, conn, resolved, hid_chars, ka_chars, vw_char = self._discover_pen_bluez(bus)

            if dev_path != active_dev_path[0]:
                if dev_path:
                    log("discovered M-Pencil device: %s (paired=%s)" % (dev_path, paired))
                active_dev_path[0] = dev_path
                vendor_write_path[0] = None
                hpp_inited[0] = False
                clear_hpp_queue()
                subscribed.clear()
            active_dev_paired[0] = paired

            if hid_chars:
                hid_report_paths[0] = set(hid_chars)
            if vw_char:
                vendor_write_path[0] = vw_char

            was_conn = self.bt_connected
            self.bt_connected = bool(conn)
            sent_a6_now = False
            if conn and not was_conn:
                cancel_reconnect()
                reconnect_idx[0] = 0
                pending_wake_reconnect[0] = False
                passive_wait_logged[0] = False
                hpp_inited[0] = False
                log("M-Pencil connected (%s)" % dev_path)
                send_ilitek_cmd("a6 01")
                sent_a6_now = True
            elif not conn and was_conn:
                log("M-Pencil disconnected")
                hpp_inited[0] = False
                clear_hpp_queue()
                subscribed.clear()
                with self.state_lock:
                    self._emit_leave_locked()
                send_ilitek_cmd("a6 00")

            if conn and resolved:
                newly_notifying = False
                for p in sorted(hid_chars | ka_chars):
                    try:
                        obj = bus.get_object("org.bluez", p)
                        props = dbus.Interface(obj, "org.freedesktop.DBus.Properties")
                        is_notifying = bool(props.Get("org.bluez.GattCharacteristic1", "Notifying"))
                        if not is_notifying:
                            dbus.Interface(obj, "org.bluez.GattCharacteristic1").StartNotify()
                            log("BLE notify %s: %s" % ("restored" if p in subscribed else "active", p.rsplit("/", 1)[-1]))
                            newly_notifying = True
                        elif p not in subscribed:
                            log("BLE notify active: %s" % p.rsplit("/", 1)[-1])
                            newly_notifying = True
                        subscribed.add(p)
                    except dbus.DBusException as e:
                        subscribed.discard(p)
                        log("BLE notify retry %s: %s" % (p.rsplit("/", 1)[-1], e))
                if (newly_notifying or woke_screen) and not sent_a6_now:
                    send_ilitek_cmd("a6 01")
                if vendor_write_path[0]:
                    if not hpp_inited[0]:
                        hpp_inited[0] = True
                        queue_hpp_init("connect", cur_screen_off, cur_pen_attached)
                    elif woke_screen:
                        enqueue_hpp_cmds([
                            HPP_CMD_ATTACH_ATTACHED if cur_pen_attached else HPP_CMD_ATTACH_DETACHED,
                            HPP_CMD_BRIGHT_ON,
                            HPP_CMD_SET_FREQ,
                        ], tag="screen-wake")
                    elif attach_state_changed:
                        if cur_pen_attached:
                            enqueue_hpp_cmds([HPP_CMD_ATTACH_ATTACHED], tag="charger-attach")
                        elif not cur_screen_off:
                            enqueue_hpp_cmds(
                                [HPP_CMD_ATTACH_DETACHED, HPP_CMD_BRIGHT_ON, HPP_CMD_SET_FREQ],
                                tag="charger-detach",
                            )
            elif (not conn) and paired and (not cur_screen_off) and (not self.system_sleeping):
                if woke_screen or pending_wake_reconnect[0]:
                    pending_wake_reconnect[0] = False
                    schedule_reconnect("screen-wake", reset_backoff=True)
                elif was_conn and time.monotonic() <= wake_grace_until[0]:
                    schedule_reconnect("post-wake-disconnect", reset_backoff=True)
                elif attach_changed:
                    schedule_reconnect("charger-attach", reset_backoff=True)
            return not self.stop_evt.is_set()

        def on_props(iface, changed, inv, path=None):
            if path in hid_report_paths[0] and "Value" in changed:
                self.on_ble_hid(bytes(int(b) for b in changed["Value"]))
            elif iface == "org.bluez.Device1" and ("Connected" in changed or "ServicesResolved" in changed):
                try_subscribe(force=True)

        bus.add_signal_receiver(
            on_props,
            dbus_interface="org.freedesktop.DBus.Properties",
            signal_name="PropertiesChanged",
            path_keyword="path",
        )
        bus.add_signal_receiver(
            on_prepare_for_sleep,
            dbus_interface="org.freedesktop.login1.Manager",
            signal_name="PrepareForSleep",
        )

        self._pre_sleep_cb = lambda: GLib.idle_add(handle_pre_sleep, "SIGUSR1")
        self._post_wake_cb = lambda: GLib.idle_add(handle_post_wake, "SIGUSR2")
        self._resync_freq_cb = lambda t1, t2: GLib.idle_add(queue_hpp_resync, t1, t2)

        acquire_sleep_inhibitor()
        try_subscribe(force=True)
        if active_dev_paired[0] and (not self.bt_connected) and (not is_screen_off()):
            schedule_reconnect("startup", reset_backoff=True)

        loop = GLib.MainLoop()
        GLib.timeout_add(2000, try_subscribe)
        GLib.timeout_add(1000, lambda: (loop.quit(), False)[1] if self.stop_evt.is_set() else True)
        try:
            loop.run()
        finally:
            cancel_reconnect()
            clear_hpp_queue()
            release_sleep_inhibitor()

    def spi_worker(self):
        last_cnt = -1
        last_frame_ts = time.monotonic()
        miss_frames = 0
        no_pen_slot_streak = 0
        last_rearm_ts = 0.0
        last_bl_chk = 0.0
        screen_off = False
        was_screen_off = False
        frame_fd = None
        poller = None

        def close_frame_fd():
            nonlocal frame_fd, poller
            if frame_fd is not None:
                try:
                    os.close(frame_fd)
                except OSError:
                    pass
                frame_fd = None
                poller = None

        def ensure_frame_fd():
            nonlocal frame_fd, poller
            if frame_fd is not None:
                return True
            try:
                frame_fd = os.open(PROC_FRAME, os.O_RDONLY)
                poller = select.poll()
                poller.register(frame_fd, select.POLLIN)
                return True
            except OSError:
                frame_fd = None
                poller = None
                return False

        try:
            while not self.stop_evt.is_set():
                now_chk = time.monotonic()
                if now_chk - last_bl_chk >= 0.25:
                    last_bl_chk = now_chk
                    screen_off = is_screen_off()
                if screen_off or self.system_sleeping:
                    was_screen_off = True
                    if self.pen_in_prox:
                        with self.state_lock:
                            self._emit_leave_locked()
                    close_frame_fd()
                    time.sleep(0.35)
                    continue
                if was_screen_off:
                    was_screen_off = False
                    no_pen_slot_streak = 0
                if not self.bt_connected:
                    close_frame_fd()
                    time.sleep(0.25)
                    continue

                if not ensure_frame_fd():
                    time.sleep(0.05)
                    continue

                # Block in kernel dbr_pen_probe v5 wait_queue (<0.2ms IRQ wakeup, 0 polling sleep)
                ev = poller.poll(40)
                now = time.monotonic()

                # Check BLE pressure timeout even if no new SPI frame arrived
                with self.state_lock:
                    if self.pen_in_prox and self.touching and self.last_pressure_ts > 0:
                        if now - self.last_pressure_ts > PRESSURE_TIMEOUT_SEC:
                            self.pressure = 0
                            self.touching = False
                            self._emit_frame_locked()

                if not ev:
                    if self.pen_in_prox and (now - last_frame_ts) >= 0.15:
                        with self.state_lock:
                            self._emit_leave_locked()
                    continue

                try:
                    raw = os.pread(frame_fd, 4794, 0)
                except OSError:
                    close_frame_fd()
                    time.sleep(0.02)
                    continue

                if len(raw) < 4794:
                    continue

                cnt = struct.unpack_from("<I", raw, 0)[0]
                if cnt == last_cnt:
                    continue
                last_cnt = cnt
                last_frame_ts = now

                sub = raw[8]        # frame[4]: 0x0a touch, 0x0b/0x0c pen slot
                tail3 = raw[4780]   # frame[4776]: 0x3c active pen 240Hz, 0x78 idle 120Hz

                # Auto re-arm 0xA6 0x01 if ILITEK reverted to touch-only 0x0A mode
                if sub in (0x0B, 0x0C) or tail3 == 0x3C:
                    no_pen_slot_streak = 0
                else:
                    no_pen_slot_streak += 1
                    if no_pen_slot_streak >= 30 and (now - last_rearm_ts > 3.0):
                        last_rearm_ts = now
                        no_pen_slot_streak = 0
                        send_ilitek_cmd("a6 01")

                if sub == 0x0A or tail3 != 0x3C:
                    miss_frames += 1
                    if self.pen_in_prox and miss_frames >= LEAVE_MISS_FRAMES:
                        with self.state_lock:
                            self._emit_leave_locked()
                    continue

                px, py, ax, ay, tx, ty = decode_pen_frame(raw[9:1577])
                thresh = LEAVE_AMP if self.pen_in_prox else ENTER_AMP
                if ax < thresh or ay < thresh:
                    miss_frames += 1
                    if self.pen_in_prox and miss_frames >= LEAVE_MISS_FRAMES:
                        with self.state_lock:
                            self._emit_leave_locked()
                    continue

                miss_frames = 0
                # Transform native sensor (px: 0..31, py: 0..49) into current Mutter
                # logical display space across all 4 orientations (0/90/180/270 deg).
                # This avoids GNOME Mutter 50.1's portrait-panel integrated-tablet bug
                # (MR !4898) while guaranteeing 100% full-screen 1:1 accuracy.
                a = (px + 0.5) / 32.0   # 0 = OppCamera edge, 1 = Front-Camera edge
                b = (py + 0.5) / 50.0   # 0 = Power-Key edge, 1 = USB-C edge
                tr = self.display_transform
                if tr == 1:      # Portrait: Power=TOP, Camera=RIGHT, USB-C=BOTTOM
                    u, v = a, b
                    rt_x, rt_y = float(tx), float(ty)
                elif tr == 2:    # Landscape upside-down: Camera=BOTTOM, USB-C=LEFT
                    u, v = 1.0 - b, a
                    rt_x, rt_y = float(-ty), float(tx)
                elif tr == 3:    # Portrait: USB-C=TOP, Camera=LEFT, Power=BOTTOM
                    u, v = 1.0 - a, 1.0 - b
                    rt_x, rt_y = float(-tx), float(-ty)
                else:            # 0: Landscape normal: Camera=TOP, USB-C=RIGHT
                    u, v = b, 1.0 - a
                    rt_x, rt_y = float(ty), float(-tx)

                raw_x = u * ABS_X_MAX
                raw_y = v * ABS_Y_MAX
                fx = self.fx(raw_x, now)
                fy = self.fy(raw_y, now)
                ftx = self.ftx(rt_x, now)
                fty = self.fty(rt_y, now)

                ix = max(0, min(ABS_X_MAX, int(round(fx))))
                iy = max(0, min(ABS_Y_MAX, int(round(fy))))
                itx = max(-TILT_MAX, min(TILT_MAX, int(round(ftx))))
                ity = max(-TILT_MAX, min(TILT_MAX, int(round(fty))))

                with self.state_lock:
                    self.x = ix
                    self.y = iy
                    self.tilt_x = itx
                    self.tilt_y = ity
                    if not self.pen_in_prox:
                        self.pen_in_prox = True
                        self.active_tool = BTN_TOOL_RUBBER if self.eraser_mode else BTN_TOOL_PEN
                    self._emit_frame_locked()
        finally:
            close_frame_fd()

    def touch_watchdog_worker(self):
        """Auto-reload ILITEK IRAM firmware if DPMS screen blank/wake resets TDDI."""
        dpms_path = "/sys/class/drm/card0-DSI-1/dpms"
        last_cnt = -1
        frozen_since = None
        last_reload_ts = 0.0
        was_off = False

        while not self.stop_evt.is_set():
            time.sleep(0.4)
            try:
                with open(dpms_path, "r") as f:
                    dpms = f.read().strip()
            except OSError:
                dpms = "On"

            if dpms != "On" or is_screen_off():
                was_off = True
                frozen_since = None
                time.sleep(0.6)
                continue

            try:
                with open(PROC_FRAME, "rb") as f:
                    b = f.read(4)
                if len(b) < 4:
                    continue
                cnt = struct.unpack_from("<I", b, 0)[0]
            except OSError:
                continue

            now = time.monotonic()
            if was_off:
                was_off = False
                last_cnt = cnt
                frozen_since = now
                continue

            if cnt != last_cnt:
                last_cnt = cnt
                frozen_since = None
            else:
                if frozen_since is None:
                    frozen_since = now
                elif (now - frozen_since) >= 1.2 and (now - last_reload_ts) >= 5.0:
                    last_reload_ts = now
                    frozen_since = None
                    log("screen ON but ILITEK frozen (cnt=%d), auto-reloading FW" % cnt)
                    send_ilitek_cmd("reload")
                    if self.bt_connected:
                        time.sleep(0.15)
                        send_ilitek_cmd("a6 01")

    def display_transform_worker(self):
        """Event-driven watcher for GNOME Mutter DSI-1 logical transform (0/1/2/3)."""
        watcher_code = (
            "import ctypes, signal, sys\n"
            "from gi.repository import Gio, GLib\n"
            "signal.signal(signal.SIGUSR1, signal.SIG_IGN)\n"
            "signal.signal(signal.SIGUSR2, signal.SIG_IGN)\n"
            "try:\n"
            "    ctypes.CDLL('libc.so.6').prctl(1, signal.SIGTERM)\n"
            "except Exception:\n"
            "    pass\n"
            "bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)\n"
            "last = [None]\n"
            "def query(*_a):\n"
            "    try:\n"
            "        res = bus.call_sync(\n"
            "            'org.gnome.Mutter.DisplayConfig',\n"
            "            '/org/gnome/Mutter/DisplayConfig',\n"
            "            'org.gnome.Mutter.DisplayConfig',\n"
            "            'GetCurrentState', None, None,\n"
            "            Gio.DBusCallFlags.NONE, 2000, None)\n"
            "        _ser, _mons, logical, _props = res.unpack()\n"
            "        for lm in logical:\n"
            "            _x, _y, _sc, tr, primary, mons, _mp = lm\n"
            "            if any(m[0] == 'DSI-1' for m in mons) or primary:\n"
            "                tr = int(tr)\n"
            "                if tr != last[0]:\n"
            "                    last[0] = tr\n"
            "                    print(tr, flush=True)\n"
            "                return\n"
            "    except Exception:\n"
            "        pass\n"
            "bus.signal_subscribe(\n"
            "    'org.gnome.Mutter.DisplayConfig',\n"
            "    'org.gnome.Mutter.DisplayConfig',\n"
            "    'MonitorsChanged',\n"
            "    '/org/gnome/Mutter/DisplayConfig',\n"
            "    None, Gio.DBusSignalFlags.NONE, query)\n"
            "def init_poll():\n"
            "    query()\n"
            "    return last[0] is None\n"
            "if init_poll():\n"
            "    GLib.timeout_add(1500, init_poll)\n"
            "GLib.MainLoop().run()\n"
        )

        while not self.stop_evt.is_set():
            buses = []
            for path in sorted(glob.glob("/run/user/*/bus")):
                try:
                    uid = int(path.split("/")[3])
                    buses.append((uid, path))
                except (IndexError, ValueError):
                    continue
            # Prefer logged-in user session (uid >= 1000) over greeter
            buses.sort(key=lambda x: (0 if x[0] >= 1000 else 1, x[0]))
            if not buses:
                time.sleep(2.0)
                continue

            uid, bus_path = buses[0]
            try:
                pw = pwd.getpwuid(uid)
            except KeyError:
                time.sleep(2.0)
                continue

            env = {
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "HOME": pw.pw_dir,
                "XDG_RUNTIME_DIR": "/run/user/%d" % uid,
                "DBUS_SESSION_BUS_ADDRESS": "unix:path=%s" % bus_path,
            }
            proc = None
            try:
                proc = subprocess.Popen(
                    [sys.executable, "-u", "-c", watcher_code],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    user=uid,
                    group=pw.pw_gid,
                    env=env,
                )
                self._orient_proc = proc
                for line in proc.stdout:
                    if self.stop_evt.is_set():
                        break
                    s = line.strip()
                    if s in ("0", "1", "2", "3"):
                        tr = int(s)
                        if tr != self.display_transform:
                            with self.state_lock:
                                self.display_transform = tr
                                self.fx.reset()
                                self.fy.reset()
                                self.ftx.reset()
                                self.fty.reset()
                        log("display transform -> %d" % tr)
            except Exception as e:
                log("display transform watcher retry: %s" % e)
            finally:
                self._orient_proc = None
                if proc is not None:
                    try:
                        proc.terminate()
                        proc.wait(timeout=1.0)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
            if not self.stop_evt.is_set():
                time.sleep(2.0)

    def run(self):
        bt_t = threading.Thread(target=self.ble_worker, daemon=True)
        bt_t.start()
        wd_t = threading.Thread(target=self.touch_watchdog_worker, daemon=True)
        wd_t.start()
        or_t = threading.Thread(target=self.display_transform_worker, daemon=True)
        or_t.start()
        log("daemon started (uinput: DBR-W10 M-Pencil 2)")
        try:
            self.spi_worker()
        finally:
            self.stop_evt.set()
            proc = self._orient_proc
            if proc is not None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            with self.state_lock:
                self._emit_leave_locked()
            self.stylus.close()
            log("daemon stopped")


def main():
    d = MPencilDaemon()

    def _sig(_s, _f):
        d.stop_evt.set()

    def _sig_usr1(_s, _f):
        cb = d._pre_sleep_cb
        if cb is not None:
            cb()

    def _sig_usr2(_s, _f):
        cb = d._post_wake_cb
        if cb is not None:
            cb()

    signal.signal(signal.SIGINT, _sig)
    signal.signal(signal.SIGTERM, _sig)
    signal.signal(signal.SIGUSR1, _sig_usr1)
    signal.signal(signal.SIGUSR2, _sig_usr2)
    d.run()


if __name__ == "__main__":
    main()
