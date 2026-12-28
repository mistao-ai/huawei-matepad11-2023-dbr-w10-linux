#!/usr/bin/env bash
# 99_edl_restore_harmonyos.sh — 通过 9008 写回本机备份的原厂 abl / recovery / recovery_vbmeta 恢复 HarmonyOS
# 用法：./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
set -euo pipefail

BACKUP_DIR="${1:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EDL="$ROOT/tools/edl-mac"
LOADER="$ROOT/firmware/dbyprog_emmc_firehose"
EXPECTED_LOADER_SHA_A="a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d"
EXPECTED_LOADER_SHA_B="a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6"

if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR/priority" ]; then
  echo "用法: $0 <由 01_edl_probe_and_backup.sh 生成的备份目录>" >&2
  echo "示例: $0 backups/20261226_030000_dbr_w10_backup" >&2
  exit 1
fi

ABL_BAK="$BACKUP_DIR/priority/abl.img"
REC_BAK="$BACKUP_DIR/priority/recovery.img"
RVBM_BAK="$BACKUP_DIR/priority/recovery_vbmeta.img"

for f in "$LOADER" "$ABL_BAK" "$REC_BAK" "$RVBM_BAK"; do
  if [ ! -f "$f" ]; then
    echo "❌ 缺少必需文件: $f" >&2
    exit 1
  fi
done

ACTUAL_LOADER_SHA="$(shasum -a 256 "$LOADER" | awk '{print $1}')"
if [ "$ACTUAL_LOADER_SHA" != "$EXPECTED_LOADER_SHA_A" ] && [ "$ACTUAL_LOADER_SHA" != "$EXPECTED_LOADER_SHA_B" ]; then
  echo "❌ dbyprog_emmc_firehose 校验失败，终止回滚！" >&2
  exit 1
fi

if [ -f "$BACKUP_DIR/SHA256SUMS.txt" ]; then
  echo "正在校验原厂备份文件完整性..."
  (
    cd "$BACKUP_DIR"
    grep -E 'priority/(abl|recovery|recovery_vbmeta)\.img$' SHA256SUMS.txt | shasum -a 256 -c -
  )
fi

USB_DUMP="$(ioreg -p IOUSB -l -w 0 2>/dev/null || true)"
if ! (echo "$USB_DUMP" | grep -q '"idVendor" = 1478' && echo "$USB_DUMP" | grep -q '"idProduct" = 36872'); then
  echo "❌ 当前 Mac 未检测到 Qualcomm EDL 9008 设备 (05c6:9008)。" >&2
  exit 1
fi

echo ""
echo "=================================================="
echo " 即将把以下原厂备份写回设备（恢复 HarmonyOS 启动）："
echo "   1) LUN4 / abl             <- $ABL_BAK"
echo "   2) LUN0 / recovery        <- $REC_BAK"
echo "   3) LUN0 / recovery_vbmeta <- $RVBM_BAK"
echo "=================================================="
printf "请确认设备处于 9008 模式且这是本机备份，输入大写的 YES 继续: "
read -r CONFIRM
if [ "$CONFIRM" != "YES" ]; then
  echo "已取消。"
  exit 0
fi

"$EDL" w abl "$ABL_BAK" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL" w recovery "$REC_BAK" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL" w recovery_vbmeta "$RVBM_BAK" --memory=ufs --lun=0 --loader="$LOADER"

echo ""
echo "✅ 三个引导分区已写回。正在重置设备..."
"$EDL" reset --loader="$LOADER" || true
echo "如果设备未自动重启，请长按电源键 15–30 秒强制重启。"
