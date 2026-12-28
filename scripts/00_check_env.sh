#!/usr/bin/env bash
# 00_check_env.sh — 检查 Mac 工具链、USB 9008 端口与 firmware/ 文件哈希（纯只读）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EDL_WRAPPER="$ROOT/tools/edl-mac"
ADB="$ROOT/tools/platform-tools/adb"
FASTBOOT="$ROOT/tools/platform-tools/fastboot"
FW_DIR="$ROOT/firmware"

LOADER_SHA_A="a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d" # 697,648 B (DBR-W00 实测)
LOADER_SHA_B="a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6" # 697,840 B (DBY-W09 实测)
ABL_ELF_SHA="552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d"
ABL_4M_SHA="b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011"

echo "=================================================="
echo " DBR-W10 刷机环境与校验检查（纯只读）"
echo " 工作目录: $ROOT"
echo "=================================================="

echo ""
echo "[1/4] 检查本地工具链"
if [ -x "$EDL_WRAPPER" ]; then
  echo "  ✅ edl 包装器: $EDL_WRAPPER"
  "$EDL_WRAPPER" --check-backend
else
  echo "  ❌ 缺少 $EDL_WRAPPER"
  exit 1
fi

if [ -x "$ADB" ] && [ -x "$FASTBOOT" ]; then
  echo "  ✅ adb:      $("$ADB" --version | head -n 1)"
  echo "  ✅ fastboot: $("$FASTBOOT" --version | head -n 1)"
else
  echo "  ❌ 缺少 tools/platform-tools 下的 adb/fastboot"
  exit 1
fi

echo ""
echo "[2/4] 检查 USB 设备状态（9008 / ADB / Fastboot）"
USB_DUMP="$(ioreg -p IOUSB -l -w 0 2>/dev/null || true)"
if echo "$USB_DUMP" | grep -q '"idVendor" = 1478' && echo "$USB_DUMP" | grep -q '"idProduct" = 36872'; then
  echo "  ✅ 检测到 Qualcomm EDL 9008 设备 (05c6:9008)！"
elif echo "$USB_DUMP" | grep -q '"idVendor" = 4817'; then
  echo "  ℹ️  检测到华为设备 (VID 0x12d1)，当前尚未处于 9008 模式"
else
  echo "  ⚠️  未检测到高通 9008 (05c6:9008) 或华为 (12d1) USB 设备"
fi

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
  local actual
  actual="$(shasum -a 256 "$path" | awk '{print $1}')"
  local size
  size="$(stat -f %z "$path")"
  local matched="no"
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
