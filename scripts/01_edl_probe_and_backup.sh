#!/usr/bin/env bash
# 01_edl_probe_and_backup.sh — 纯只读！验证 DBR-W10 9008 Firehose 握手，并执行 UFS 全分区备份
# 用法：
#   ./scripts/01_edl_probe_and_backup.sh probe    # 仅只读 printgpt（约 5 秒，零写入）
#   ./scripts/01_edl_probe_and_backup.sh backup   # 先 printgpt，通过后备份 GPT + 全分区（跳过 userdata）
#   ./scripts/01_edl_probe_and_backup.sh full     # 完整备份（包含 userdata，体积较大耗时较长）
set -euo pipefail

MODE="${1:-probe}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EDL="$ROOT/tools/edl-mac"
LOADER="$ROOT/firmware/dbyprog_emmc_firehose"
EXPECTED_LOADER_SHA_A="a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d"
EXPECTED_LOADER_SHA_B="a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6"

if [ "$MODE" != "probe" ] && [ "$MODE" != "backup" ] && [ "$MODE" != "full" ]; then
  echo "用法: $0 [probe|backup|full]" >&2
  exit 1
fi

if [ ! -f "$LOADER" ]; then
  echo "❌ 未找到 Firehose Loader: $LOADER" >&2
  echo "   请先将 dbyprog_emmc_firehose 放入 firmware/ 目录（见 firmware/README.txt）。" >&2
  exit 1
fi

ACTUAL_SHA="$(shasum -a 256 "$LOADER" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$EXPECTED_LOADER_SHA_A" ] && [ "$ACTUAL_SHA" != "$EXPECTED_LOADER_SHA_B" ]; then
  echo "❌ dbyprog_emmc_firehose SHA-256 校验失败！" >&2
  echo "   实际: $ACTUAL_SHA" >&2
  echo "   期望: $EXPECTED_LOADER_SHA_A 或 $EXPECTED_LOADER_SHA_B" >&2
  exit 1
fi

USB_DUMP="$(ioreg -p IOUSB -l -w 0 2>/dev/null || true)"
if ! (echo "$USB_DUMP" | grep -q '"idVendor" = 1478' && echo "$USB_DUMP" | grep -q '"idProduct" = 36872'); then
  echo "❌ 当前 Mac 未检测到 Qualcomm EDL 9008 设备 (05c6:9008)。" >&2
  echo "   请先通过工程线或主板 Testpoint 短接进入 9008 模式后再运行。" >&2
  exit 1
fi

TS="$(date +%Y%m%d_%H%M%S)"
OUT_DIR="$ROOT/backups/${TS}_dbr_w10_${MODE}"
mkdir -p "$OUT_DIR"

echo "=================================================="
echo " 模式: $MODE（纯只读，不会写入任何数据到平板）"
echo " 输出目录: $OUT_DIR"
echo "=================================================="

echo "[1/3] 尝试用 dbyprog_emmc_firehose 握手并读取 GPT..."
"$EDL" printgpt --memory=ufs --loader="$LOADER" | tee "$OUT_DIR/00-printgpt.txt"

if ! grep -qiE "abl|recovery|oeminfo|super" "$OUT_DIR/00-printgpt.txt"; then
  echo ""
  echo "❌ printgpt 输出中未发现预期分区名，可能 loader 未被设备接受或握手失败。" >&2
  echo "   请查看 $OUT_DIR/00-printgpt.txt，不要继续执行任何写入操作！" >&2
  exit 1
fi

echo ""
echo "✅ 恭喜！DBR-W10 已接受华为 SM8250 Firehose Loader，成功读出 UFS 分区表！"

if [ "$MODE" = "probe" ]; then
  echo "👉 只读探测完成。若要开始全量备份，请运行："
  echo "   $0 backup"
  exit 0
fi

echo ""
echo "[2/3] 备份 GPT 表与全 LUN 分区..."
mkdir -p "$OUT_DIR/gpt" "$OUT_DIR/partitions" "$OUT_DIR/priority"
"$EDL" gpt "$OUT_DIR/gpt" --memory=ufs --loader="$LOADER" --genxml

# 优先单独备份最关键的保命/回滚分区（LUN4 abl/boot/vbmeta/dtbo + LUN0 recovery/recovery_vbmeta/oeminfo/misc/persist）
echo "  -> 优先单独备份关键回滚分区到 $OUT_DIR/priority ..."
"$EDL" r abl "$OUT_DIR/priority/abl.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL" r boot "$OUT_DIR/priority/boot.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL" r dtbo "$OUT_DIR/priority/dtbo.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL" r vbmeta "$OUT_DIR/priority/vbmeta.img" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL" r recovery "$OUT_DIR/priority/recovery.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" r recovery_ramdisk "$OUT_DIR/priority/recovery_ramdisk.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" r recovery_vbmeta "$OUT_DIR/priority/recovery_vbmeta.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" r oeminfo "$OUT_DIR/priority/oeminfo.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" r misc "$OUT_DIR/priority/misc.img" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" r persist "$OUT_DIR/priority/persist.img" --memory=ufs --lun=0 --loader="$LOADER"

if [ "$MODE" = "full" ]; then
  echo "  -> 开始完整备份所有分区（包含 userdata）..."
  "$EDL" rl "$OUT_DIR/partitions" --memory=ufs --loader="$LOADER" --genxml
else
  echo "  -> 开始备份除 userdata 外的所有分区（约 12–16 GB，请保持 USB 连接稳定）..."
  "$EDL" rl "$OUT_DIR/partitions" --memory=ufs --loader="$LOADER" --genxml --skip=userdata
fi

echo ""
echo "[3/3] 生成并校验 SHA256SUMS.txt ..."
(
  cd "$OUT_DIR"
  find priority gpt partitions -type f | sort | xargs shasum -a 256 > SHA256SUMS.txt
)

echo "=================================================="
echo "✅ 备份全部完成！"
echo "   备份目录: $OUT_DIR"
echo "   校验文件: $OUT_DIR/SHA256SUMS.txt"
echo "   ⚠️ 强烈建议把 $OUT_DIR/priority/ 和 $OUT_DIR/gpt/ 额外复制一份到 U 盘或云盘！"
echo "=================================================="
