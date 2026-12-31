#!/usr/bin/env python3
"""
Huawei MatePad 11 2023 (DBR-W10) CPS8601 M-Pencil Wireless Charger Daemon

Hardware (verified from stock DBR-W10 DTBO & HarmonyOS kernel):
  - I2C bus 3, addr 0x41 (CPS8601, chip_id=0x8601, 16-bit BE reg addr, 16-bit LE data)
  - TLMM (gpiochip3) GPIO 50: gpio_tx_sppwr_en (1 = 5V boost ON, ~5.05V)
  - TLMM (gpiochip3) GPIO 92: gpio_lowpower (1 = normal awake, 0 = sleep)
  - TLMM (gpiochip3) GPIO 129: gpio_int (IRQ)
  - PM8150B (gpiochip1) GPIO 0 (pm8150b_gpio1): gpio_rx_online

Operation:
  - IDLE: 5V boost OFF (0 mW). Every 3.5s, briefly powers CPS8601 for 300ms
    to run its factory-calibrated Q-factor pen detection (IRQ bit 9 = 0x0200).
  - CHARGING: Initializes stock DBR-W10 TX parameters (800mA OCP, 9V OVP,
    FOD 2500/5, 120-145kHz), enables Qi TX, performs Huawei proprietary
    ASK/FSK handshake (0x3b 0x8866, 0x05 version, 0x43 charge state, ACK),
    and monitors Vin/Vrect/Iin/Temp/EPT with strict safety cutoffs.
  - FULL_COOLDOWN: Cuts TX & 5V boost when pen reports charge complete;
    re-arms automatically when pen is detached or after cooldown if BT battery drops.
"""

import ctypes
import fcntl
import logging
import os
import signal
import subprocess
import sys
import threading
import time

I2C_BUS = "/dev/i2c-3"
CPS_ADDR = 0x41
GPIOCHIP_TLMM = "gpiochip3"
GPIO_BOOST_EN = 50
GPIO_LOWPOWER = 92

I2C_RDWR = 0x0707
I2C_M_RD = 0x0001

# CPS8601 registers (decoded from stock DBR-W10 wireless_cps8601_tx / qi)
REG_CHIP_ID = 0x0000       # u16 LE -> 0x8601
REG_MTP_VER = 0x0002       # u16 LE -> 0x0107
REG_OP_MODE = 0x0004       # u8: 1=standby/Q-detect, 2=TX
REG_TX_IRQ_EN = 0x0005     # u16 LE
REG_TX_IRQ = 0x0007        # u16 LE
REG_TX_IRQ_CLR = 0x0009    # u16 LE
REG_TX_CMD = 0x000B        # u16 LE bitmask
REG_Q_CNT = 0x0010         # u8
REG_Q_WID = 0x0011         # u16 LE
REG_TX_FUNC = 0x001B       # u8 (init 0x50)
REG_PING_INTERVAL = 0x001C # u16 LE (ms)
REG_TX_DUTY = 0x001E       # u16 LE (val / 10 = %)
REG_MIN_FOP = 0x0020       # u16 LE (kHz * 10)
REG_MAX_FOP = 0x0022       # u16 LE (kHz * 10)
REG_PING_FREQ = 0x0024     # u16 LE (kHz * 10)
REG_PING_OCP = 0x0026      # u16 LE (mA)
REG_TX_OCP = 0x0028        # u16 LE (mA)
REG_TX_OVP = 0x002A        # u16 LE (mV)
REG_PLOSS_CNT = 0x002E     # u8
REG_PLOSS_TH0 = 0x002F     # u16 LE
REG_TX_FOP = 0x0032        # u16 LE (kHz * 10)
REG_TX_VIN = 0x0034        # u16 LE (mV)
REG_TX_VRECT = 0x0036      # u16 LE (mV)
REG_TX_IIN = 0x0038        # u16 LE (mA)
REG_TX_TEMP = 0x003A       # u8 (deg C)
REG_EPT_TYPE = 0x003B      # u8
REG_EPT_SRC = 0x003E       # u16 LE
REG_ASK_PKT = 0x0040       # 6 bytes
REG_FSK_HDR = 0x0049       # u8
REG_FSK_CMD = 0x004A       # u8
REG_FSK_DATA = 0x004B      # up to 4 bytes

# TX_CMD (0x000B) bits
CMD_LOWPOWER = 0x0001      # bit 0
CMD_START_TX = 0x0002      # bit 1
CMD_STOP_TX = 0x0008       # bit 3
CMD_SEND_FSK = 0x0010      # bit 4
CMD_CHIP_RST = 0x0020      # bit 5

# TX_IRQ (0x0007) bits
IRQ_RX_CONN = 0x0002       # bit 1
IRQ_ASK_SS = 0x0004        # bit 2
IRQ_ASK_ID = 0x0008        # bit 3
IRQ_ASK_CFG = 0x0010       # bit 4
IRQ_ASK_PP = 0x0020        # bit 5 (proprietary ASK packet)
IRQ_EPT = 0x0040           # bit 6
IRQ_CEP_TO = 0x0080        # bit 7
IRQ_Q_ONLINE = 0x0200      # bit 9 (Q-detect pen attached)
IRQ_Q_OFFLINE = 0x0400     # bit 10 (Q-detect pen removed)
IRQ_PING_TO = 0x0800       # bit 11

# Huawei Qi FSK header table (verified from stock kernel @ 0x2244fde)
FSK_HEADERS = (0x00, 0x1F, 0x2F, 0x3F, 0x4F, 0x5F)
FSK_HDR_ACK = 0x1E
QI_CMD_ACK = 0xFF
QI_CMD_GET_TX_VER = 0x05
QI_CMD_SET_TX_VIN = 0x0A
QI_CMD_RX_EVT = 0x1A
QI_CMD_GET_TX_ID = 0x3B
QI_CMD_GET_TX_CAP = 0x41
QI_CMD_CHRG_STATE = 0x43
QI_CMD_BT_MAC1 = 0x52
QI_CMD_BT_MAC2 = 0x53
QI_CMD_BT_MODEL = 0x54
QI_CMD_RX_PMAX = 0x55
QI_HANDSHAKE_ID = b"\x88\x66"

# Safety & timing thresholds
MAX_TEMP_C = 55
MIN_VIN_MV = 4200
MAX_VIN_MV = 6500
IDLE_POLL_ACTIVE_S = 0.65   # Fast ~0.7s magnetic attach detection while screen is ON
IDLE_POLL_SLEEP_S = 4.0     # Ultra-low power polling while screen is OFF
BL_POWER_PATH = "/sys/class/backlight/rt4539-backlight/bl_power"
Q_DETECT_WAIT_S = 0.20
PING_TIMEOUT_S = 12.0
LOW_IIN_MA = 35
LOW_IIN_TIMEOUT_S = 8.0
FULL_COOLDOWN_S = 1800.0
STATUS_DIR = "/run/dbr-pen-charger"
STATUS_PATH = "/run/dbr-pen-charger/status"
LEGACY_STATUS_PATH = "/run/dbr-pen-charger.status"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("dbr-pen-charger")


class i2c_msg(ctypes.Structure):
    _fields_ = [
        ("addr", ctypes.c_uint16),
        ("flags", ctypes.c_uint16),
        ("len", ctypes.c_uint16),
        ("buf", ctypes.POINTER(ctypes.c_uint8)),
    ]


class i2c_rdwr_ioctl_data(ctypes.Structure):
    _fields_ = [
        ("msgs", ctypes.POINTER(i2c_msg)),
        ("nmsgs", ctypes.c_uint32),
    ]


class CPS8601:
    def __init__(self):
        self.gpio_proc = None
        self.i2c_fd = None
        self.chip_info = b"\x01\x86\x07\x01"
        self.powered = False

    def power_on(self):
        if self.powered:
            return
        self.gpio_proc = subprocess.Popen(
            [
                "gpioset",
                "-c",
                GPIOCHIP_TLMM,
                f"{GPIO_BOOST_EN}=1",
                f"{GPIO_LOWPOWER}=1",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.powered = True
        time.sleep(0.08)
        self.i2c_fd = os.open(I2C_BUS, os.O_RDWR)

    def power_off(self):
        if self.i2c_fd is not None:
            try:
                os.close(self.i2c_fd)
            except OSError:
                pass
            self.i2c_fd = None
        if self.gpio_proc is not None:
            try:
                self.gpio_proc.terminate()
                self.gpio_proc.wait(timeout=2.0)
            except Exception:
                try:
                    self.gpio_proc.kill()
                except Exception:
                    pass
            self.gpio_proc = None
        # Ensure lines return explicitly low
        try:
            subprocess.run(
                [
                    "gpioset",
                    "-t",
                    "0",
                    "-c",
                    GPIOCHIP_TLMM,
                    f"{GPIO_BOOST_EN}=0",
                    f"{GPIO_LOWPOWER}=0",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2.0,
            )
        except Exception:
            pass
        self.powered = False

    def rd(self, reg, n):
        last_err = None
        for _ in range(3):
            try:
                w = (ctypes.c_uint8 * 2)(reg >> 8, reg & 0xFF)
                r = (ctypes.c_uint8 * n)()
                msgs = (i2c_msg * 2)(
                    i2c_msg(CPS_ADDR, 0, 2, w),
                    i2c_msg(CPS_ADDR, I2C_M_RD, n, r),
                )
                fcntl.ioctl(self.i2c_fd, I2C_RDWR, i2c_rdwr_ioctl_data(msgs, 2))
                return bytes(r)
            except OSError as e:
                last_err = e
                time.sleep(0.01)
        raise last_err

    def rd8(self, reg):
        return self.rd(reg, 1)[0]

    def rd16(self, reg):
        return int.from_bytes(self.rd(reg, 2), "little")

    def wr_blk(self, reg, data):
        buf = bytes([reg >> 8, reg & 0xFF]) + bytes(data)
        last_err = None
        for _ in range(3):
            try:
                w = (ctypes.c_uint8 * len(buf))(*buf)
                msgs = (i2c_msg * 1)(i2c_msg(CPS_ADDR, 0, len(buf), w))
                fcntl.ioctl(self.i2c_fd, I2C_RDWR, i2c_rdwr_ioctl_data(msgs, 1))
                return
            except OSError as e:
                last_err = e
                time.sleep(0.01)
        raise last_err

    def wr8(self, reg, val):
        self.wr_blk(reg, bytes([val & 0xFF]))

    def wr16(self, reg, val):
        self.wr_blk(reg, int(val & 0xFFFF).to_bytes(2, "little"))

    def wr16_mask(self, reg, mask, shift, val):
        old = self.rd16(reg)
        new = (old & ~mask) | ((val << shift) & mask)
        self.wr16(reg, new)

    def check_chip(self):
        info = self.rd(REG_CHIP_ID, 4)
        chip_id = int.from_bytes(info[0:2], "little")
        mtp_ver = int.from_bytes(info[2:4], "little")
        if chip_id != 0x8601:
            raise RuntimeError(f"unexpected chip_id=0x{chip_id:04x}")
        self.chip_info = info
        return chip_id, mtp_ver

    def init_tx_params(self):
        self.wr16(REG_TX_IRQ_CLR, 0xFFFF)
        self.wr16(REG_TX_CMD, 0x0000)     # clear CMD_LOWPOWER before TX init
        self.wr16(REG_TX_OCP, 800)        # 800 mA
        self.wr16(REG_TX_OVP, 9000)       # 9000 mV
        self.wr16(REG_TX_IRQ_EN, 0xFFFF)
        self.wr16(REG_PING_OCP, 800)      # 800 mA
        self.wr16(REG_PLOSS_TH0, 2500)    # DTBO tx_ploss_th0
        self.wr8(REG_PLOSS_CNT, 5)        # DTBO tx_ploss_cnt
        self.wr16(REG_PING_FREQ, 1350)    # 135.0 kHz
        self.wr16(REG_MIN_FOP, 1200)      # 120.0 kHz (DTBO)
        self.wr16(REG_MAX_FOP, 1450)      # 145.0 kHz (DTBO)
        self.wr16(REG_PING_INTERVAL, 120) # 120 ms
        self.wr8(REG_TX_FUNC, 0x50)       # stock init value

    def start_tx(self):
        self.wr16_mask(REG_TX_CMD, CMD_START_TX, 1, 1)

    def stop_tx(self):
        try:
            if self.powered and self.i2c_fd is not None:
                self.wr16_mask(REG_TX_CMD, CMD_STOP_TX, 3, 1)
                time.sleep(0.03)
        except Exception:
            pass

    def send_fsk(self, cmd, data=b""):
        if len(data) > 4:
            return
        hdr = FSK_HDR_ACK if cmd == QI_CMD_ACK else FSK_HEADERS[len(data) + 1]
        self.wr8(REG_FSK_HDR, hdr)
        self.wr8(REG_FSK_CMD, cmd)
        if data:
            self.wr_blk(REG_FSK_DATA, data)
        self.wr16_mask(REG_TX_CMD, CMD_SEND_FSK, 4, 1)


def is_screen_on():
    try:
        with open(BL_POWER_PATH, "r") as f:
            return f.read().strip() == "0"
    except OSError:
        return True


def write_status(**fields):
    try:
        os.makedirs(STATUS_DIR, mode=0o755, exist_ok=True)
        payload = "".join(f"{k}={v}\n" for k, v in fields.items())
        for target in (STATUS_PATH, LEGACY_STATUS_PATH):
            tmp = target + ".tmp"
            with open(tmp, "w") as f:
                f.write(payload)
            os.chmod(tmp, 0o644)
            os.replace(tmp, target)
    except OSError:
        pass


class PenChargerDaemon:
    def __init__(self):
        self.cps = CPS8601()
        self.running = True
        self.sleeping = threading.Event()
        self.sleep_quiesced = threading.Event()
        self.sleep_quiesced.set()
        self.state = "IDLE"
        self.full_until = 0.0
        self.waiting_detach = False
        self.pen_was_detached = True
        self.attach_seq = 0
        self.full_seq = 0
        self.bt_mac = None
        self._inhibit_fd = None
        self._inhibit_lock = threading.Lock()
        self._sleep_loop = None
        # Restore previous monotonic seqs across daemon restarts so UI never misses next attach
        try:
            with open(STATUS_PATH, "r") as f:
                for line in f:
                    if line.startswith("attach_seq="):
                        self.attach_seq = max(self.attach_seq, int(line.split("=", 1)[1].strip()))
                    elif line.startswith("full_seq="):
                        self.full_seq = max(self.full_seq, int(line.split("=", 1)[1].strip()))
        except Exception:
            pass

    def _start_sleep_inhibitor(self):
        """Hold a systemd-logind delay sleep inhibitor so CPS8601 Qi TX & 5V Boost
        ALWAYS stop cleanly before s2idle freezes userspace."""
        def worker():
            try:
                import gi
                gi.require_version("Gio", "2.0")
                from gi.repository import Gio, GLib
            except Exception as e:
                log.warning("PrepareForSleep inhibitor unavailable: %s", e)
                return

            try:
                bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
            except Exception as e:
                log.warning("System D-Bus connect failed: %s", e)
                return

            def take_inhibit(retries_left=5):
                with self._inhibit_lock:
                    if self._inhibit_fd is not None:
                        return False
                    try:
                        res, fd_list = bus.call_with_unix_fd_list_sync(
                            "org.freedesktop.login1",
                            "/org/freedesktop/login1",
                            "org.freedesktop.login1.Manager",
                            "Inhibit",
                            GLib.Variant("(ssss)", (
                                "sleep",
                                "dbr-pen-charger",
                                "Cut CPS8601 Qi TX & 5V boost before sleep",
                                "delay",
                            )),
                            GLib.VariantType.new("(h)"),
                            Gio.DBusCallFlags.NONE,
                            3000,
                            None,
                            None,
                        )
                        idx = res.unpack()[0]
                        self._inhibit_fd = fd_list.steal_fds()[idx]
                        log.info("Acquired logind sleep delay inhibitor (fd=%d)", self._inhibit_fd)
                    except Exception as e:
                        if retries_left > 0 and "OperationInProgress" in str(e):
                            log.info("logind sleep transition still finishing; retrying inhibitor in 2s (%d left)", retries_left)
                            GLib.timeout_add_seconds(2, lambda: take_inhibit(retries_left - 1))
                        else:
                            log.warning("Failed to acquire sleep inhibitor: %s", e)
                return False

            def release_inhibit():
                with self._inhibit_lock:
                    if self._inhibit_fd is not None:
                        try:
                            os.close(self._inhibit_fd)
                        except OSError:
                            pass
                        log.info("Released logind sleep delay inhibitor")
                        self._inhibit_fd = None

            def on_prepare_for_sleep(_conn, _sender, _path, _iface, _sig, params):
                going_to_sleep = bool(params.unpack()[0])
                if going_to_sleep:
                    log.info("PrepareForSleep(true): quiescing CPS8601 TX & 5V boost...")
                    self.sleeping.set()
                    if not self.sleep_quiesced.wait(timeout=3.5):
                        log.warning("Quiesce wait timed out; forcing CPS8601 power_off")
                        try:
                            self.cps.stop_tx()
                            self.cps.power_off()
                        except Exception:
                            pass
                    release_inhibit()
                else:
                    log.info("PrepareForSleep(false): resuming pen charger after wake")
                    self.sleeping.clear()
                    take_inhibit()

            bus.signal_subscribe(
                "org.freedesktop.login1",
                "org.freedesktop.login1.Manager",
                "PrepareForSleep",
                "/org/freedesktop/login1",
                None,
                Gio.DBusSignalFlags.NONE,
                on_prepare_for_sleep,
            )
            take_inhibit()
            loop = GLib.MainLoop()
            self._sleep_loop = loop
            try:
                loop.run()
            finally:
                release_inhibit()

        t = threading.Thread(target=worker, name="logind-sleep-guard", daemon=True)
        t.start()

    def stop(self, *_):
        self.running = False
        if self._sleep_loop is not None:
            try:
                self._sleep_loop.quit()
            except Exception:
                pass

    def handle_ask(self, pkt):
        hdr, cmd = pkt[0], pkt[1]
        log.info("ASK pkt: %s", pkt.hex())
        if hdr == 0x18:
            if cmd == QI_CMD_GET_TX_VER:
                self.cps.send_fsk(cmd, self.cps.chip_info)
                log.info("FSK -> TX_VER %s", self.cps.chip_info.hex())
            elif cmd == QI_CMD_GET_TX_CAP:
                # 5V 5W aux capability (type=0x01, vout=5V, iout=1000mA, reserved=0)
                cap = bytes([0x01, 0x32, 0x0A, 0x00])
                self.cps.send_fsk(cmd, cap)
                log.info("FSK -> TX_CAP %s", cap.hex())
            else:
                self.cps.send_fsk(QI_CMD_ACK)
            return "OK"

        if hdr == 0x28:
            self.cps.send_fsk(QI_CMD_ACK)
            if cmd == QI_CMD_CHRG_STATE:
                state_byte = pkt[2]
                log.info("Pen charge state=0x%02x", state_byte)
                if state_byte & 0x02:
                    log.info("Pen reported CHARGE COMPLETE (0x43)")
                    return "CHARGE_DONE"
            return "OK"

        if hdr == 0x38:
            if cmd == QI_CMD_GET_TX_ID and pkt[2:4] == QI_HANDSHAKE_ID:
                self.cps.send_fsk(cmd, pkt[2:4])
                log.info("FSK -> Huawei handshake 0x8866 OK!")
                return "HANDSHAKE"
            self.cps.send_fsk(QI_CMD_ACK)
            return "OK"

        if hdr == 0x58:
            self.cps.send_fsk(QI_CMD_ACK)
            if cmd == QI_CMD_BT_MAC1:
                log.info("Pen BT MAC1: %s", pkt[2:6].hex())
            elif cmd == QI_CMD_BT_MAC2:
                log.info("Pen BT MAC2: %s", pkt[2:6].hex())
            elif cmd == QI_CMD_BT_MODEL:
                log.info("Pen Model: %s", pkt[2:6].hex())
            return "OK"

        if hdr == 0x48:
            self.cps.send_fsk(QI_CMD_ACK)
        return "OK"

    def probe_pen_attached(self):
        """Power CPS8601 briefly (~450ms), trigger Q-detect (CMD_LOWPOWER), and check IRQ_Q_ONLINE."""
        try:
            self.cps.power_on()
            self.cps.check_chip()
            self.cps.wr16(REG_TX_IRQ_CLR, 0xFFFF)
            self.cps.wr16(REG_TX_IRQ_EN, 0xFFFF)
            self.cps.wr16_mask(REG_TX_CMD, CMD_LOWPOWER, 0, 1)
            # CPS8601 sleeps I2C (ENXIO) while sampling Q-factor (~160-220ms);
            # if a pen is present, it wakes I2C automatically and sets IRQ_Q_ONLINE (0x0200).
            time.sleep(0.16)
            t_end = time.monotonic() + 0.30
            while time.monotonic() < t_end and self.running and not self.sleeping.is_set():
                try:
                    irq = self.cps.rd16(REG_TX_IRQ)
                    if irq & IRQ_Q_ONLINE:
                        return True
                    if irq & IRQ_Q_OFFLINE:
                        return False
                except OSError:
                    pass
                time.sleep(0.025)
            return False
        except Exception as e:
            log.warning("Q-detect probe error: %s", e)
            return False

    def run_charge_session(self):
        """CPS8601 is already powered on with pen detected; run Qi TX until done/removed."""
        self.state = "CHARGING"
        try:
            chip_id, mtp_ver = self.cps.check_chip()
            self.cps.init_tx_params()
            self.cps.start_tx()
            log.info(
                "TX started (CPS8601 0x%04x MTP 0x%04x)", chip_id, mtp_ver
            )
            t_start = time.monotonic()
            last_stat = t_start
            last_log = 0.0
            rx_seen = False
            handshake_done = False
            attach_notified = False
            low_iin_since = None
            non_tx_cnt = 0

            def notify_attached(hs_flag, vin=5050, vrect=5020, iin=0, temp=25, fop=135.0, op=2):
                nonlocal attach_notified
                if attach_notified:
                    return
                attach_notified = True
                if self.pen_was_detached:
                    self.pen_was_detached = False
                    self.attach_seq = max(self.attach_seq + 1, int(time.time() * 1000))
                    log.info("M-Pencil attach confirmed -> attach_seq=%d", self.attach_seq)
                write_status(
                    state="CHARGING",
                    pen_attached=1,
                    vin_mv=vin,
                    vrect_mv=vrect,
                    iin_ma=iin,
                    power_mw=round(vin * iin / 1000.0),
                    temp_c=temp,
                    fop_khz=f"{fop:.1f}",
                    handshake=int(hs_flag),
                    op_mode=op,
                    attach_seq=self.attach_seq,
                    full_seq=self.full_seq,
                    updated=int(time.time()),
                )

            while self.running and not self.sleeping.is_set():
                now = time.monotonic()
                irq = self.cps.rd16(REG_TX_IRQ)
                if irq:
                    self.cps.wr16(REG_TX_IRQ_CLR, irq)
                    if irq & (IRQ_RX_CONN | IRQ_ASK_SS | IRQ_ASK_ID | IRQ_ASK_CFG):
                        rx_seen = True
                        if not attach_notified:
                            notify_attached(False)
                    if irq & IRQ_ASK_PP:
                        rx_seen = True
                        pkt = self.cps.rd(REG_ASK_PKT, 6)
                        res = self.handle_ask(pkt)
                        if res == "HANDSHAKE":
                            handshake_done = True
                            notify_attached(True)
                        elif res == "CHARGE_DONE":
                            self.waiting_detach = True
                            self.pen_was_detached = False
                            self.full_seq = max(self.full_seq + 1, int(time.time() * 1000))
                            self.full_until = time.monotonic() + FULL_COOLDOWN_S
                            return "CHARGE_DONE"
                    if irq & IRQ_EPT:
                        ept_src = self.cps.rd16(REG_EPT_SRC)
                        self.cps.wr16(REG_EPT_SRC, 0)
                        ept_type = 0
                        if ept_src & 0x0010:
                            ept_type = self.cps.rd8(REG_EPT_TYPE)
                            self.cps.wr8(REG_EPT_TYPE, 0)
                        log.info(
                            "EPT event: src=0x%04x type=0x%02x", ept_src, ept_type
                        )
                        if ept_type == 0x01:
                            log.info("EPT Charge Complete -> stopping TX")
                            self.waiting_detach = True
                            self.pen_was_detached = False
                            self.full_seq = max(self.full_seq + 1, int(time.time() * 1000))
                            self.full_until = time.monotonic() + FULL_COOLDOWN_S
                            return "CHARGE_DONE"
                        # Any fault or RX disconnect EPT
                        return f"EPT_0x{ept_src:04x}"
                    if irq & IRQ_Q_OFFLINE:
                        log.info("Q-detect RX offline -> pen removed")
                        return "REMOVED"
                    if irq & (IRQ_CEP_TO | IRQ_PING_TO):
                        log.info("RX timeout/disconnect (irq=0x%04x)", irq)
                        return "TIMEOUT"

                # Telemetry & safety checks every 2s
                if now - last_stat >= 2.0:
                    last_stat = now
                    op = self.cps.rd8(REG_OP_MODE)
                    vin = self.cps.rd16(REG_TX_VIN)
                    vrect = self.cps.rd16(REG_TX_VRECT)
                    iin = self.cps.rd16(REG_TX_IIN)
                    temp = self.cps.rd8(REG_TX_TEMP)
                    fop = self.cps.rd16(REG_TX_FOP) / 10.0

                    if iin >= 60:
                        rx_seen = True
                        if not attach_notified:
                            notify_attached(handshake_done, vin, vrect, iin, temp, fop, op)

                    write_status(
                        state="CHARGING",
                        pen_attached=1,
                        vin_mv=vin,
                        vrect_mv=vrect,
                        iin_ma=iin,
                        power_mw=round(vin * iin / 1000.0),
                        temp_c=temp,
                        fop_khz=f"{fop:.1f}",
                        handshake=int(handshake_done),
                        op_mode=op,
                        attach_seq=self.attach_seq,
                        full_seq=self.full_seq,
                        updated=int(time.time()),
                    )
                    if now - last_log >= 30.0:
                        last_log = now
                        log.info(
                            "Charging: Vin=%dmV Vrect=%dmV Iin=%dmA (%.2fW) Temp=%dC Fop=%.1fkHz hs=%d op=%d",
                            vin,
                            vrect,
                            iin,
                            vin * iin / 1e6,
                            temp,
                            fop,
                            int(handshake_done),
                            op,
                        )

                    if temp > MAX_TEMP_C:
                        log.error("Over-temperature (%dC > %dC), emergency stop!", temp, MAX_TEMP_C)
                        return "OVERTEMP"
                    if vin < MIN_VIN_MV or vin > MAX_VIN_MV:
                        log.error("Vin out of bounds (%dmV), stopping!", vin)
                        return "VIN_FAULT"
                    if op != 2:
                        non_tx_cnt += 1
                        if non_tx_cnt >= 2:
                            log.info("Chip left TX mode (op=%d), stopping", op)
                            return "LEFT_TX"
                    else:
                        non_tx_cnt = 0

                    if not rx_seen and (now - t_start) > PING_TIMEOUT_S:
                        log.info("No receiver response after %.0fs, stopping", PING_TIMEOUT_S)
                        return "NO_RX"

                    if rx_seen and iin < LOW_IIN_MA:
                        if low_iin_since is None:
                            low_iin_since = now
                        elif (now - low_iin_since) >= LOW_IIN_TIMEOUT_S:
                            log.info("Iin stayed < %dmA for %.0fs, stopping", LOW_IIN_MA, LOW_IIN_TIMEOUT_S)
                            return "LOW_IIN"
                    else:
                        low_iin_since = None

                # Fast 8ms polling during initial 4s handshake window, 50ms steady-state
                time.sleep(0.008 if (now - t_start) < 4.0 else 0.05)

            return "STOPPED"
        except Exception as e:
            log.error("Charging session error: %s", e)
            return "ERROR"
        finally:
            self.cps.stop_tx()
            self.cps.power_off()
            self.state = "IDLE"

    def run(self):
        signal.signal(signal.SIGINT, self.stop)
        signal.signal(signal.SIGTERM, self.stop)
        self._start_sleep_inhibitor()
        log.info("DBR-W10 CPS8601 Pen Wireless Charger v2 started (PrepareForSleep guard enabled)")
        write_status(state="IDLE", pen_attached=0, attach_seq=self.attach_seq, full_seq=self.full_seq, updated=int(time.time()))

        try:
            while self.running:
                if self.sleeping.is_set():
                    self.cps.stop_tx()
                    self.cps.power_off()
                    self.sleep_quiesced.set()
                    while self.running and self.sleeping.is_set():
                        time.sleep(0.1)
                    continue

                self.sleep_quiesced.clear()
                attached = self.probe_pen_attached()
                if not attached or self.sleeping.is_set():
                    self.cps.power_off()
                    self.sleep_quiesced.set()
                    if self.sleeping.is_set():
                        continue
                    if self.waiting_detach:
                        log.info("Pen detached after full charge, re-arming")
                        self.waiting_detach = False
                    self.pen_was_detached = True
                    write_status(
                        state="IDLE",
                        pen_attached=0,
                        attach_seq=self.attach_seq,
                        full_seq=self.full_seq,
                        updated=int(time.time()),
                    )
                    self._sleep_interruptible(
                        IDLE_POLL_ACTIVE_S if is_screen_on() else IDLE_POLL_SLEEP_S
                    )
                    continue

                # Pen is attached!
                if self.waiting_detach and time.monotonic() < self.full_until:
                    self.cps.power_off()
                    self.sleep_quiesced.set()
                    write_status(
                        state="FULL",
                        pen_attached=1,
                        attach_seq=self.attach_seq,
                        full_seq=self.full_seq,
                        updated=int(time.time()),
                    )
                    # Poll fast (~0.8s) while screen is ON so lifting & re-attaching a 100% pen
                    # is detected immediately instead of sleeping 10s!
                    self._sleep_interruptible(0.8 if is_screen_on() else 10.0)
                    continue

                self.waiting_detach = False
                log.info("Q-detect: M-Pencil attached! Starting wireless charge...")
                reason = self.run_charge_session()
                self.sleep_quiesced.set()
                log.info("Charge session ended: %s", reason)
                if reason == "REMOVED":
                    self.pen_was_detached = True
                write_status(
                    state="FULL" if reason == "CHARGE_DONE" else "IDLE",
                    pen_attached=1 if reason == "CHARGE_DONE" else (0 if reason == "REMOVED" else 1),
                    last_reason=reason,
                    attach_seq=self.attach_seq,
                    full_seq=self.full_seq,
                    updated=int(time.time()),
                )

                if reason in ("OVERTEMP", "VIN_FAULT", "ERROR"):
                    self._sleep_interruptible(60.0)
                elif reason == "NO_RX":
                    # Avoid repeatedly pinging if a metallic object/case triggered Q-detect
                    self._sleep_interruptible(15.0)
                elif reason == "CHARGE_DONE":
                    self._sleep_interruptible(0.8 if is_screen_on() else 10.0)
                else:
                    self._sleep_interruptible(
                        IDLE_POLL_ACTIVE_S if is_screen_on() else IDLE_POLL_SLEEP_S
                    )
        finally:
            self.cps.stop_tx()
            self.cps.power_off()
            write_status(state="STOPPED", updated=int(time.time()))
            log.info("DBR-W10 CPS8601 Pen Wireless Charger exited cleanly")

    def _sleep_interruptible(self, seconds):
        end = time.monotonic() + seconds
        while self.running and not self.sleeping.is_set() and time.monotonic() < end:
            time.sleep(min(0.25, max(0.0, end - time.monotonic())))


if __name__ == "__main__":
    PenChargerDaemon().run()
