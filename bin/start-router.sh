#!/usr/bin/env bash
# start-router.sh — 启动路由层 pi（独立 agent-dir profile）
#
# 用法:
#   bin/start-router.sh [pi 参数...]
#   bin/start-router.sh -c              # 继续 router 上次会话
#
# 行为:
#   - 强制 --agent-dir <profiles>/router（隔离 settings/tools/extensions/sessions）
#   - 强制 --no-context-files（避免 cwd 的 AGENTS.md/.pi 污染路由上下文）
#   - 强制 cd 到 core 根（工作目录 = core，不是调用方 cwd）
#   - 其余参数原样透传给 pi
#
# 环境变量:
#   PI_PROFILES_ROOT    profile 根目录，默认 <core>/profiles
#   ROUTER_PROFILE      指定 profile 名，默认 router
#
# 前置检查:
#   - profile 目录存在 settings.json
#   - auth.json 存在（不自动复制；见 docs/spec/routing-design.md §7）
#   - extensions/pi-feed 存在（事件入口依赖，已随项目内嵌）

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILES_ROOT="${PI_PROFILES_ROOT:-$ROOT/profiles}"
PROFILE_NAME="${ROUTER_PROFILE:-router}"
PROFILE_DIR="$PROFILES_ROOT/$PROFILE_NAME"

# Windows 原生 pi 需要 C:/... 形式；Git Bash 下 cygpath -m；其他平台原样
to_abs() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

if [ ! -d "$PROFILE_DIR" ]; then
  echo "[router] ERROR: profile 目录不存在: $PROFILE_DIR" >&2
  echo "[router] 先建 profile: cp -r $ROOT/profiles/router \"$PROFILE_DIR\"（或见 docs/spec/routing-design.md §2）" >&2
  exit 1
fi
if [ ! -f "$PROFILE_DIR/settings.json" ]; then
  echo "[router] ERROR: 缺少 settings.json: $PROFILE_DIR/settings.json" >&2
  exit 1
fi
if [ ! -f "$PROFILE_DIR/APPEND_SYSTEM.md" ]; then
  echo "[router] WARN: 缺少 APPEND_SYSTEM.md: $PROFILE_DIR/APPEND_SYSTEM.md" >&2
fi
if [ ! -f "$PROFILE_DIR/auth.json" ]; then
  echo "[router] WARN: 缺少 auth.json: $PROFILE_DIR/auth.json" >&2
  echo "[router] WARN: 需从 ~/.pi/agent/auth.json 复制或硬链接" >&2
fi
if [ ! -f "$ROOT/extensions/pi-feed/index.ts" ]; then
  echo "[router] WARN: 缺少 pi-feed 扩展: $ROOT/extensions/pi-feed/index.ts" >&2
fi

PROFILE_WIN="$(to_abs "$PROFILE_DIR")"

# 以 core 为会话起始目录（会话分组、@路径、相对路径都从这里解析）
cd "$ROOT"

exec pi --agent-dir "$PROFILE_WIN" --no-context-files "$@"
