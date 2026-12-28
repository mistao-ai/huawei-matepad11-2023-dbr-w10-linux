#!/bin/sh
# Keep USB serial (/dev/ttyGS0) + switch Ethernet to macOS-friendly CDC-NCM
mount -t configfs none /sys/kernel/config 2>/dev/null || true
G=/sys/kernel/config/usb_gadget/g1
if [ -d "$G" ]; then
  cd "$G"
  if [ ! -e configs/c.1/ncm.usb0 ]; then
    UDC=$(cat UDC 2>/dev/null || true)
    [ -z "$UDC" ] && UDC=$(ls /sys/class/udc 2>/dev/null | head -n 1)
    echo "" > UDC 2>/dev/null || true
    rm -f configs/c.1/ecm.usb0 2>/dev/null || true
    mkdir -p functions/ncm.usb0
    ln -sf functions/ncm.usb0 configs/c.1/ncm.usb0
    echo 0xef > bDeviceClass
    echo 0x02 > bDeviceSubClass
    echo 0x01 > bDeviceProtocol
    [ -n "$UDC" ] && echo "$UDC" > UDC 2>/dev/null || true
  fi
fi
for iface in usb0 usb1; do
  [ -d "/sys/class/net/$iface" ] && ip link set "$iface" up 2>/dev/null || true
done
exit 0
