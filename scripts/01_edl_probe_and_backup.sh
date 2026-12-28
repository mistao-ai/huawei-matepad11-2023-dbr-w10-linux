#!/usr/bin/env bash
# 01_edl_probe_and_backup.sh — 纯只读！验证 DBR-W10 9008 Firehose 握手，并执行 UFS 全分区备份（支持 macOS / Linux）
# 用法：
#   ./scripts/01_edl_probe_and_backup.sh probe    # 仅只读 printgpt（约 5 秒，零写入）
#   ./scripts/01_edl_probe_and_backup.sh backup   # 先 printgpt，通过后备份 GPT + 全分区（跳过 userdata）并自动校验 SHA256
#   ./scripts/01_edl_probe_and_backup.sh full     # 完整备份（包含 userdata，体积较大耗时较长）
set -euo pipefail

MODE="${1:-probe}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOADER="$ROOT/firmware/dbyprog_emmc_firehose"
EXPECTED_LOADER_SHA_A="a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d"
EXPECTED_LOADER_SHA_B="a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6"

resolve_edl() {
  if [ -n "${EDL:-}" ] && [ -x "$EDL" ]; then echo "$EDL"; return; fi
  if [ -x "$ROOT/tools/edl-mac" ]; then echo "$ROOT/tools/edl-mac"; return; fi
  if command -v edl >/dev/null 2>&1; then command -v edl; return; fi
  if command -v edl.py >/dev/null 2>&1; then command -v edl.py; return; fi
  echo ""
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

sha256_gen() {
  if command -v shasum >/dev/null 2>&1; then
    xargs shasum -a 256
  else
    xargs sha256sum
  fi
}

sha256_verify() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "$1"
  else
    sha256sum -c "$1"
  fi
}

has_9008_usb() {
  if [ "$(uname -s)" = "Darwin" ]; then
    local dump
    dump="$(ioreg -p IOUSB -l -w 0 2>/dev/null || true)"
    echo "$dump" | grep -q '"idVendor" = 1478' && echo "$dump" | grep -q '"idProduct" = 36872'
  elif command -v lsusb >/dev/null 2>&1; then
    lsusb 2>/dev/null | grep -qi '05c6:9008'
  else
    return 0
  fi
}

if [ "$MODE" != "probe" ] && [ "$MODE" != "backup" ] && [ "$MODE" != "full" ]; then
  echo "用法: $0 [probe|backup|full]" >&2
  exit 1
fi

EDL_BIN="$(resolve_edl)"
if [ -z "$EDL_BIN" ]; then
  echo "❌ 未找到 bkerler/edl（请参考 tools/README.md 安装，或通过 EDL=/path/to/edl 指定）。" >&2
  exit 1
fi

if [ ! -f "$LOADER" ]; then
  echo "❌ 未找到 Firehose Loader: $LOADER" >&2
  echo "   请先将 dbyprog_emmc_firehose 放入 firmware/ 目录（见 firmware/README.txt）。" >&2
  exit 1
fi

ACTUAL_SHA="$(sha256_file "$LOADER")"
if [ "$ACTUAL_SHA" != "$EXPECTED_LOADER_SHA_A" ] && [ "$ACTUAL_SHA" != "$EXPECTED_LOADER_SHA_B" ]; then
  echo "❌ dbyprog_emmc_firehose SHA-256 校验失败！" >&2
  echo "   实际: $ACTUAL_SHA" >&2
  echo "   期望: $EXPECTED_LOADER_SHA_A 或 $EXPECTED_LOADER_SHA_B" >&2
  exit 1
fi

if ! has_9008_usb; then
  echo "❌ 当前主机未检测到 Qualcomm EDL 9008 设备 (05c6:9008)。" >&2
  echo "   请先通过工程线或主板 Testpoint 短接进入 9008 模式后再运行。" >&2
  exit 1
fi

if [ "$MODE" = "backup" ] || [ "$MODE" = "full" ]; then
  AVAIL_KB="$(df -k "$ROOT" | tail -n 1 | awk '{print $4}')"
  if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt 18874368 ]; then
    echo "⚠️  警告：当前可用磁盘空间不足 18 GB（约 $((AVAIL_KB / 1048576)) GB），全分区备份（跳过 userdata）约需 12–16 GB，请确保空间充足！" >&2
  fi
fi

TS="$(date +%Y%m%d_%H%M%S)"
OUT_DIR="$ROOT/backups/${TS}_dbr_w10_${MODE}"
mkdir -p "$OUT_DIR"

echo "=================================================="
echo " 模式: $MODE（纯只读，不会写入任何数据到平板）"
echo " 工具: $EDL_BIN"
echo " 输出目录: $OUT_DIR"
echo "=================================================="

echo "[1/3] 尝试用 dbyprog_emmc_firehose 握手并读取 GPT..."
"$EDL_BIN" printgpt --memory=ufs --loader="$LOADER" | tee "$OUT_DIR/00-printgpt.txt"

if ! grep -qiE "abl|recovery|oeminfo|super" "$OUT_DIR/00-printgpt.txt"; then
  echo ""
  echo "❌ printgpt 输出中未发现预期分区名，可能 loader 未被设备接受或握手失败。" >&2
  echo "   请查看 $OUT_DIR/00-printgpt.txt，不要继续执行任何写入操作！" >&2
  exit 1
fi

echo ""
echo "✅ 恭喜！DBR-W10 已接受华为 SM8250 Firehose Loader，成功读出 UFS 分区表！"

if [ "$MODE" = "probe" ]; then
  echo "👉 只读探测完成（尚未备份分区！）。请执行以下命令开始全量备份："
  echo "   $0 backup"
  exit 0
fi

echo ""
echo "[2/3] 备份 GPT 表与全 LUN 分区..."
mkdir -p "$OUT_DIR/gpt" "$OUT_DIR/partitions" "$OUT_DIR/priority"
"$EDL_BIN" gpt "$OUT_DIR/gpt" --memory=ufs --loader="$LOADER" --genxml

# 优先单独备份最关键的保命/回滚分区（LUN4 abl/boot/vbmeta/dtbo + LUN0 recovery/recovery_vbmeta/oeminfo/misc/persist）
echo "  -> 优先单独备份关键回滚分区到 $OUT_DIR/priority ..."
"$EDL_BIN" r abl "$OUT_DIR/priority/abl.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL_BIN" r boot "$OUT_DIR/priority/boot.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL_BIN" r dtbo "$OUT_DIR/priority/dtbo.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL_BIN" r vbmeta "$OUT_DIR/priority/vbmeta.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL_BIN" r recovery "$OUT_DIR/priority/recovery.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" r recovery_ramdisk "$OUT_DIR/priority/recovery_ramdisk.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" r recovery_vbmeta "$OUT_DIR/priority/recovery_vbmeta.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" r oeminfo "$OUT_DIR/priority/oeminfo.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" r misc "$OUT_DIR/priority/misc.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" r persist "$OUT_DIR/priority/persist.img" --memory=ufs --lun=0 --loader="$LOADER"

if [ "$MODE" = "full" ]; then
  echo "  -> 开始完整备份所有分区（包含 userdata）..."
  "$EDL_BIN" rl "$OUT_DIR/partitions" --memory=ufs --loader="$LOADER" --genxml
else
  echo "  -> 开始备份除 userdata 外的所有分区（约 12–16 GB，请保持 USB 连接稳定）..."
  "$EDL_BIN" rl "$OUT_DIR/partitions" --memory=ufs --loader="$LOADER" --genxml --skip=userdata
fi

echo ""
echo "[3/3] 生成并自动校验 SHA256SUMS.txt ..."
(
  cd "$OUT_DIR"
  find priority gpt partitions -type f | sort | sha256_gen > SHA256SUMS.txt
  sha256_verify SHA256SUMS.txt
)

echo "=================================================="
echo "✅ 备份与 SHA-256 完整性校验全部通过！"
echo "   备份目录: $OUT_DIR"
echo "   校验文件: $OUT_DIR/SHA256SUMS.txt"
echo "   ⚠️ 强烈建议把 $OUT_DIR/priority/ 和 $OUT_DIR/gpt/ 额外复制一份到 U 盘或云盘！"
echo "=================================================="
