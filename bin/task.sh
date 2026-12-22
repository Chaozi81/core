#!/usr/bin/env bash
# task.sh — 任务表唯一读写入口（文件状态机）
#
# 用法: task.sh <命令> [参数...]
#   create --task-file <path> [--kind wide|narrow] [--profile <name>]
#          [--hash <sha256>] [--parent <id>] [--cwd <path>] [--source <s>]
#          [--thread <id|new>]  指定会话线：new=新开；缺省含 parent 则继承父任务 thread（cwd/profile 不一致时自动新开）
#   query --hash <sha256>            命中 active 任务: 输出 id<TAB>status, 退出 0; 无命中退出 1
#   list [--status <s>] [--parent <id>] [--active]   输出 JSON 行
#   get <id> [--field <name>]        默认输出 meta.json 原文
#   set-status <id> <event> [--note <text>]         非法迁移报错退出 1
#   set-profile <id> <profile>
#   link-child <parent> <child>
#   write-brief <id> --file <path>
#   write-report <id> --file <path>  写 report.md + done 事件 + pi-feed internal 事件
#   feed-report <id>                 只发 pi-feed internal 事件（报告已写好时）
#
# 环境变量:
#   TASK_ROOT    任务根目录, 默认 <core>/state/tasks
#   LOCK_TIMEOUT 锁获取超时秒数, 默认 2
#   PI_FEED_DB   转发给 pi-feed
#
# 不变量: 状态权威 = status.log 最后一条事件; meta.json 是快照。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TASK_ROOT="${TASK_ROOT:-$ROOT/state/tasks}"
THREAD_ROOT="${THREAD_ROOT:-$ROOT/state/threads}"
LOCK_DIR="$TASK_ROOT/.lock"
LOCK_TIMEOUT="${LOCK_TIMEOUT:-2}"
FEED_SH="$ROOT/bin/pi-feed.sh"
THREAD_SH="$ROOT/bin/thread.sh"
export TASK_ROOT THREAD_ROOT

to_win() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "task.sh: $*" >&2; exit 1; }
die_usage() { echo "task.sh: $*" >&2; usage >&2; exit 2; }

mkdir -p "$TASK_ROOT"

# --- 锁 ---------------------------------------------------------------------
release_lock() { rm -rf "$LOCK_DIR" 2>/dev/null || true; }

with_lock() { # 参数: 要执行的命令名 + 其余参数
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

# --- 工具 -------------------------------------------------------------------
now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }

sha256() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }

new_id() { printf 't-%s-%s' "$(date +%Y%m%d-%H%M%S)" "$(node -e 'const c=require("crypto");process.stdout.write(c.randomBytes(2).toString("hex"))')"; }

task_dir() { printf '%s/%s' "$TASK_ROOT" "$1"; }
meta_file() { printf '%s/meta.json' "$(task_dir "$1")"; }
require_task() { [ -d "$(task_dir "$1")" ] || die "任务不存在: $1"; }

meta_get() { # <task-id> <field> [default]
  node -e '
    const fs=require("fs");
    try { const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
      const v=m[process.argv[2]];
      process.stdout.write(v==null ? (process.argv[3]||"") : String(Array.isArray(v)?v.join(","):v));
    } catch { process.stdout.write(process.argv[3]||""); }
  ' "$(meta_file "$1")" "$2" "${3-}"
}

# 用 node 原子更新 meta.json: meta_set <task-id> <field> <json值>
meta_set() {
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

# 当前状态 = status.log 最后一条事件（无则 queued）
current_status() {
  local log; log="$(task_dir "$1")/status.log"
  [ -f "$log" ] || { printf 'queued'; return; }
  node -e '
    const fs=require("fs");
    const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);
    const last=lines[lines.length-1]||"";
    let ev=last.split("\t")[1]||"queued";
    if(ev==="reset") ev="queued";
    process.stdout.write(ev);
  ' "$log"
}

allowed_transition() { # from, event
  local from="$1" ev="$2"
  case "$ev" in
    cancelled) return 0 ;;
    queued)    [ "$from" = "any" ] || [ "$from" = "queued" ] || [ "$from" = "failed" ] || [ "$from" = "running" ] && return 0 ;;
    done)      [ "$from" = "running" ] || [ "$from" = "activated" ] && return 0 ;;
    failed)    [ "$from" = "activated" ] || [ "$from" = "running" ] || [ "$from" = "queued" ] && return 0 ;;
    reset)     [ "$from" = "running" ] || [ "$from" = "failed" ] && return 0 ;;
    activated) [ "$from" = "queued" ] && return 0 ;;
    running)   [ "$from" = "activated" ] && return 0 ;;
  esac
  return 1
}

# --- 子命令 -----------------------------------------------------------------
cmd_create() {
  local task_file="" kind="narrow" profile="" hash="" parent="" cwd="" source="" thread_arg=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --task-file) task_file="$2"; shift 2 ;;
      --kind) kind="$2"; shift 2 ;;
      --profile) profile="$2"; shift 2 ;;
      --hash) hash="$2"; shift 2 ;;
      --parent) parent="$2"; shift 2 ;;
      --cwd) cwd="$2"; shift 2 ;;
      --source) source="$2"; shift 2 ;;
      --thread) thread_arg="$2"; shift 2 ;;
      *) die_usage "create: 未知参数 $1" ;;
    esac
  done
  [ -n "$task_file" ] || die_usage "create 需要 --task-file"
  [ -f "$task_file" ] || die "task file 不存在: $task_file"

  case "$kind" in
    wide)   [ -n "$profile" ] || profile="worker-wide" ;;
    narrow) [ -n "$profile" ] || profile="worker-wide" ;;
    router) [ -n "$profile" ] || profile="router" ;;
    *) die_usage "create: kind 必须是 wide|narrow" ;;
  esac
  case "$profile" in worker-wide|router) ;; *) die "未知 profile: $profile" ;; esac

  local body; body="$(cat "$task_file")"
  [ -n "$hash" ] || hash="$(sha256 "$source"$'\0'"$body")"
  [ -n "$cwd" ] || cwd="$(pwd)"
  [ -n "$parent" ] && require_task "$parent"

  local id; id="$(new_id)"

  # --- thread 解析（规则见 docs/spec/2026-12-22-thread-session-reuse-design.md） ---
  local thread_id="" thread_note="new"
  thread_owner_field() { "$THREAD_SH" get "$2" --field "$1" 2>/dev/null || true; }
  if [ "$thread_arg" = "new" ]; then
    thread_id="$id"; thread_note="new"
  elif [ -n "$thread_arg" ]; then
    [ -d "$THREAD_ROOT/$thread_arg" ] || die "thread 不存在: $thread_arg"
    local tprof tcwd
    tprof="$(thread_owner_field profile "$thread_arg")"
    tcwd="$(thread_owner_field cwd "$thread_arg")"
    [ "$tprof" = "$profile" ] || die "thread $thread_arg 的 profile=$tprof 与任务 profile=$profile 不一致"
    [ "$(to_win "$tcwd")" = "$(to_win "$cwd")" ] || die "thread $thread_arg 的 cwd=$tcwd 与任务 cwd=$cwd 不一致"
    thread_id="$thread_arg"; thread_note="explicit"
  elif [ -n "$parent" ]; then
    local pth; pth="$(meta_get "$parent" thread_id)"
    if [ -z "$pth" ] || [ ! -d "$THREAD_ROOT/$pth" ]; then
      thread_id="$id"; thread_note="new_no_parent_thread"
    else
      local tprof tcwd
      tprof="$(thread_owner_field profile "$pth")"
      tcwd="$(thread_owner_field cwd "$pth")"
      if [ "$tprof" = "$profile" ] && [ "$(to_win "$tcwd")" = "$(to_win "$cwd")" ]; then
        thread_id="$pth"; thread_note="inherited"
      else
        thread_id="$id"; thread_note="new_mismatch"
      fi
    fi
  else
    thread_id="$id"; thread_note="new"
  fi

  local dir; dir="$(task_dir "$id")"
  mkdir -p "$dir" || die "无法创建任务目录: $dir"
  printf '%s' "$body" > "$dir/task.md"

  local created; created="$(now_ms)"
  node -e '
    const fs=require("fs");
    const [id,dir,kind,profile,hash,parent,cwd,source,created,threadId,threadNote]=process.argv.slice(1);
    const meta={id,parent_id:parent||null,thread_id:threadId,thread_note:threadNote,kind,profile,status:"queued",hash,source,cwd,
      created_at:Number(created),updated_at:Number(created),children:[]};
    fs.writeFileSync(dir+"/meta.json", JSON.stringify(meta,null,2));
    fs.writeFileSync(dir+"/status.log", created+"\tqueued\tcreated\n");
  ' "$id" "$dir" "$kind" "$profile" "$hash" "$parent" "$cwd" "$source" "$created" "$thread_id" "$thread_note" \
    || { rm -rf "$dir"; die "写 meta 失败"; }

  # --- thread 落盘（新建或挂到已有） ---
  "$THREAD_SH" create --id "$thread_id" --task "$id" --profile "$profile" --cwd "$cwd" >/dev/null \
    || die "thread 落盘失败: $thread_id"

  if [ -n "$parent" ]; then
    P="$(task_dir "$parent")" C="$id" node -e '
      const fs=require("fs");
      const p=process.env.P+"/meta.json";
      const m=JSON.parse(fs.readFileSync(p,"utf8"));
      m.children=m.children||[];
      if(!m.children.includes(process.env.C)) m.children.push(process.env.C);
      m.updated_at=Date.now();
      const tmp=p+".tmp."+process.pid; fs.writeFileSync(tmp,JSON.stringify(m,null,2)); fs.renameSync(tmp,p);
    ' || die "link-child 失败"
  fi
  printf '%s\n' "$id"
}

cmd_query() {
  local hash=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --hash) hash="$2"; shift 2 ;;
      *) die_usage "query: 未知参数 $1" ;;
    esac
  done
  [ -n "$hash" ] || die_usage "query 需要 --hash"
  local d id s
  for d in "$TASK_ROOT"/t-*; do
    [ -d "$d" ] || continue
    id="$(basename "$d")"
    [ "$(meta_get "$id" hash)" = "$hash" ] || continue
    s="$(current_status "$id")"
    case "$s" in done|cancelled|failed) continue ;; esac
    printf '%s\t%s\n' "$id" "$s"
    return 0
  done
  return 1
}

cmd_list() {
  local status="" parent="" active=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --status) status="$2"; shift 2 ;;
      --parent) parent="$2"; shift 2 ;;
      --active) active=1; shift ;;
      *) die_usage "list: 未知参数 $1" ;;
    esac
  done
  local d id s p
  for d in "$TASK_ROOT"/t-*; do
    [ -d "$d" ] || continue
    id="$(basename "$d")"
    s="$(current_status "$id")"
    p="$(meta_get "$id" parent_id)"
    [ -n "$status" ] && [ "$s" != "$status" ] && continue
    if [ "$active" = 1 ]; then
      case "$s" in queued|activated|running) ;; *) continue ;; esac
    fi
    [ -n "$parent" ] && [ "$p" != "$parent" ] && continue
    node -e '
      const fs=require("fs");
      const m=JSON.parse(fs.readFileSync(process.argv[1]+"/meta.json","utf8"));
      m.status=process.argv[2];
      process.stdout.write(JSON.stringify(m)+"\n");
    ' "$d" "$s"
  done
}

cmd_get() {
  local id="${1-}" field=""; shift 1 || true
  [ -n "$id" ] || die_usage "get 需要 <id>"
  require_task "$id"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --field) field="$2"; shift 2 ;;
      *) die_usage "get: 未知参数 $1" ;;
    esac
  done
  if [ -n "$field" ]; then meta_get "$id" "$field"; else cat "$(meta_file "$id")"; fi
}

cmd_set_status() {
  local id="${1-}" ev="${2-}"; shift 2 || true
  [ -n "$id" ] && [ -n "$ev" ] || die_usage "set-status <id> <event> [--note <text>]"
  local note=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --note) note="$2"; shift 2 ;;
      *) die_usage "set-status: 未知参数 $1" ;;
    esac
  done
  require_task "$id"
  local from; from="$(current_status "$id")"
  allowed_transition "$from" "$ev" || die "非法状态迁移: $id 当前=$from event=$ev"
  local write_ev="$ev"; [ "$ev" = "reset" ] && write_ev="queued"
  printf '%s\t%s\t%s\n' "$(now_ms)" "$write_ev" "${note//$'\t'/ }" >> "$(task_dir "$id")/status.log"
  meta_set "$id" status "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$write_ev")"
}

cmd_set_profile() {
  local id="${1-}" profile="${2-}"
  [ -n "$id" ] && [ -n "$profile" ] || die_usage "set-profile <id> <profile>"
  require_task "$id"
  case "$profile" in worker-wide|router) ;; *) die "未知 profile: $profile" ;; esac
  meta_set "$id" profile "\"$profile\""
}

cmd_link_child() {
  local parent="${1-}" child="${2-}"
  [ -n "$parent" ] && [ -n "$child" ] || die_usage "link-child <parent> <child>"
  require_task "$parent"; require_task "$child"
  P="$(task_dir "$parent")" C="$child" node -e '
    const fs=require("fs");const p=process.env.P+"/meta.json";
    const m=JSON.parse(fs.readFileSync(p,"utf8"));
    m.children=m.children||[]; if(!m.children.includes(process.env.C)) m.children.push(process.env.C);
    m.updated_at=Date.now();
    const tmp=p+".tmp."+process.pid; fs.writeFileSync(tmp,JSON.stringify(m,null,2)); fs.renameSync(tmp,p);
  '
  meta_set "$child" parent_id "\"$parent\""
}

cmd_write_brief() {
  local id="${1-}"; shift 1 || true
  [ -n "$id" ] || die_usage "write-brief <id> --file <path>"
  local file=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --file) file="$2"; shift 2 ;;
      *) die_usage "write-brief: 未知参数 $1" ;;
    esac
  done
  require_task "$id"
  [ -f "$file" ] || die "brief 文件不存在: $file"
  cp "$file" "$(task_dir "$id")/brief.md" || die "写 brief 失败"
}

cmd_write_report() {
  local id="${1-}"; shift 1 || true
  [ -n "$id" ] || die_usage "write-report <id> --file <path>"
  local file=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --file) file="$2"; shift 2 ;;
      *) die_usage "write-report: 未知参数 $1" ;;
    esac
  done
  require_task "$id"
  [ -f "$file" ] || die "报告文件不存在: $file"
  local dest
  dest="$(task_dir "$id")/report.md"
  if [ "$(cd "$(dirname "$file")" && pwd -W 2>/dev/null || pwd)/$(basename "$file")" != "$(cd "$(dirname "$dest")" && pwd -W 2>/dev/null || pwd)/$(basename "$dest")" ]; then
    cp "$file" "$dest" || die "写 report 失败"
  fi
  local st; st="$(current_status "$id")"
  case "$st" in
    done) ;;
    *) cmd_set_status "$id" done --note "report written" ;;
  esac
  cmd_feed_report "$id"
  printf 'written: %s\n' "$(task_dir "$id")/report.md"
}

cmd_feed_report() {
  local id="${1-}"
  [ -n "$id" ] || die_usage "feed-report <id>"
  require_task "$id"
  [ -x "$FEED_SH" ] || die "找不到 pi-feed 入口: $FEED_SH"
  local report; report="$(task_dir "$id")/report.md"
  [ -f "$report" ] || die "report.md 不存在: $report"
  local header
  header="worker 完成: $(head -c 200 "$report" | tr '\n' ' ')"
  "$FEED_SH" add --trust internal --source "$id" --task "$header" --body-file "$report" >/dev/null \
    || die "pi-feed add 失败"
}

main() {
  [ "$#" -gt 0 ] || { usage >&2; exit 2; }
  local cmd="$1"; shift
  case "$cmd" in
    -h|--help|help) usage ;;
    create)         with_lock create "$@" ;;
    set-status)     with_lock set-status "$@" ;;
    set-profile)    with_lock set-profile "$@" ;;
    link-child)     with_lock link-child "$@" ;;
    write-brief)    with_lock write-brief "$@" ;;
    write-report)   with_lock write-report "$@" ;;
    query)          cmd_query "$@" ;;
    list)           cmd_list "$@" ;;
    get)            cmd_get "$@" ;;
    feed-report)    cmd_feed_report "$@" ;;
    *) die_usage "未知命令: $cmd" ;;
  esac
}

main "$@"
