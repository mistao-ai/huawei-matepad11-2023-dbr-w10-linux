#!/usr/bin/env bash
# 00_check_env.sh — 检查主机工具链（支持 macOS / Linux）、USB 9008 端口与 firmware/ 文件哈希（纯只读）
# 可通过环境变量覆盖工具路径：EDL=/path/to/edl ADB=/path/to/adb FASTBOOT=/path/to/fastboot
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FW_DIR="$ROOT/firmware"

resolve_edl() {
  if [ -n "${EDL:-}" ] && [ -x "$EDL" ]; then echo "$EDL"; return; fi
  if [ -x "$ROOT/tools/edl-mac" ]; then echo "$ROOT/tools/edl-mac"; return; fi
  if command -v edl >/dev/null 2>&1; then command -v edl; return; fi
  if command -v edl.py >/dev/null 2>&1; then command -v edl.py; return; fi
  echo ""
}

resolve_bin() {
  local env_val="$1" local_path="$2" cmd_name="$3"
  if [ -n "$env_val" ] && [ -x "$env_val" ]; then echo "$env_val"; return; fi
  if [ -x "$local_path" ]; then echo "$local_path"; return; fi
  if command -v "$cmd_name" >/dev/null 2>&1; then command -v "$cmd_name"; return; fi
  echo ""
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

file_size() {
  if [ "$(uname -s)" = "Darwin" ]; then
    stat -f %z "$1"
  else
    stat -c %s "$1"
  fi
}

detect_usb_mode() {
  if [ "$(uname -s)" = "Darwin" ]; then
    local dump
    dump="$(ioreg -p IOUSB -l -w 0 2>/dev/null || true)"
    if echo "$dump" | grep -q '"idVendor" = 1478' && echo "$dump" | grep -q '"idProduct" = 36872'; then
      echo "9008"; return
    elif echo "$dump" | grep -q '"idVendor" = 4817'; then
      echo "huawei"; return
    fi
  elif command -v lsusb >/dev/null 2>&1; then
    local dump
    dump="$(lsusb 2>/dev/null || true)"
    if echo "$dump" | grep -qi '05c6:9008'; then
      echo "9008"; return
    elif echo "$dump" | grep -qi '12d1:'; then
      echo "huawei"; return
    fi
  fi
  echo "none"
}

EDL_BIN="$(resolve_edl)"
ADB="$(resolve_bin "${ADB:-}" "$ROOT/tools/platform-tools/adb" "adb")"
FASTBOOT="$(resolve_bin "${FASTBOOT:-}" "$ROOT/tools/platform-tools/fastboot" "fastboot")"

LOADER_SHA_A="a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d" # 697,648 B (DBR-W00 实测)
LOADER_SHA_B="a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6" # 697,840 B (DBY-W09 实测)
ABL_ELF_SHA="552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d"
ABL_4M_SHA="b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011"

echo "=================================================="
echo " DBR-W10 刷机环境与校验检查（纯只读 · $(uname -s)）"
echo " 工作目录: $ROOT"
echo "=================================================="

echo ""
echo "[1/4] 检查本地工具链"
if [ -n "$EDL_BIN" ]; then
  echo "  ✅ edl:      $EDL_BIN"
  if [[ "$EDL_BIN" == *"/tools/edl-mac" ]]; then
    "$EDL_BIN" --check-backend 2>/dev/null || "$EDL_BIN" --help >/dev/null 2>&1 || true
  else
    "$EDL_BIN" --help >/dev/null 2>&1 || true
  fi
else
  echo "  ❌ 未找到 bkerler/edl（请参考 tools/README.md 安装，或通过 EDL=/path/to/edl 指定）"
  exit 1
fi

if [ -n "$ADB" ] && [ -n "$FASTBOOT" ]; then
  echo "  ✅ adb:      $("$ADB" --version | head -n 1)"
  echo "  ✅ fastboot: $("$FASTBOOT" --version | head -n 1)"
else
  echo "  ❌ 未找到 adb / fastboot（请安装 android-platform-tools 或放入 tools/platform-tools/，详见 tools/README.md）"
  exit 1
fi

echo ""
echo "[2/4] 检查 USB 设备状态（9008 / ADB / Fastboot）"
case "$(detect_usb_mode)" in
  9008)
    echo "  ✅ 检测到 Qualcomm EDL 9008 设备 (05c6:9008)！"
    ;;
  huawei)
    echo "  ℹ️  检测到华为设备 (VID 0x12d1)，当前尚未处于 9008 模式"
    ;;
  *)
    echo "  ⚠️  未检测到高通 9008 (05c6:9008) 或华为 (12d1) USB 设备"
    ;;
esac

echo "  - ADB 设备:"
"$ADB" devices -l 2>/dev/null | sed 's/^/      /' || true
echo "  - Fastboot 设备:"
FB_OUT="$("$FASTBOOT" devices 2>/dev/null || true)"
if [ -n "$FB_OUT" ]; then
  echo "$FB_OUT" | sed 's/^/      /'
else
  echo "      (无)"
fi

echo ""
echo "[3/4] 校验 firmware/ 下的签名二进制 SHA-256"
check_file() {
  local name="$1"
  local expected="$2"
  local required="$3"
  local path="$FW_DIR/$name"
  if [ ! -f "$path" ]; then
    if [ "$required" = "yes" ]; then
      echo "  ⚠️  尚未放入: firmware/$name（只读探测/备份必选）"
    else
      echo "  ℹ️  尚未放入: firmware/$name（解锁阶段再准备即可）"
    fi
    return
  fi
  local actual size matched="no"
  actual="$(sha256_file "$path")"
  size="$(file_size "$path")"
  for exp in $expected; do
    if [ "$actual" = "$exp" ]; then
      matched="yes"
      break
    fi
  done
  if [ "$matched" = "yes" ]; then
    echo "  ✅ $name 校验通过 (${size} B)"
  else
    echo "  ❌ $name SHA-256 不匹配！"
    echo "     实际: $actual (${size} B)"
    echo "     期望: $expected"
    echo "     请勿使用此文件刷写！"
  fi
}

check_file "dbyprog_emmc_firehose" "$LOADER_SHA_A $LOADER_SHA_B" "yes"
check_file "abl_hw865870unlock.elf" "$ABL_ELF_SHA" "no"
check_file "abl-unlock-4m.img" "$ABL_4M_SHA" "no"

echo ""
echo "[4/4] 检查备份目录与磁盘剩余空间"
AVAIL="$(df -h "$ROOT" | tail -n 1 | awk '{print $4}')"
echo "  可用磁盘空间: $AVAIL（全分区备份跳过 userdata 约需 12–16 GB）"
if ls -1d "$ROOT/backups/"20* >/dev/null 2>&1; then
  echo "  已有备份目录:"
  ls -1d "$ROOT/backups/"20* | sed 's/^/    - /'
else
  echo "  尚无 9008 备份目录（备份将保存在 backups/<时间戳>/）"
fi
