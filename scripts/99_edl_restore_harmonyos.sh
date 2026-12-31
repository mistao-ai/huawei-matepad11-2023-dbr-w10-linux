#!/usr/bin/env bash
# 99_edl_restore_harmonyos.sh — 通过 9008 写回本机备份的原厂引导分区恢复 HarmonyOS（支持 macOS / Linux）
# 说明：本方案中 boot 分区始终保持原厂 HarmonyOS 未改动，仅改动了 abl / recovery / recovery_vbmeta / misc（置 boot-recovery）。
# 用法：./scripts/99_edl_restore_harmonyos.sh backups/<你的备份目录>
set -euo pipefail

BACKUP_DIR="${1:-}"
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

sha256_check_stdin() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c -
  else
    sha256sum -c -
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

if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR/priority" ]; then
  echo "用法: $0 <由 01_edl_probe_and_backup.sh backup 生成的备份目录>" >&2
  echo "示例: $0 backups/20261226_030000_dbr_w10_backup" >&2
  exit 1
fi

EDL_BIN="$(resolve_edl)"
if [ -z "$EDL_BIN" ]; then
  echo "❌ 未找到 bkerler/edl（请参考 tools/README.md 安装，或通过 EDL=/path/to/edl 指定）。" >&2
  exit 1
fi

ABL_BAK="$BACKUP_DIR/priority/abl.img"
REC_BAK="$BACKUP_DIR/priority/recovery.img"
RVBM_BAK="$BACKUP_DIR/priority/recovery_vbmeta.img"
MISC_BAK="$BACKUP_DIR/priority/misc.img"

for f in "$LOADER" "$ABL_BAK" "$REC_BAK" "$RVBM_BAK"; do
  if [ ! -f "$f" ]; then
    echo "❌ 缺少必需文件: $f" >&2
    exit 1
  fi
done

ACTUAL_LOADER_SHA="$(sha256_file "$LOADER")"
if [ "$ACTUAL_LOADER_SHA" != "$EXPECTED_LOADER_SHA_A" ] && [ "$ACTUAL_LOADER_SHA" != "$EXPECTED_LOADER_SHA_B" ]; then
  echo "❌ dbyprog_emmc_firehose 校验失败，终止回滚！" >&2
  exit 1
fi

if [ -f "$BACKUP_DIR/SHA256SUMS.txt" ]; then
  echo "正在校验原厂备份文件完整性..."
  (
    cd "$BACKUP_DIR"
    grep -E 'priority/(abl|recovery|recovery_vbmeta|misc)\.img$' SHA256SUMS.txt | sha256_check_stdin
  )
fi

if ! has_9008_usb; then
  echo "❌ 当前主机未检测到 Qualcomm EDL 9008 设备 (05c6:9008)。" >&2
  exit 1
fi

echo ""
echo "=================================================="
echo " ⚠️  安全提醒：写回分区前请先将华为 M-Pencil 从磁吸充电位取下！"
echo " 即将把以下原厂备份写回设备（恢复 HarmonyOS 启动；原厂 boot 未改动）："
echo "   1) LUN4 / abl             <- $ABL_BAK"
echo "   2) LUN0 / recovery        <- $REC_BAK"
echo "   3) LUN0 / recovery_vbmeta <- $RVBM_BAK"
if [ -f "$MISC_BAK" ]; then
  echo "   4) LUN0 / misc            <- $MISC_BAK（清除 boot-recovery 标志）"
fi
echo "=================================================="
printf "请确认设备处于 9008 模式且这是本机备份，输入大写的 YES 继续: "
read -r CONFIRM
if [ "$CONFIRM" != "YES" ]; then
  echo "已取消。"
  exit 0
fi

"$EDL_BIN" w abl "$ABL_BAK" --memory=ufs --lun=4 --loader="$LOADER"
"$EDL_BIN" w recovery "$REC_BAK" --memory=ufs --lun=0 --loader="$LOADER"
"$EDL_BIN" w recovery_vbmeta "$RVBM_BAK" --memory=ufs --lun=0 --loader="$LOADER"
if [ -f "$MISC_BAK" ]; then
  "$EDL_BIN" w misc "$MISC_BAK" --memory=ufs --lun=0 --loader="$LOADER"
fi

echo ""
echo "✅ 引导分区已写回。正在重置设备..."
"$EDL_BIN" reset --memory=ufs --loader="$LOADER" || true
echo "如果设备未自动重启，请同时长按「开机键 + 音量-」或长按电源键 15–30 秒强制重启。"
echo "提示：如之前已在 userdata 格式化部署了 Ubuntu，回滚后需进原厂 Recovery 恢复出厂设置以重建 HarmonyOS 数据分区。"
