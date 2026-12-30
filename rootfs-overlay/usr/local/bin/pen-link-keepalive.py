#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""保持 HUAWEI M-Pencil 2/3 的厂商通知订阅（低功耗版）。

笔在连接后约 8 秒内如果没有看到厂商通知特征（UUID 0xfe42）的订阅，就以
reason 0x13 主动断开。订阅建立后，空闲连接可以长期保持。

优化点：
1. 直接读取 BlueZ 属性中的 Notifying 状态，已订阅时不再重复发起 StartNotify；
2. 息屏（bl_power != 0）或已稳定订阅时将轮询周期拉长至 5 秒，大幅降低 CPU/DBus 唤醒。
"""

import time

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

VENDOR_SERVICE_PREFIX = "0000fe40"
VENDOR_NOTIFY_PREFIX = "0000fe42"
BL_POWER_PATH = "/sys/class/backlight/rt4539-backlight/bl_power"
RETRY_ACTIVE_SECONDS = 2.0
RETRY_IDLE_SECONDS = 5.0


def is_screen_off():
    try:
        with open(BL_POWER_PATH, "r", encoding="utf-8") as f:
            return int(f.read().strip()) != 0
    except Exception:
        return False


def find_notify_characteristic(bus):
    """返回 (对象路径, 是否已处于 Notifying) 或 (None, False)。"""
    try:
        reply = bus.call_sync(
            "org.bluez",
            "/",
            "org.freedesktop.DBus.ObjectManager",
            "GetManagedObjects",
            None,
            GLib.VariantType.new("(a{oa{sa{sv}}})"),
            Gio.DBusCallFlags.NONE,
            2000,
            None,
        )
    except Exception:
        return None, False

    objects = reply.unpack()[0]
    services = set()
    for path, interfaces in objects.items():
        service = interfaces.get("org.bluez.GattService1")
        if service and str(service.get("UUID", "")).lower().startswith(
            VENDOR_SERVICE_PREFIX
        ):
            services.add(path)

    for path, interfaces in objects.items():
        characteristic = interfaces.get("org.bluez.GattCharacteristic1")
        if not characteristic:
            continue
        if str(characteristic.get("UUID", "")).lower().startswith(
            VENDOR_NOTIFY_PREFIX
        ):
            service_path = str(characteristic.get("Service", ""))
            if service_path in services or not services:
                return path, bool(characteristic.get("Notifying", False))
    return None, False


def start_notify(bus, path):
    """启用该特征的通知，返回是否成功。"""
    try:
        bus.call_sync(
            "org.bluez",
            path,
            "org.bluez.GattCharacteristic1",
            "StartNotify",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            1000,
            None,
        )
        return True
    except Exception:
        return False


def main():
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    enabled = None
    while True:
        screen_off = is_screen_off()
        path, already_notifying = find_notify_characteristic(bus)
        current = False
        if path is not None:
            current = True if already_notifying else start_notify(bus, path)

        if current != enabled:
            if current:
                print("notify enabled", flush=True)
            else:
                print("notify pending", flush=True)
            enabled = current

        sleep_s = RETRY_IDLE_SECONDS if (screen_off or current) else RETRY_ACTIVE_SECONDS
        time.sleep(sleep_s)


if __name__ == "__main__":
    main()
