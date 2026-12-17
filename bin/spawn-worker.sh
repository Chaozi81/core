#!/usr/bin/env bash
# spawn-worker.sh — 为任务起一个 worker（herdr tab 内 pi），支持重复启动
#
# 用法: spawn-worker.sh <task-id> [选项]
#   --reattach       任务已是 running 时先检查原 worker 是否存活；存活则复用，不回新建
#   --fresh          忽略已有 running 状态，强制新建 worker（旧 worker 不杀，改由人工处理）
#
# 行为:
#   1. 读 state/tasks/<id>/meta.json（profile/cwd）
#   2. 已验证 gate：status 必须是 queued|activated（或 --reattach 下 running）
#   3. 组 prompt = task.md + brief.md + 强制报告指令块 → state/tasks/<id>/prompt.md
#   4. herdr tab create → herdr agent start（pi --agent-dir <profile> ...）
#   5. task.sh set-status running
#   6. 输出单行 JSON {ok, task_id, tab_id, pane_id, agent}
#
# 重复启动 / 会话关闭后重启:
#   - 状态权威在文件状态机（不是 pi session 历史）
#   - worker 中断后状态停在 running（进程死了没人写 done）
#   - `--reattach` 检查 herdr 里该 tab/pane 是否还有 pi 进程:
#       存活 → 复用该 tab，不重复起（打印原 tab/pane）
#       已退出 → 清掉死 tab（可选 --keep-tab），重新起 worker，状态保持 running
#   - `task.sh set-status <id> reset` 可把 running/failed 打回 queued 再正常启动
#
# 环境变量:
#   HERDR_BIN_PATH   herdr 可执行文件，默认 herdr
#   SPAWN_FALLBACK  herdr 不可用时的行为: error(默认) | direct（前台直启 pi，阻塞）
#   PI_PROFILES_ROOT profile 根目录，默认 <core>/profiles

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TASK_SH="$ROOT/bin/task.sh"
PROFILES_ROOT="${PI_PROFILES_ROOT:-$ROOT/profiles}"

TASK_ID=""
REATTACH=0
FRESH=0
KEEP_TAB=0

usage() { sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --reattach) REATTACH=1; shift ;;
    --fresh)    FRESH=1; shift ;;
    --keep-tab) KEEP_TAB=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    -*)         echo "spawn-worker: 未知选项 $1" >&2; exit 2 ;;
    *)          [ -z "$TASK_ID" ] || { echo "spawn-worker: 多余参数 $1" >&2; exit 2; }; TASK_ID="$1"; shift ;;
  esac
done

[ -n "$TASK_ID" ] || { usage >&2; exit 2; }

json_str() {
  local v="${1-}"
  if [ -z "$v" ]; then printf 'null'; else
    v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//$'\n'/ }"; v="${v//$'\r'/}"
    printf '"%s"' "$v"
  fi
}
fail() { # code, error
  printf '{"ok":false,"task_id":%s,"code":%s,"error":%s}\n' \
    "$(json_str "$TASK_ID")" "$(json_str "$1")" "$(json_str "$2")"
  exit 1
}

to_win() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

TASK_DIR="$ROOT/state/tasks/$TASK_ID"
[ -d "$TASK_DIR" ] || fail "no_such_task" "任务目录不存在: $TASK_DIR"
META_FILE="$TASK_DIR/meta.json"
[ -f "$META_FILE" ] || fail "no_meta" "缺少 meta.json: $META_FILE"

meta_field() {
  node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=m[process.argv[2]];process.stdout.write(v==null?"":String(Array.isArray(v)?v.join(","):v));' "$META_FILE" "$1" 2>/dev/null || true
}

PROFILE="$(meta_field profile)"
CWD="$(meta_field cwd)"
STATUS="$(meta_field status)"
[ -n "$PROFILE" ] || fail "no_profile" "meta.json 缺 profile 字段"
[ -n "$CWD" ] || CWD="$ROOT"
[ -d "$CWD" ] || fail "cwd_missing" "cwd 不存在: $CWD"

# --- 状态门 ---------------------------------------------------------------
if [ "$REATTACH" = 1 ]; then
  [ "$STATUS" = "running" ] || fail "bad_status" "reattach 要求 status=running，当前=$STATUS"
elif [ "$FRESH" = 1 ]; then
  case "$STATUS" in
    queued|activated|running|failed) ;;
    *) fail "bad_status" "fresh 不接受 status=$STATUS（done/cancelled 不能重跑）" ;;
  esac
else
  # router 可以先 set-status activated 再调用；queued 直启也接受
  case "$STATUS" in
    queued|activated) ;;
    *) fail "bad_status" "要求 status=queued|activated，当前=$STATUS；用 --reattach 或先 set-status reset" ;;
  esac
fi

# --- herdr tab 检查（reattach 时找原 worker） -----------------------------
HERDR_BIN="${HERDR_BIN_PATH:-herdr}"
herdr_ok() { command -v "$HERDR_BIN" >/dev/null 2>&1 || [ -x "$HERDR_BIN" ]; }

find_tab_for_task() {
  # 约定: tab label = task-id；agent 名 = task-id
  # tab list 的条目不带 root_pane → 用 pane list 由 tab_id 反查 pane_id
  local tabs panes
  tabs="$("$HERDR_BIN" tab list 2>/dev/null || true)"
  panes="$("$HERDR_BIN" pane list 2>/dev/null || true)"
  TAB_JSON="$tabs" PANE_JSON="$panes" node -e '
    const id=process.argv[1];
    const parse=(s)=>{try{const j=JSON.parse(s);return j.result||j||{};}catch{return {};}};
    const tabs=parse(process.env.TAB_JSON).tabs||[];
    const panes=parse(process.env.PANE_JSON).panes||[];
    const t=tabs.find(x=>x.label===id);
    if(!t) return;
    const p=panes.find(x=>x.tab_id===t.tab_id);
    process.stdout.write(t.tab_id+"\t"+(p?.pane_id||""));' "$TASK_ID" 2>/dev/null || true
}

tab_alive() { # tab_id
  local out
  out="$("$HERDR_BIN" agent list 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q "\"tab_id\":\"$1\""
}
if [ "$REATTACH" = 1 ] && herdr_ok; then
  FOUND="$(find_tab_for_task)"
  OLD_TAB="${FOUND%%$'\t'*}"
  OLD_PANE="${FOUND#*$'\t'}"
  if [ -n "$OLD_TAB" ]; then
    if tab_alive "$OLD_TAB"; then
      # 活着的 tab 可能只是空壳（agent 已退出但 pane 还在）→ 再确认 pane 里确实有 pi
      PANE_HAS_PI="$("$HERDR_BIN" pane list 2>/dev/null | node -e '
        let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
          try{const j=JSON.parse(s);const ps=j.result?.panes||j.panes||[];
            const p=ps.find(x=>x.pane_id===process.argv[1]);
            if(p&&p.agent) process.stdout.write("yes");}catch{}});' "$OLD_PANE" 2>/dev/null || true)"
      if [ "$PANE_HAS_PI" = yes ]; then
        printf '{"ok":true,"task_id":%s,"tab_id":%s,"pane_id":%s,"agent":%s,"reused":true}\n' \
          "$(json_str "$TASK_ID")" "$(json_str "$OLD_TAB")" "$(json_str "$OLD_PANE")" "$(json_str "$TASK_ID")"
        exit 0
      fi
    fi
    # agent 已死：清掉死 tab（保留则由调用方决定）再重起
    if [ "$KEEP_TAB" = 0 ]; then "$HERDR_BIN" tab close "$OLD_TAB" >/dev/null 2>&1 || true; fi
  fi
  # 无 tab 也无 agent → 落到下面的新建流程（reattach 语义 = "没在跑就再起"）
fi

# --- 组 prompt --------------------------------------------------------------
PROMPT_FILE="$TASK_DIR/prompt.md"
REPORT_FILE="$TASK_DIR/report.md"
REPORT_WIN="$(to_win "$REPORT_FILE")"
TASK_SH_WIN="$(to_win "$TASK_SH")"

{
  [ -f "$TASK_DIR/task.md" ] && { cat "$TASK_DIR/task.md"; printf '\n\n'; }
  [ -f "$TASK_DIR/brief.md" ] && { printf '## 简报\n\n'; cat "$TASK_DIR/brief.md"; printf '\n\n'; }
  cat <<EOF
---

## 结束前必须回传 (强制, 最后一步)

任务 id: $TASK_ID

1) 写报告文件: $REPORT_WIN
   必须包含: 做了什么 / 结论与产出 / 验证证据 (命令与关键输出) / 遗留问题与风险。

2) 落库并回传 router:
   调 task_report 工具 {task_id: "$TASK_ID", report: <报告正文>}
   (等价于 "$TASK_SH_WIN" write-report $TASK_ID --file "$REPORT_WIN"
    = 写 report.md + set-status done + pi-feed add --trust internal --source $TASK_ID)

task_report 失败就重试; 回传成功前不要结束任务。
EOF
} > "$PROMPT_FILE" || fail "prompt_failed" "生成 prompt 失败: $PROMPT_FILE"

PROFILE_DIR="$PROFILES_ROOT/$PROFILE"
[ -f "$PROFILE_DIR/settings.json" ] || fail "no_profile_dir" "profile 不存在: $PROFILE_DIR"
[ -f "$PROFILE_DIR/APPEND_SYSTEM.md" ] || fail "no_context" "缺少 $PROFILE_DIR/APPEND_SYSTEM.md"
PROFILE_WIN="$(to_win "$PROFILE_DIR")"
PROMPT_WIN="$(to_win "$PROMPT_FILE")"
CWD_WIN="$(to_win "$CWD")"

# worker 参数：profile 隔离；仅 worker-wide（唯一 worker profile）保留默认会话
CHILD_ARGS=(--agent-dir "$PROFILE_WIN")
CHILD_ARGS+=("@$PROMPT_WIN")

# --- herdr 不可用时的兜底 ---------------------------------------------------
if ! herdr_ok || [ "${HERDR_ENV:-}" != "1" ]; then
  case "${SPAWN_FALLBACK:-error}" in
    direct)
      cd "$CWD" && exec pi "${CHILD_ARGS[@]}"
      ;;
    *)
      fail "herdr_unavailable" "herdr 不可用 (HERDR_ENV=${HERDR_ENV:-} bin=$HERDR_BIN); 设 SPAWN_FALLBACK=direct 可前台直启"
      ;;
  esac
fi

# --- 建 tab + 起 pi ---------------------------------------------------------
WS="${HERDR_WORKSPACE_ID:-}"
if [ -z "$WS" ] && [[ "${HERDR_PANE_ID:-}" =~ ^(w[0-9]+): ]]; then WS="${BASH_REMATCH[1]}"; fi
[ -n "$WS" ] || fail "no_workspace" "拿不到 HERDR_WORKSPACE_ID（需在 herdr pane 内运行）"

TAB_JSON="$("$HERDR_BIN" tab create --workspace "$WS" --cwd "$CWD_WIN" --label "$TASK_ID" --no-focus 2>&1)" \
  || fail "tab_create_failed" "$TAB_JSON"

PARSED="$(printf '%s' "$TAB_JSON" | node -e '
  let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
    try { const d=JSON.parse(s); const r=d.result||{}; const t=r.tab||{};
      process.stdout.write((t.tab_id||"")+"\n"+((r.root_pane||{}).pane_id||"")); }
    catch { /* fall through to sed parser */ }
  });' 2>/dev/null || true)"
TAB_ID="$(printf '%s\n' "$PARSED" | sed -n 1p)"
PANE_ID="$(printf '%s\n' "$PARSED" | sed -n 2p)"
if [[ ! "$TAB_ID" =~ ^w[0-9]+:t[0-9A-Za-z]+$ ]]; then
  TAB_ID="$(printf '%s' "$TAB_JSON" | grep -o '"tab_id":"[^"]*"' | head -1 | sed 's/.*:"//; s/"$//' || true)"
  PANE_ID="$(printf '%s' "$TAB_JSON" | grep -o '"pane_id":"[^"]*"' | head -1 | sed 's/.*:"//; s/"$//' || true)"
fi
[[ "$TAB_ID" =~ ^w[0-9]+:t[0-9A-Za-z]+$ ]] || fail "tab_parse_failed" "$TAB_JSON"
[[ "$PANE_ID" =~ ^w[0-9]+:p[0-9A-Za-z]+$ ]] || fail "pane_parse_failed" "$TAB_JSON"

# 从 --label 到 --no-focus 的 herdr 细节以现装 herdr 为准；失败时 tab 保留便于排查
if ! "$HERDR_BIN" agent start "$TASK_ID" --kind pi --pane "$PANE_ID" --timeout 8000 \
      -- "${CHILD_ARGS[@]}" >/dev/null 2>&1; then
  # pi 带 prompt 立即 working，herdr 的 idle 绑定可能超时；检测 pane 里认出 pi 即可
  DETECTED=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    "$HERDR_BIN" agent list 2>/dev/null | grep -q "\"pane_id\":\"$PANE_ID\"" && { DETECTED=1; break; }
    sleep 0.5
  done
  [ "$DETECTED" = 1 ] || fail "agent_start_failed" "herdr 未认出 pi（tab=$TAB_ID pane=$PANE_ID）"
fi

# --- 状态更新 ---------------------------------------------------------------
if [ "$STATUS" != "running" ]; then
  # 允许从 queued/activated/failed 走到 running：必要时先补到 activated
  case "$STATUS" in
    queued)
      "$TASK_SH" set-status "$TASK_ID" activated --note "spawn" >/dev/null \
        || fail "status_update_failed" "无法置 activated（当前=$STATUS）"
      ;;
    activated) ;;
    failed)
      "$TASK_SH" set-status "$TASK_ID" reset --note "spawn retry" >/dev/null || true
      "$TASK_SH" set-status "$TASK_ID" activated --note "spawn retry" >/dev/null || true
      ;;
  esac
  "$TASK_SH" set-status "$TASK_ID" running --note "worker spawned tab=$TAB_ID pane=$PANE_ID" >/dev/null \
    || fail "status_update_failed" "worker 已起但状态写入失败"
fi

printf '{"ok":true,"task_id":%s,"tab_id":%s,"pane_id":%s,"agent":%s,"reused":false}\n' \
  "$(json_str "$TASK_ID")" "$(json_str "$TAB_ID")" "$(json_str "$PANE_ID")" "$(json_str "$TASK_ID")"
