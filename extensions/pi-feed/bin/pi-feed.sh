#!/bin/sh
# pi-feed 薄包装: 解析符号链接定位真实目录后 exec node 直跑 TS
# 每行尾的 `#` 注释是 CRLF 兜底: 文件若被写成 CRLF, 行尾 \r 会落进注释被忽略,
# 否则 \r 会并进变量值, 令 DIR 变成 bin\r 并触发
# MODULE_NOT_FOUND ".../bin\r/pi-feed.ts"。
SELF="$(readlink -f "$0" 2>/dev/null || echo "$0")" # crlf-guard
DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)" # crlf-guard
exec node "$DIR/pi-feed.ts" "$@" # crlf-guard
