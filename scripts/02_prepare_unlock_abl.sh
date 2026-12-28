#!/usr/bin/env bash
# 02_prepare_unlock_abl.sh — 校验 abl_hw865870unlock.elf 并在本地零填充生成 4MB abl-unlock-4m.img（支持 macOS / Linux，不接触平板）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/firmware/abl_hw865870unlock.elf"
DST="$ROOT/firmware/abl-unlock-4m.img"

EXPECTED_SRC_SHA="552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d"
EXPECTED_DST_SHA="b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011"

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

if [ ! -f "$SRC" ]; then
  echo "❌ 未找到源文件: $SRC" >&2
  exit 1
fi

SRC_SHA="$(sha256_file "$SRC")"
SRC_SIZE="$(file_size "$SRC")"
if [ "$SRC_SHA" != "$EXPECTED_SRC_SHA" ] || [ "$SRC_SIZE" -ne 602112 ]; then
  echo "❌ abl_hw865870unlock.elf 校验失败！" >&2
  echo "   实际: $SRC_SHA (${SRC_SIZE} B)" >&2
  echo "   期望: $EXPECTED_SRC_SHA (602112 B)" >&2
  exit 1
fi

echo "✅ 源文件校验通过，正在零填充生成 4 MB 镜像..."
cp "$SRC" "$DST"
python3 - "$DST" <<'PY'
import sys, os
p = sys.argv[1]
target = 4 * 1024 * 1024
sz = os.path.getsize(p)
assert sz < target, f"unexpected size {sz}"
with open(p, "ab") as f:
    f.write(b"\x00" * (target - sz))
PY

DST_SHA="$(sha256_file "$DST")"
DST_SIZE="$(file_size "$DST")"
if [ "$DST_SHA" != "$EXPECTED_DST_SHA" ] || [ "$DST_SIZE" -ne 4194304 ]; then
  echo "❌ 生成的 abl-unlock-4m.img 哈希异常，已删除！" >&2
  rm -f "$DST"
  exit 1
fi

echo "✅ 成功生成并校验通过: $DST"
echo "   大小: $DST_SIZE 字节 (4 MB)"
echo "   SHA-256: $DST_SHA"
