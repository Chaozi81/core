#!/bin/sh
# bin/pi-feed.sh — pi-feed 转发 shim。真身在独立仓库 extensions/pi-feed。
# 事件源：外部 bot / 同事 / 定时脚本 / worker 回传，都经这里写进同一个 DB。
set -u

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TARGET="$DIR/../extensions/pi-feed/bin/pi-feed.sh"

if [ ! -f "$TARGET" ]; then
	echo "pi-feed: 找不到真身脚本:" >&2
	echo "  $TARGET" >&2
	echo "先拉取依赖仓库:" >&2
	echo "  git clone https://github.com/Chaozi81/pi-feed.git extensions/pi-feed" >&2
	exit 127
fi

exec "$TARGET" "$@"
