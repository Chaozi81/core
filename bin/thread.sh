#!/usr/bin/env bash
# thread.sh — 会话线（thread）唯一读写入口（文件状态，thread-id = pi session id）
#
# 用法: thread.sh <命令> [参数...]
#   create --task <task-id> [--id <thread-id>] --profile <p> --cwd <path>
#                                    新建 thread（默认 id = task-id；已存在则复用并挂任务）
#   get <thread-id> [--field <name>] [--computed-status]
#                                    默认输出 meta.json 原文；--computed-status 输出 active|idle|tab_closed
#   set <thread-id> <field> <value>  setting 一个 meta 字段（值按 JSON 解析，解析失败当字符串）
#   touch <thread-id>               更新 last_used_at
#   append-task <thread-id> <task-id>  把任务挂到 thread（去重）并 touch
#   log <thread-id> <event> [--note <text>]  追加 status.log
#   clear-herdr <thread-id>         清 tab/pane/agent，记 tab_closed_at
#   list                            输出 JSON 行（meta + 计算出的 status），按 last_used_at 倒序
#
# 环境变量:
#   THREAD_ROOT  thread 根目录, 默认 <core>/state/threads
#   TASK_ROOT    任务根目录（计算 status 用）, 默认 <core>/state/tasks
#   LOCK_TIMEOUT 锁获取超时秒数, 默认 2
#
# 计算状态: active = tasks 里有 activated|running 的任务；
#           tab_closed = 无在途任务且 tab_closed_at 非空；
#           idle = 其他。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
THREAD_ROOT="${THREAD_ROOT:-$ROOT/state/threads}"
TASK_ROOT="${TASK_ROOT:-$ROOT/state/tasks}"
LOCK_DIR="$THREAD_ROOT/.lock"
LOCK_TIMEOUT="${LOCK_TIMEOUT:-2}"

usage() { sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "thread.sh: $*" >&2; exit 1; }
die_usage() { echo "thread.sh: $*" >&2; usage >&2; exit 2; }

mkdir -p "$THREAD_ROOT"

release_lock() { rm -rf "$LOCK_DIR" 2>/dev/null || true; }

with_lock() {
  local cmd="${1//-/_}"; shift
  local tries=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    if [ -d "$LOCK_DIR" ]; then
      local age
      age=$(( $(date +%s) - $(stat -c %Y "$LOCK_DIR" 2>/dev/null || echo 0) ))
      [ "$age" -gt 3600 ] && rm -rf "$LOCK_DIR" 2>/dev/null || true
    fi
    tries=$((tries + 1))
    [ "$tries" -gt $((LOCK_TIMEOUT * 10)) ] && die "锁获取超时 (${LOCK_TIMEOUT}s): $LOCK_DIR"
    sleep 0.1
  done
  printf '%s' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
  trap release_lock EXIT
  "cmd_$cmd" "$@"
  release_lock
  trap - EXIT
}

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
thread_dir() { printf '%s/%s' "$THREAD_ROOT" "$1"; }
meta_file() { printf '%s/meta.json' "$(thread_dir "$1")"; }
require_thread() { [ -d "$(thread_dir "$1")" ] || die "thread 不存在: $1"; }

meta_get() { # <thread-id> <field> [default]
  node -e '
    const fs=require("fs");
    try { const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      const v=m[process.argv[2]];
      process.stdout.write(v==null ? (process.argv[3]||"") : String(Array.isArray(v)?v.join(","):v));
    } catch { process.stdout.write(process.argv[3]||""); }
  ' "$(meta_file "$1")" "$2" "${3-}"
}

# computed_status <thread-id>：读 tasks 列表 + 各 task 状态，再结合 tab_closed_at
computed_status() {
  THREAD_META="$(meta_file "$1")" TASK_ROOT="$TASK_ROOT" node -e '
    const fs=require("fs"), path=require("path");
    let m={};
    try { m=JSON.parse(fs.readFileSync(process.env.THREAD_META,"utf8")); } catch { process.stdout.write("idle"); process.exit(0); }
    let active=false;
    for (const id of (m.tasks||[])) {
      try {
        const t=JSON.parse(fs.readFileSync(path.join(process.env.TASK_ROOT, id, "meta.json"),"utf8"));
        if (t.status==="activated"||t.status==="running") { active=true; break; }
      } catch {}
    }
    if (active) { process.stdout.write("active"); process.exit(0); }
    if (m.tab_closed_at) { process.stdout.write("tab_closed"); process.exit(0); }
    process.stdout.write("idle");
  '
}

meta_set() { # <thread-id> <field> <raw value>
  META_FILE="$(meta_file "$1")" FIELD="$2" VAL="$3" node -e '
    const fs=require("fs");
    const p=process.env.META_FILE, f=process.env.FIELD, raw=process.env.VAL;
    const m=JSON.parse(fs.readFileSync(p,"utf8"));
    let v=raw; try { v=JSON.parse(raw); } catch {}
    m[f]=v; m.updated_at=Date.now();
    const tmp=p+".tmp."+process.pid;
    fs.writeFileSync(tmp, JSON.stringify(m,null,2));
    fs.renameSync(tmp,p);
  '
}

# --- 子命令 -----------------------------------------------------------------
cmd_create() {
  local id="" task="" profile="" cwd=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --id) id="$2"; shift 2 ;;
      --task) task="$2"; shift 2 ;;
      --profile) profile="$2"; shift 2 ;;
      --cwd) cwd="$2"; shift 2 ;;
      *) die_usage "create: 未知参数 $1" ;;
    esac
  done
  [ -n "$task" ] || die_usage "create 需要 --task <task-id>"
  [ -n "$profile" ] || die_usage "create 需要 --profile"
  [ -n "$cwd" ] || die_usage "create 需要 --cwd"
  [ -n "$id" ] || id="$task"

  local dir; dir="$(thread_dir "$id")"
  if [ -d "$dir" ]; then
    cmd_append_task "$id" "$task" >/dev/null
    printf '%s\n' "$id"
    return 0
  fi
  mkdir -p "$dir" || die "无法创建 thread 目录: $dir"
  node -e '
    const fs=require("fs");
    const [id,dir,profile,cwd,task]=process.argv.slice(1);
    const now=Date.now();
    const meta={thread_id:id,profile,cwd,tasks:[task],tab_id:null,pane_id:null,agent:null,
      session_started:false,last_used_at:now,tab_closed_at:null,created_at:now,updated_at:now};
    fs.writeFileSync(dir+"/meta.json", JSON.stringify(meta,null,2));
    fs.writeFileSync(dir+"/status.log", now+"\tcreated\t"+"thread "+id+" from task "+task+"\n");
  ' "$id" "$dir" "$profile" "$cwd" "$task" || { rm -rf "$dir"; die "写 thread meta 失败"; }
  cmd_log "$id" task_attached --note "$task" >/dev/null
  printf '%s\n' "$id"
}

cmd_get() {
  local id="${1-}"; shift 1 || true
  [ -n "$id" ] || die_usage "get 需要 <thread-id>"
  require_thread "$id"
  local field="" computed=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --field) field="$2"; shift 2 ;;
      --computed-status) computed=1; shift ;;
      *) die_usage "get: 未知参数 $1" ;;
    esac
  done
  if [ "$computed" = 1 ]; then computed_status "$id"; return 0; fi
  if [ -n "$field" ]; then meta_get "$id" "$field"; else cat "$(meta_file "$id")"; fi
}

cmd_set() {
  local id="${1-}" field="${2-}" value="${3-}"
  [ -n "$id" ] && [ -n "$field" ] || die_usage "set <thread-id> <field> <value>"
  require_thread "$id"
  meta_set "$id" "$field" "$value"
}

cmd_touch() {
  local id="${1-}"
  [ -n "$id" ] || die_usage "touch <thread-id>"
  require_thread "$id"
  meta_set "$id" last_used_at "$(now_ms)"
}

cmd_append_task() {
  local id="${1-}" task="${2-}"
  [ -n "$id" ] && [ -n "$task" ] || die_usage "append-task <thread-id> <task-id>"
  require_thread "$id"
  META_FILE="$(meta_file "$id")" TID="$task" node -e '
    const fs=require("fs");
    const p=process.env.META_FILE;
    const m=JSON.parse(fs.readFileSync(p,"utf8"));
    m.tasks=m.tasks||[];
    if (!m.tasks.includes(process.env.TID)) {
      m.tasks.push(process.env.TID);
      m.updated_at=Date.now();
      m.last_used_at=m.updated_at;
      const tmp=p+".tmp."+process.pid;
      fs.writeFileSync(tmp, JSON.stringify(m,null,2));
      fs.renameSync(tmp,p);
    }
  '
}

cmd_log() {
  local id="${1-}" ev="${2-}"; shift 2 || true
  [ -n "$id" ] && [ -n "$ev" ] || die_usage "log <thread-id> <event> [--note <text>]"
  require_thread "$id"
  local note=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --note) note="$2"; shift 2 ;;
      *) die_usage "log: 未知参数 $1" ;;
    esac
  done
  printf '%s\t%s\t%s\n' "$(now_ms)" "$ev" "${note//$'\t'/ }" >> "$(thread_dir "$id")/status.log"
}

cmd_clear_herdr() {
  local id="${1-}"
  [ -n "$id" ] || die_usage "clear-herdr <thread-id>"
  require_thread "$id"
  META_FILE="$(meta_file "$id")" node -e '
    const fs=require("fs");
    const p=process.env.META_FILE;
    const m=JSON.parse(fs.readFileSync(p,"utf8"));
    const now=Date.now();
    m.tab_id=null; m.pane_id=null; m.agent=null;
    m.tab_closed_at=now; m.updated_at=now;
    const tmp=p+".tmp."+process.pid;
    fs.writeFileSync(tmp, JSON.stringify(m,null,2));
    fs.renameSync(tmp,p);
  '
}

cmd_list() {
  THREAD_ROOT="$THREAD_ROOT" TASK_ROOT="$TASK_ROOT" node -e '
    const fs=require("fs"), path=require("path");
    const root=process.env.THREAD_ROOT, taskRoot=process.env.TASK_ROOT;
    const out=[];
    for (const d of fs.readdirSync(root)) {
      const mp=path.join(root,d,"meta.json");
      if (!fs.existsSync(mp)) continue;
      let m; try { m=JSON.parse(fs.readFileSync(mp,"utf8")); } catch { continue; }
      let active=false;
      for (const id of (m.tasks||[])) {
        try {
          const t=JSON.parse(fs.readFileSync(path.join(taskRoot,id,"meta.json"),"utf8"));
          if (t.status==="activated"||t.status==="running") { active=true; break; }
        } catch {}
      }
      m.status = active ? "active" : (m.tab_closed_at ? "tab_closed" : "idle");
      m.last_task = (m.tasks||[])[m.tasks.length-1] || null;
      out.push(m);
    }
    out.sort((a,b)=>(b.last_used_at||0)-(a.last_used_at||0));
    for (const m of out) process.stdout.write(JSON.stringify(m)+"\n");
  '
}

main() {
  [ "$#" -gt 0 ] || { usage >&2; exit 2; }
  local cmd="$1"; shift
  case "$cmd" in
    -h|--help|help) usage ;;
    create)      with_lock create "$@" ;;
    append-task) with_lock append-task "$@" ;;
    set)         with_lock set "$@" ;;
    touch)       with_lock touch "$@" ;;
    clear-herdr) with_lock clear-herdr "$@" ;;
    log)         with_lock log "$@" ;;
    get)         cmd_get "$@" ;;
    list)        cmd_list "$@" ;;
    *) die_usage "未知命令: $cmd" ;;
  esac
}

main "$@"
