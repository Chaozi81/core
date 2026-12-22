#!/usr/bin/env bash
# spawn-worker.sh — 为任务派 worker（herdr tab 内 pi），按 thread 复用 tab 和 pi session
#
# 用法: spawn-worker.sh <task-id>
#
# 行为（一条自动路径，没有手动开关）:
#   1. 读 task meta（profile/cwd/thread_id）与 thread meta
#   2. 状态门: queued|activated 正常派发；running 时看该 pane 的 pi 活着→thread_busy，
#      死了→断线自愈（续 report.md / 拉起后补做）；done|cancelled 拒绝
#   3. 组 prompt: task.md + brief.md + 回传块 → state/tasks/<id>/prompt.md
#   4. 找 worker（按 thread）:
#      - pane 里 pi 还在 → herdr agent prompt 注入短指令（不新建 tab）
#      - pane 在但 pi 已退 → 同 pane herdr agent start，带 --session-id <thread-id> @prompt.md
#      - tab 不在 → herdr tab create(label=thread-id) → agent start 同上
#   5. 更新 thread meta（tab/pane/agent/session_started/tasks/touch）
#   6. task 状态推进到 running
#
# 环境变量:
#   HERDR_BIN_PATH   herdr 可执行文件，默认 herdr
#   SPAWN_FALLBACK   herdr 不可用时的行为: error(默认) | direct（前台直启 pi，阻塞）
#   PI_PROFILES_ROOT profile 根目录，默认 <core>/profiles
#   TASK_ROOT / THREAD_ROOT  状态根目录
#
# 输出: 单行 JSON {ok, task_id, thread_id, tab_id, pane_id, agent, action}

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TASK_SH="$ROOT/bin/task.sh"
THREAD_SH="$ROOT/bin/thread.sh"
PROFILES_ROOT="${PI_PROFILES_ROOT:-$ROOT/profiles}"
TASK_ROOT="${TASK_ROOT:-$ROOT/state/tasks}"
THREAD_ROOT="${THREAD_ROOT:-$ROOT/state/threads}"
export TASK_ROOT THREAD_ROOT

TASK_ID=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*)        echo "spawn-worker: 未知选项 $1" >&2; exit 2 ;;
    *)         [ -z "$TASK_ID" ] || { echo "spawn-worker: 多余参数 $1" >&2; exit 2; }; TASK_ID="$1"; shift ;;
  esac
done
[ -n "$TASK_ID" ] || { sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

json_str() {
  local v="${1-}"
  if [ -z "$v" ]; then printf 'null'; else
    v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//$'\n'/ }"; v="${v//$'\r'/}"
    printf '"%s"' "$v"
  fi
}
OUT_THREAD=""; OUT_TAB=""; OUT_PANE=""; OUT_AGENT=""; OUT_ACTION=""
emit_ok() { # action
  printf '{"ok":true,"task_id":%s,"thread_id":%s,"tab_id":%s,"pane_id":%s,"agent":%s,"action":%s}\n' \
    "$(json_str "$TASK_ID")" "$(json_str "$OUT_THREAD")" "$(json_str "$OUT_TAB")" \
    "$(json_str "$OUT_PANE")" "$(json_str "$OUT_AGENT")" "$(json_str "$1")"
}
fail() { # code, error
  printf '{"ok":false,"task_id":%s,"thread_id":%s,"code":%s,"error":%s}\n' \
    "$(json_str "$TASK_ID")" "$(json_str "$OUT_THREAD")" "$(json_str "$1")" "$(json_str "$2")"
  exit 1
}

to_win() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

TASK_DIR="$TASK_ROOT/$TASK_ID"
[ -d "$TASK_DIR" ] || fail "no_such_task" "任务目录不存在: $TASK_DIR"
META_FILE="$TASK_DIR/meta.json"
[ -f "$META_FILE" ] || fail "no_meta" "缺少 meta.json: $META_FILE"

meta_field() {
  node -e 'const fs=require("fs");try{const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=m[process.argv[2]];process.stdout.write(v==null?"":String(Array.isArray(v)?v.join(","):v));}catch{}' "$META_FILE" "$1"
}

PROFILE="$(meta_field profile)"
CWD="$(meta_field cwd)"
STATUS="$(meta_field status)"
OUT_THREAD="$(meta_field thread_id)"
[ -n "$PROFILE" ] || fail "no_profile" "meta.json 缺 profile 字段"
[ -n "$CWD" ] || CWD="$ROOT"
[ -d "$CWD" ] || fail "cwd_missing" "cwd 不存在: $CWD"
[ -n "$OUT_THREAD" ] || fail "no_thread" "meta.json 缺 thread_id 字段（用新 task.sh 创建任务）"
[ -d "$THREAD_ROOT/$OUT_THREAD" ] || fail "no_thread_dir" "thread 目录不存在: $THREAD_ROOT/$OUT_THREAD"
THREAD_ID="$OUT_THREAD"

thread_field() { "$THREAD_SH" get "$THREAD_ID" --field "$1" 2>/dev/null || true; }

# --- 状态门 ---------------------------------------------------------------
case "$STATUS" in
  queued|activated) ;;
  running) ;;  # 下面按 pane 存活判断：活→thread_busy，死→断线自愈
  done|cancelled) fail "bad_status" "任务已终态 ($STATUS)，不能再派发" ;;
  *) fail "bad_status" "未知状态: $STATUS" ;;
esac

# --- herdr 工具 -------------------------------------------------------------
HERDR_BIN="${HERDR_BIN_PATH:-herdr}"
herdr_ok() { command -v "$HERDR_BIN" >/dev/null 2>&1 || [ -x "$HERDR_BIN" ]; }
HERDR_READY=0
herdr_ok && [ "${HERDR_ENV:-}" = "1" ] && HERDR_READY=1

# 从 herdr agent list 查某个 pane 的 agent 状态：输出 "agent_name\tagent_status"（不在则空）
pane_agent() { # pane_id
  "$HERDR_BIN" agent list 2>/dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const j=JSON.parse(s);const as=j.result?.agents||[];
        const a=as.find(x=>x.pane_id===process.argv[1]);
        if(a) process.stdout.write((a.name||a.agent||"")+"\t"+(a.agent_status||"unknown"));
      }catch{}});' "$1" 2>/dev/null || true
}
# 从 herdr agent list 查某 tab 的 pane：输出 "pane_id\tagent_status"（不在则空）
tab_pane() { # tab_id
  "$HERDR_BIN" agent list 2>/dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const j=JSON.parse(s);const as=j.result?.agents||[];
        const a=as.find(x=>x.tab_id===process.argv[1]);
        if(a) process.stdout.write((a.pane_id||"")+"\t"+(a.agent_status||"unknown"));
      }catch{}});' "$1" 2>/dev/null || true
}
# pane 列表里存在？输出 tab_id
pane_tab() { # pane_id
  "$HERDR_BIN" pane list 2>/dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const j=JSON.parse(s);const ps=j.result?.panes||j.panes||[];
        const p=ps.find(x=>x.pane_id===process.argv[1]);
        if(p) process.stdout.write((p.tab_id||"")+"\t"+(p.agent||""));
      }catch{}});' "$1" 2>/dev/null || true
}
# 自愈检查：report.md 是否存在且非空
report_done() { [ -s "$TASK_DIR/report.md" ]; }

# --- 已有 worker 探测 -------------------------------------------------------
REC_TAB="$(thread_field tab_id)"
REC_PANE="$(thread_field pane_id)"
LIVE_PANE=""; LIVE_STATUS=""
if [ "$HERDR_READY" = 1 ] && [ -n "$REC_PANE" ]; then
  PA="$(pane_agent "$REC_PANE")"
  if [ -n "$PA" ]; then
    LIVE_PANE="$REC_PANE"
    LIVE_STATUS="${PA#*$'\t'}"
  fi
fi

# 任务 running（重复激活）：活着的 worker 在跑 → thread_busy；否则断线自愈
if [ "$STATUS" = "running" ]; then
  if [ -n "$LIVE_PANE" ]; then
    fail "thread_busy" "thread $THREAD_ID 上任务 $TASK_ID 仍在 running（worker 活着，pane=$LIVE_PANE）"
  fi
  # 断线任务：report.md 已存在 → 补 done + 补发 internal 事件，直接成功结束
  if report_done; then
    "$TASK_SH" write-report "$TASK_ID" --file "$TASK_DIR/report.md" >/dev/null 2>&1 || true
    "$THREAD_SH" log "$THREAD_ID" task_done --note "recovered report $TASK_ID" >/dev/null 2>&1 || true
    OUT_ACTION="recovered_done"
    emit_ok "$OUT_ACTION"
    exit 0
  fi
  # 没有 report.md：走下面的拉起/注入，由 worker 重做或续做
fi

# --- 组 prompt --------------------------------------------------------------
PROMPT_FILE="$TASK_DIR/prompt.md"
REPORT_FILE="$TASK_DIR/report.md"
REPORT_WIN="$(to_win "$REPORT_FILE")"
TASK_SH_WIN="$(to_win "$TASK_SH")"
PROMPT_WIN="$(to_win "$PROMPT_FILE")"
PROFILE_DIR="$PROFILES_ROOT/$PROFILE"
[ -f "$PROFILE_DIR/settings.json" ] || fail "no_profile_dir" "profile 不存在: $PROFILE_DIR"
[ -f "$PROFILE_DIR/APPEND_SYSTEM.md" ] || fail "no_context" "缺少 $PROFILE_DIR/APPEND_SYSTEM.md"
PROFILE_WIN="$(to_win "$PROFILE_DIR")"
CWD_WIN="$(to_win "$CWD")"

SESSION_STARTED="$(thread_field session_started)"
IS_CONTINUE=0
[ "$SESSION_STARTED" = "true" ] && IS_CONTINUE=1

{
  if [ "$IS_CONTINUE" = 1 ]; then
    printf '## 续作说明\n\n这是会话线 `%s` 上的新任务（之前上下文已在本会话中）。本次任务 id: %s\n\n' "$THREAD_ID" "$TASK_ID"
  fi
  [ -f "$TASK_DIR/task.md" ] && { cat "$TASK_DIR/task.md"; printf '\n\n'; }
  [ -f "$TASK_DIR/brief.md" ] && { printf '## 简报\n\n'; cat "$TASK_DIR/brief.md"; printf '\n\n'; }
  if [ "$STATUS" = "running" ] && ! report_done; then
    printf '## 断线续作\n\n上一个任务没回传（worker 中途退出）。先确认当前任务状态，继续或重做未完成部分。\n\n'
  fi
  cat <<EOF
---

## 结束前必须回传 (强制, 最后一步)

任务 id: $TASK_ID
会话线 thread id: $THREAD_ID

1) 写报告文件: $REPORT_WIN
   必须包含: 做了什么 / 结论与产出 / 验证证据 (命令与关键输出) / 遗留问题与风险。

2) 落库并回传 router:
   调 task_report 工具 {task_id: "$TASK_ID", report: <报告正文>}
   (等价于 "$TASK_SH_WIN" write-report $TASK_ID --file "$REPORT_WIN"
    = 写 report.md + set-status done + pi-feed add --trust internal --source $TASK_ID)

task_report 失败就重试; 回传成功前不要结束任务。
EOF
} > "$PROMPT_FILE" || fail "prompt_failed" "生成 prompt 失败: $PROMPT_FILE"

# 注入给活会话的短指令（不粘贴全文）
INJECT_TEXT="新任务 $TASK_ID（续作，会话线 $THREAD_ID）：读 $PROMPT_WIN 执行，完成后调 task_report {task_id: \"$TASK_ID\"} 回传。"

# 续作老会话（thread 已有 session）启动时带 --session-id；首次也带（pi 没有该 id 时新建）
SESSION_ARGS=(--session-id "$THREAD_ID")

# --- herdr 不可用时的兜底 ---------------------------------------------------
if [ "$HERDR_READY" != 1 ]; then
  case "${SPAWN_FALLBACK:-error}" in
    direct)
      if [ "$STATUS" = "queued" ]; then "$TASK_SH" set-status "$TASK_ID" activated --note "spawn direct" >/dev/null || true; fi
      if [ "$STATUS" != "running" ]; then "$TASK_SH" set-status "$TASK_ID" running --note "spawn direct" >/dev/null || true; fi
      "$THREAD_SH" append-task "$THREAD_ID" "$TASK_ID" >/dev/null || true
      "$THREAD_SH" set "$THREAD_ID" session_started true >/dev/null || true
      "$THREAD_SH" log "$THREAD_ID" task_started --note "direct $TASK_ID" >/dev/null || true
      cd "$CWD" && exec pi --agent-dir "$PROFILE_WIN" "${SESSION_ARGS[@]}" "@$PROMPT_WIN"
      ;;
    *)
      fail "herdr_unavailable" "herdr 不可用 (HERDR_ENV=${HERDR_ENV:-} bin=$HERDR_BIN); 设 SPAWN_FALLBACK=direct 可前台直启"
      ;;
  esac
fi

# --- 按 thread 找 / 建 worker ----------------------------------------------
ACTION=""
if [ -n "$LIVE_PANE" ]; then
  # 活会话注入（pi 正在工作会自动排 followUp，不打断）
  REC_TAB="${REC_TAB:-$(pane_tab "$REC_PANE" | cut -f1)}"
  AGENT_NAME="$(thread_field agent)"
  [ -n "$AGENT_NAME" ] || AGENT_NAME="$THREAD_ID"
  INJ="$("$HERDR_BIN" agent prompt "$REC_PANE" "$INJECT_TEXT" 2>&1)" || {
    # 尝试用 agent 名再试一次（herdr 接受 pane id 或 agent 名）
    INJ="$("$HERDR_BIN" agent prompt "$AGENT_NAME" "$INJECT_TEXT" 2>&1)" || fail "prompt_inject_failed" "$INJ"
  }
  OUT_PANE="$LIVE_PANE"; OUT_TAB="$REC_TAB"; OUT_AGENT="$AGENT_NAME"; ACTION="prompt_injected"
else
  # 找一个可用的 pane：记录的在 → 同 tab 里；不在 → 新建 tab
  TARGET_PANE=""
  TARGET_TAB=""
  if [ -n "$REC_PANE" ]; then
    PT="$(pane_tab "$REC_PANE")"
    if [ -n "$PT" ]; then
      TARGET_PANE="$REC_PANE"; TARGET_TAB="${PT%%$'\t'*}"
    fi
  fi
  CHILD_ARGS=(--agent-dir "$PROFILE_WIN" "${SESSION_ARGS[@]}" "@$PROMPT_WIN")
  if [ -n "$TARGET_PANE" ]; then
    # pane 还在（空 shell）：同 pane 用 herdr agent start 拉起 pi，续 session
    "$HERDR_BIN" agent start "$THREAD_ID" --kind pi --pane "$TARGET_PANE" --timeout 20000 \
      -- "${CHILD_ARGS[@]}" >/dev/null 2>&1 || {
        DETECTED=0
        for _ in $(seq 1 30); do
          [ -n "$(pane_agent "$TARGET_PANE")" ] && { DETECTED=1; break; }
          sleep 0.5
        done
        [ "$DETECTED" = 1 ] || fail "agent_start_failed" "herdr 未认出 pi（tab=$TARGET_TAB pane=$TARGET_PANE）"
      }
    OUT_PANE="$TARGET_PANE"; OUT_TAB="$TARGET_TAB"; ACTION="restarted_in_pane"
  else
    # 新建 tab（label = thread-id）
    WS="${HERDR_WORKSPACE_ID:-}"
    if [ -z "$WS" ] && [[ "${HERDR_PANE_ID:-}" =~ ^(w[0-9]+): ]]; then WS="${BASH_REMATCH[1]}"; fi
    [ -n "$WS" ] || fail "no_workspace" "拿不到 HERDR_WORKSPACE_ID（需在 herdr pane 内运行）"
    TAB_JSON="$("$HERDR_BIN" tab create --workspace "$WS" --cwd "$CWD_WIN" --label "$THREAD_ID" --no-focus 2>&1)" \
      || fail "tab_create_failed" "$TAB_JSON"
    PARSED="$(printf '%s' "$TAB_JSON" | node -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        try { const d=JSON.parse(s); const r=d.result||{}; const t=r.tab||{};
          process.stdout.write((t.tab_id||"")+"\n"+((r.root_pane||{}).pane_id||"")); }
        catch {} });' 2>/dev/null || true)"
    TARGET_TAB="$(printf '%s\n' "$PARSED" | sed -n 1p)"
    TARGET_PANE="$(printf '%s\n' "$PARSED" | sed -n 2p)"
    if [[ ! "$TARGET_TAB" =~ ^w[0-9]+:t[0-9A-Za-z]+$ ]]; then
      TARGET_TAB="$(printf '%s' "$TAB_JSON" | grep -o '"tab_id":"[^"]*"' | head -1 | sed 's/.*:"//; s/"$//' || true)"
      TARGET_PANE="$(printf '%s' "$TAB_JSON" | grep -o '"pane_id":"[^"]*"' | head -1 | sed 's/.*:"//; s/"$//' || true)"
    fi
    [[ "$TARGET_TAB" =~ ^w[0-9]+:t[0-9A-Za-z]+$ ]] || fail "tab_parse_failed" "$TAB_JSON"
    [[ "$TARGET_PANE" =~ ^w[0-9]+:p[0-9A-Za-z]+$ ]] || fail "pane_parse_failed" "$TAB_JSON"
    "$HERDR_BIN" agent start "$THREAD_ID" --kind pi --pane "$TARGET_PANE" --timeout 20000 \
      -- "${CHILD_ARGS[@]}" >/dev/null 2>&1 || {
        DETECTED=0
        for _ in $(seq 1 30); do
          [ -n "$(pane_agent "$TARGET_PANE")" ] && { DETECTED=1; break; }
          sleep 0.5
        done
        [ "$DETECTED" = 1 ] || fail "agent_start_failed" "herdr 未认出 pi（tab=$TARGET_TAB pane=$TARGET_PANE）"
      }
    OUT_PANE="$TARGET_PANE"; OUT_TAB="$TARGET_TAB"; ACTION="new_tab"
  fi
  OUT_AGENT="$THREAD_ID"
fi

# --- 状态更新 ---------------------------------------------------------------
"$THREAD_SH" append-task "$THREAD_ID" "$TASK_ID" >/dev/null || true
"$THREAD_SH" set "$THREAD_ID" tab_id "$(json_str "$OUT_TAB")" >/dev/null || true
"$THREAD_SH" set "$THREAD_ID" pane_id "$(json_str "$OUT_PANE")" >/dev/null || true
"$THREAD_SH" set "$THREAD_ID" agent "$(json_str "$OUT_AGENT")" >/dev/null || true
[ "$SESSION_STARTED" = "true" ] || "$THREAD_SH" set "$THREAD_ID" session_started true >/dev/null || true
"$THREAD_SH" touch "$THREAD_ID" >/dev/null || true
"$THREAD_SH" log "$THREAD_ID" task_started --note "$ACTION $TASK_ID" >/dev/null || true

if [ "$STATUS" != "running" ]; then
  case "$STATUS" in
    queued)
      "$TASK_SH" set-status "$TASK_ID" activated --note "spawn" >/dev/null \
        || fail "status_update_failed" "无法置 activated（当前=$STATUS）"
      ;;
    activated) ;;
  esac
  "$TASK_SH" set-status "$TASK_ID" running --note "worker spawned $ACTION tab=$OUT_TAB pane=$OUT_PANE" >/dev/null \
    || fail "status_update_failed" "worker 已起但状态写入失败"
fi

emit_ok "$ACTION"
