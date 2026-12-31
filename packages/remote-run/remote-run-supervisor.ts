// POSIX sh scripts that run on the target: supervisor, copy listing, and clean.
// Must work in dash as well as bash, including bash 3.2, whose "read" does not return when a trap fires.

import { assertSafeCopyKey, shellQuote } from "./remote-run-ssh.ts"

export interface SupervisorScriptParams {
  workRoot: string
  copyKey: string
  remotePath: string
  env: Record<string, string>
  relativeSubdir: string
  runId: string
  clientId: string
  localWorktree: string
  timeoutSec: number
  heartbeatTimeoutSec: number
  gracePeriodSec: number
  pollIntervalSec: string
  maxActiveRuns: number
  fetchPaths: string[]
  command: string[]
}

export interface CleanAction {
  action: "remove" | "sweep"
  key: string
  /** As listed; a copy used since then is not removed. */
  lastUsedAt: string
}

// Prefix of every control line. The client sends the random token as the first line of stdin and it is
// never written to a file, an argument list, or an environment, so the command cannot produce one.
export function controlPrefix(token: string): string {
  return `__RR_${token}:`
}

// A lock is an empty file meta/lock.<pid>.<started>.<run id>, announced first and then checked against
// the others. Names are never reused, so removing a dead one can never remove somebody's live lock.
const LOCK_FNS = `
read_marker() {
  m_client=""; m_wt=""; m_last=0
  [ -f "$1" ] || return 1
  while IFS="=" read -r _k _v; do
    case "$_k" in client_id) m_client="$_v" ;; local_worktree) m_wt="$_v" ;; last_used_at) m_last="$_v" ;; esac
  done < "$1"
  [ -n "$m_client" ]
}

parse_lock() { _n="\${1##*/lock.}"; l_pid="\${_n%%.*}"; _n="\${_n#*.}"; l_start="\${_n%%.*}"; l_run="\${_n#*.}"; }

# The holder's own command line contains its run ID, which rules out a recycled PID.
lock_alive() {
  parse_lock "$1"
  kill -0 "$l_pid" 2>/dev/null || return 1
  case "$(ps -ww -o args= -p "$l_pid" 2>/dev/null)" in ""|*"$l_run"*) return 0 ;; esac
  return 1
}

# find_live_lock <meta dir> <own lock or empty>
find_live_lock() {
  for _l in "$1"/lock.*; do
    [ -e "$_l" ] && [ "$_l" != "$2" ] && lock_alive "$_l" && return 0
  done
  return 1
}

# count_live_runs <work root> <own run ID or empty>: sets live_runs to the number of other live runs. One run also
# holds the lock of an orphan copy while removing it, so run IDs are counted, not locks. A clean is not a run.
# Returns 1 if a directory that may hold locks cannot be listed, since a pattern then silently matches nothing.
count_live_runs() {
  live_runs=0; _seen=" $2 "
  [ -e "$1" ] || return 0
  [ -x "$1" ] && ls "$1" >/dev/null 2>&1 || return 1
  for _d in "$1"/*; do
    # Copies belong to this user; anything else, such as lost+found, may well be unreadable.
    [ -d "$_d" ] && [ -O "$_d" ] || continue
    # A copy that vanishes meanwhile was removed, not hidden.
    [ -x "$_d" ] || [ ! -d "$_d" ] || return 1
    [ -d "$_d/meta" ] || continue
    { [ -x "$_d/meta" ] && ls "$_d/meta" >/dev/null 2>&1; } || [ ! -d "$_d/meta" ] || return 1
    for _l in "$_d"/meta/lock.*; do
      [ -e "$_l" ] && lock_alive "$_l" || continue
      case "$l_run" in clean-*) continue ;; esac
      case "$_seen" in *" $l_run "*) continue ;; esac
      _seen="$_seen$l_run "; live_runs=$((live_runs + 1))
    done
  done
}
`

/** Run ID for a clean, which count_live_runs recognizes by its prefix. */
export function cleanRunId(id: string): string {
  return `clean-${id}`
}

// The functions below that decide whether something is gone discard stderr as a whole. After a dropped
// connection it is a broken pipe, and a shell writing a job notice to it inside "$(...)" dies of SIGPIPE,
// which would make a listing look empty.
export const PROCESS_AND_FILE_FNS = `
# The second path never exists. It puts the run ID in the arguments, so a takeover can find and stop this.
force_rm() {
  _id="/tmp/.remote-run.id=$run_id"
  rm -rf "$1" "$_id" 2>/dev/null || { chmod -R u+rwX "$1" "$_id"; rm -rf "$1" "$_id"; } 2>/dev/null
  [ ! -e "$1" ] && [ ! -L "$1" ]
}

# run_pids <regex> <child or empty>: this user's live processes with a match in their arguments or environment,
# plus the child and its group. Fails if a listing failed, because an empty answer would then mean nothing.
run_pids() {
  _regex="$1"; _child="$2"; _failed=0
  if [ -d "/proc/$$" ]; then
    # Processes this shell may not inspect cannot belong to a run, so they are left out before the scan and any
    # error in it counts. One that exits meanwhile is an error too, which the next round settles.
    set -- /dev/null
    for _p in /proc/[0-9]*; do
      { :; } < "$_p/environ" && set -- "$@" "$_p/environ" "$_p/cmdline"
    done
    _list=$(grep -lE "$_regex" "$@"); [ $? -le 1 ] || _failed=1
    for _p in $_list; do _p="\${_p%/*}"; echo "\${_p##*/}"; done
  else
    # Listed before awk starts, so awk's own arguments are not in it.
    _list=$(ps -E -ww -U "$(id -u)" -o pid= -o command=) || _failed=1
    printf "%s\\n" "$_list" | awk -v regex="$_regex" '$0 ~ regex { print $1 }' || _failed=1
  fi
  if [ -n "$_child" ]; then
    # Zombies are already dead.
    _list=$(ps -A -o pid= -o pgid= -o stat=) || _failed=1
    printf "%s\\n" "$_list" | awk -v c="$_child" '($1 == c || $2 == c) && $3 !~ /^Z/ { print $1 }' || _failed=1
  fi
  return "$_failed"
}

# stop_run <grace ticks> <regex> <child or empty>: TERM, then KILL until none is left. Returns 1 if some
# remain or if that cannot be told.
stop_run() {
  _t=0
  while :; do
    if _pids=$(run_pids "$2" "$3"); then [ -n "$_pids" ] || return 0; else _pids="$_pids \${3:+-$3 $3}"; fi
    [ "$_t" -lt $(($1 + 25)) ] || return 1
    if [ "$_t" -eq 0 ]; then kill -TERM $_pids; elif [ "$_t" -ge "$1" ]; then kill -KILL $_pids; fi
    sleep 0.2 || sleep 1
    _t=$((_t + 1))
  done
} 2>/dev/null

# acquire_lock <meta dir> <run id>: sets new_lock. Returns 1 when another run is live, 2 on error.
# Finishes what the holder of any dead lock could not: its processes and its temporary directory.
# Refuses a linked copy or meta directory, since everything done under the lock would land somewhere else.
acquire_lock() {
  [ ! -L "$1" ] && [ ! -L "\${1%/*}" ] || return 2
  # Without read permission the locks of others would be invisible.
  ls "$1" >/dev/null 2>&1 || return 2
  new_lock="$1/lock.$$.$(date +%s).$2"
  { :; } 2>/dev/null > "$new_lock" || return 2
  if find_live_lock "$1" "$new_lock"; then rm -f "$new_lock"; return 1; fi
  for _dead in "$1"/lock.*; do
    [ "$_dead" != "$new_lock" ] && [ -e "$_dead" ] && ! lock_alive "$_dead" || continue
    case "$l_run" in ""|*[!A-Za-z0-9-]*) rm -f "$new_lock"; return 2 ;; esac
    # Besides the command's tag, this finds what the holder was still setting up with: forks of its own shell,
    # whose script assigns run_id, plus Git, tar, and rm. Not the bare ID, which anyone's look at the lock contains.
    stop_run 10 "(REMOTE_RUN_ID|run[_.]id)='?$l_run" "" || { rm -f "$new_lock"; return 2; }
    force_rm "/tmp/rr-$l_run" && rm -f "$_dead"
  done
  [ -f "$new_lock" ] || return 2
}

# remove_copy <copy dir>, lock held. The marker goes only once nothing but it and the lock is left, and comes
# back if the empty directories cannot be removed, so a failure stays visible to clean. meta/removing tells a
# run that takes over half way not to use what is left.
remove_copy() {
  # An earlier command may have left a link here, which writing would follow out of the copy.
  _note="$1/meta/removing"
  { [ -f "$_note" ] && [ ! -L "$_note" ]; } || { force_rm "$_note" && { :; } > "$_note"; } || return 1
  for _e in "$1"/* "$1"/.[!.]* "$1"/..?* "$1"/meta/* "$1"/meta/.[!.]* "$1"/meta/..?*; do
    case "$_e" in "$1/meta"|"$1/meta/marker"|"$new_lock") ;; *) force_rm "$_e" || return 1 ;; esac
  done
  [ "$(ls -A "$1" && ls -A "$1/meta")" = "meta
\${new_lock##*/}
marker" ] && _marker=$(cat "$1/meta/marker") && rm -f "$1/meta/marker" || return 1
  rm -f "$new_lock"
  rmdir "$1/meta" "$1" && return 0
  mkdir -p "$1/meta"
  [ -e "$1/meta/marker" ] || printf "%s\\n" "$_marker" > "$1/meta/marker"
  return 1
} 2>/dev/null
`

const SECRET_FNS = `
# real_parents <base> <rel>: rel is a plain relative path, and neither the base nor any ancestor is a
# symlink or unsearchable. Without that, a "does not exist" answer for rel would mean nothing.
real_parents() {
  case "/$2/" in *//*|*/./*|*/../*|/.[gG][iI][tT]/*) return 1 ;; esac
  [ -d "$1" ] || return 1
  _dir="$1"; _rest="$2"
  while :; do
    [ ! -L "$_dir" ] || return 1
    [ ! -d "$_dir" ] || [ -x "$_dir" ] || return 1
    case "$_rest" in */*) ;; *) return 0 ;; esac
    _dir="$_dir/\${_rest%%/*}"; _rest="\${_rest#*/}"
  done
}

# cleanup_secrets <repo> <manifest> <extra paths>: unlinks every listed file and verifies it is gone.
# Sets secrets_ok and secrets_removed; paths that could not be confirmed gone stay in the manifest, or
# manifest_ok is 0 if it could not be updated.
cleanup_secrets() {
  secrets_ok=1; secrets_removed=0; manifest_ok=1; _left=""; _all="$3"
  chmod u+rwx "\${2%/*}"
  if [ -e "$2" ] || [ -L "$2" ]; then
    if [ ! -L "$2" ] && _listed=$(cat "$2"); then _all="$_all
$_listed"; else secrets_ok=0; fi
  fi
  _ifs="$IFS"; IFS="
"; set -f
  for _sp in $_all; do
    _f="$1/$_sp"
    if real_parents "$1" "$_sp" && { [ -L "$_f" ] || [ ! -d "$_f" ]; }; then
      if [ -e "$_f" ] || [ -L "$_f" ]; then
        rm -f "$_f" && secrets_removed=$((secrets_removed + 1))
      fi
      if [ ! -e "$_f" ] && [ ! -L "$_f" ]; then
        while case "$_sp" in */*) ;; *) false ;; esac; do
          _sp="\${_sp%/*}"; rmdir "$1/$_sp" || break
        done
        continue
      fi
    fi
    secrets_ok=0
    case "
$_left" in *"
$_sp
"*) ;; *) _left="$_left$_sp
" ;; esac
  done
  IFS="$_ifs"; set +f
  if [ "$secrets_ok" -eq 1 ]; then
    rm -f "$2"; { [ ! -e "$2" ] && [ ! -L "$2" ]; } || secrets_ok=0
  elif [ -n "$_left" ]; then
    rm -f "$2.tmp" && printf "%s" "$_left" > "$2.tmp" && mv "$2.tmp" "$2" || manifest_ok=0
  fi
} 2>/dev/null
`

export function buildSupervisorScript(params: SupervisorScriptParams): string {
  assertSafeCopyKey(params.copyKey)
  const env = { LANG: "C.UTF-8", ...params.env, PATH: params.remotePath }
  const envArgs = Object.entries(env).map(([key, value]) => shellQuote(`${key}=${value}`)).join(" ")
  const [program] = params.command
  const commandArgs = params.command.map(shellQuote).join(" ")
  // env(1) and exec would read a program name containing "=" or starting with "-" as their own argument.
  const command = /^-|=/.test(program) ? `sh -c '"$@"' _ ${commandArgs}` : commandArgs

  // Refuses to start the command unless it really leads its own process group.
  const launcher = `
if [ "$(ps -o pgid= -p $$ | tr -d " ")" != "$$" ]; then echo not_isolated > "$1"; exit 125; fi
cd "$2" || exit 125
h="$3"; t="$4"; u="$5"; r="$6"; shift 6
exec env -i ${envArgs} HOME="$h" TMPDIR="$t" USER="$u" LOGNAME="$u" REMOTE_RUN_ID="$r" "$@"
`

  const fetch = `
  for p in ${params.fetchPaths.map(shellQuote).join(" ")}; do
    if ! real_parents "$repo" "$p/x"; then emit "REFUSED:$p"
    elif [ ! -e "$repo/$p" ]; then emit "MISSING:$p"
    else set -- \${1+"$@"} "./$p"; fi
  done
  printf "%sARCHIVE\\n" "$prefix"
  rc=0; caught=0
  if [ $# -gt 0 ]; then
    listen
    COPYFILE_DISABLE=1 tar -cf - --exclude "REMOTE_RUN_ID=$run_id" -C "$repo" "$@" </dev/null &
    child=$!
    await_child
  fi
  if [ "$caught" -eq 0 ]; then
    forget_child
    printf "%sEND:%s\\n" "$prefix" "$rc"
  else
    stop_reason
    stop_run 0 "REMOTE_RUN_ID=$run_id" "$child" || stopped=0
  fi
`

  const body = `
run_id=${shellQuote(params.runId)}
set -u; umask 022
PATH=${shellQuote(params.remotePath)}; export PATH
work_root=${shellQuote(params.workRoot)}
copy_key=${shellQuote(params.copyKey)}
client_id=${shellQuote(params.clientId)}
local_wt=${shellQuote(params.localWorktree)}
rel_subdir=${shellQuote(params.relativeSubdir)}
timeout_sec=${params.timeoutSec}
hb_timeout=${params.heartbeatTimeoutSec}
grace_ticks=${Math.ceil(params.gracePeriodSec * 5)}
poll=${shellQuote(params.pollIntervalSec)}
max_runs=${params.maxActiveRuns}

copy_dir="$work_root/$copy_key"; repo="$copy_dir/repo"; meta="$copy_dir/meta"
tmp="/tmp/rr-$run_id"
own_lock=""; sent=""; child=""; dog=""; reader=""; secrets_ok=1; stopped=1
${LOCK_FNS}${PROCESS_AND_FILE_FNS}${SECRET_FNS}
IFS= read -r token && [ -n "$token" ] || exit 1
prefix="${controlPrefix("$token")}"
emit() { printf "%s%s\\n" "$prefix" "$1" >&2; }

# Whatever writes to or reads the copy for long carries the run ID in its arguments, so that the run after a
# killed supervisor finds it. macOS hides the environment of its own programs, but not their arguments. Hence
# an unused setting for Git, and for tar an exclusion that matches no file.
copy_git() { git -c "remote-run.id=$run_id" -C "$repo" "$@" </dev/null; }

write_marker() {
  rm -f "$meta/marker.tmp" &&
  printf "client_id=%s\\nlocal_worktree=%s\\nlast_used_at=%s\\n" "$client_id" "$local_wt" "$(date +%s)" > "$meta/marker.tmp" &&
    mv "$meta/marker.tmp" "$meta/marker"
}

# Signals count only between listen and the end of await_child, and there only set a flag. Anywhere else one
# could make a "$(...)" fail or come back empty, and cleanup would take that for "nothing left".
# Setup needs none, because losing the connection ends its input. PIPE: a dropped connection must not end this shell.
trap "" HUP INT TERM
trap : PIPE
# A handler, unlike "ignore", is not inherited by the child started after it.
listen() { caught=0; trap "caught=1" HUP INT TERM; }
# Waits for the child, or returns early with caught=1 when told to stop.
await_child() {
  rc=125
  echo "$child" > "$tmp/c/child"
  [ "$caught" -eq 1 ] || { wait "$child" 2>/dev/null; rc=$?; }
  trap "" HUP INT TERM
  [ "$caught" -eq 0 ] || rc=125
}
# For the watchdog, once nothing of the child is left and its ID may be reused.
forget_child() { child=""; rm -f "$tmp/c/child"; }

stop_reason() {
  why=ok
  if [ -s "$tmp/c/why" ]; then why=$(cat "$tmp/c/why"); elif [ "$caught" -eq 1 ]; then why=signal; fi
} 2>/dev/null

# Stops every process of the run, then removes its secrets.
settle() {
  rm -f "$tmp/c/deadline"
  stop_run "$grace_ticks" "REMOTE_RUN_ID=$run_id" "$child" || stopped=0
  forget_child
  cleanup_secrets "$repo" "$meta/secrets" "$sent"
  [ "$manifest_ok" -eq 1 ] || emit "NOTE:could not record that secrets may remain in $repo"
  [ ! -e "$tmp/c/secrets.b64" ] || rm -f "$tmp/c/secrets.b64" || secrets_ok=0
}

# release <reason> <exit code>: the only way out once settled. DONE is the last word: nothing is left to do after it.
release() {
  if [ -n "$dog" ]; then kill -KILL "$dog" "$reader"; wait "$dog"; fi 2>/dev/null
  force_rm "$tmp"
  write_marker
  if [ "$stopped" -eq 1 ]; then rm -f "$own_lock"; else
    # The lock of an exited supervisor makes the next run stop these processes before it starts.
    secrets_ok=0
    emit "NOTE:some processes of this run could not be stopped"
  fi
  emit "DONE:$2:$secrets_ok:$1"
  exit 0
}
die() {
  printf "%s\\n" "$1" >&2
  if [ -n "$own_lock" ]; then settle; release setup_failed 125; fi
  emit "DONE:125:1:setup_failed"
  exit 0
}

mkdir -p "$work_root" || die "cannot create workRoot $work_root"
[ "$(cd "$work_root" && pwd -P)" != "$(cd && pwd -P)" ] || die "workRoot ($work_root) must not be the target HOME"
command -v git >/dev/null || die "git not found in configured PATH ($PATH)"
# Git would otherwise clean and reset whatever directory an earlier command linked here.
for d in "$copy_dir" "$repo" "$meta"; do [ ! -L "$d" ] || die "$d is a symlink; remove this copy with remote-run clean"; done
# The rest of the copy is created only once this run is admitted, so a refused one has nothing to take back.
mkdir -p "$meta" || die "cannot create $meta"

acquire_lock "$meta" "$run_id"
case $? in
  0) own_lock="$new_lock" ;;
  1) emit "LOCKED:run $l_run (pid $l_pid, started $l_start)"; exit 0 ;;
  *) die "cannot lock $meta, or cannot stop the processes of an earlier run" ;;
esac
# Counted only after announcing this run, so of several starting at once the last to announce sees all the others.
# They can all back off, but never exceed the limit together.
refusal=""
if ! count_live_runs "$work_root" "$run_id"; then refusal=unknown
elif [ "$live_runs" -ge "$max_runs" ]; then refusal=busy; fi
if [ -n "$refusal" ]; then
  # A new copy is marked, while still locked, so that clean and orphan removal find it. Removing it here instead
  # could take directories away from another run of this copy that is just starting.
  [ -e "$meta/marker" ] || write_marker
  rm -f "$own_lock"; own_lock=""
  [ "$refusal" = busy ] || die "cannot count the active runs; check that $work_root and the copies in it are readable"
  emit "BUSY:$live_runs:$max_runs"
  exit 0
fi
[ ! -L "$repo" ] && mkdir -p "$repo" "$copy_dir/home" || die "cannot create $copy_dir"
mkdir -m 700 "$tmp" && mkdir "$tmp/c" "$tmp/t" && mkfifo "$tmp/c/in" || die "cannot create $tmp"

# One reader and one watchdog cover everything from here to release. The reader counts every line as a sign
# of life and passes on all but heartbeats, so the connection is watched even while this shell is busy.
exec 3<&0
# The extra subshell keeps the reader from being this shell's job, whose killing it would report to the client.
(
  (
    n=0
    while IFS= read -r line; do
      n=$((n + 1)); echo "$n" > "$tmp/c/hb"
      [ "$line" = hb ] || printf "%s\\n" "$line"
    done > "$tmp/c/in"
    : > "$tmp/c/eof"
  ) <&3 3<&- >/dev/null 2>&1 &
  echo "$!" > "$tmp/c/reader"
)
read -r reader < "$tmp/c/reader"
exec < "$tmp/c/in" 3<&-
(
  hb_seen=""; hb=""; hb_at=$(date +%s)
  while kill -0 $$; do
    now=$(date +%s); why=""; deadline=""
    read -r hb < "$tmp/c/hb"
    [ "$hb" = "$hb_seen" ] || { hb_seen="$hb"; hb_at="$now"; }
    [ ! -e "$tmp/c/deadline" ] || read -r deadline < "$tmp/c/deadline"
    if [ -e "$tmp/c/eof" ]; then why=stdin_closed
    elif [ $((now - hb_at)) -ge "$hb_timeout" ]; then why=heartbeat_lost
    elif [ -n "$deadline" ] && [ "$now" -ge "$deadline" ]; then why=timeout; fi
    if [ -n "$why" ]; then
      [ -s "$tmp/c/why" ] || echo "$why" > "$tmp/c/why"
      # During setup, ending the reader ends the main shell's input. KILL, since both inherit "ignore".
      [ "$why" = timeout ] || kill -KILL "$reader"
      # Repeated every round, since a signal that arrives just before "wait" does not interrupt it.
      kill -TERM $$
    fi
    sleep "$poll" || sleep 1
  done
  kill -KILL "$reader"
  # The supervisor was killed. What it started would run on and, by holding the output open, keep the client
  # waiting. The next run could not find it either where macOS hides its environment. Secrets are left to that run.
  child=""
  [ ! -e "$tmp/c/child" ] || read -r child < "$tmp/c/child"
  stop_run 0 "REMOTE_RUN_ID=$run_id" "$child"
) </dev/null >/dev/null 2>&1 &
dog=$!

write_marker || die "cannot write $meta/marker"
cleanup_secrets "$repo" "$meta/secrets" ""
[ "$secrets_ok" -eq 1 ] || die "cannot remove secrets left by an earlier run in $repo"
leftovers="$secrets_removed"
if [ -e "$meta/removing" ]; then
  force_rm "$repo" && force_rm "$copy_dir/home" && mkdir "$repo" "$copy_dir/home" && rm -f "$meta/removing" ||
    die "cannot finish an interrupted removal of $copy_dir"
fi

[ -d "$repo/.git" ] || copy_git init -q || die "git init failed in $repo"
# Every earlier run's processes are gone, so an index lock can only be stale.
rm -f "$repo/.git/index.lock"

for d in "$work_root"/*; do
  [ "$d" != "$copy_dir" ] && read_marker "$d/meta/marker" && [ "$m_client" = "$client_id" ] || continue
  emit "COPY:\${d##*/}	$m_wt"
done
emit "READY:$(copy_git rev-parse --verify -q refs/remote-run/snapshot):$(uname -s):$(uname -m):$leftovers"

got_run=0
while IFS= read -r line; do
  case "$line" in
    ORPHAN:*)
      d="$work_root/\${line#ORPHAN:}"
      read_marker "$d/meta/marker" && [ "$m_client" = "$client_id" ] || continue
      acquire_lock "$d/meta" "$run_id" || continue
      remove_copy "$d" || { rm -f "$new_lock"; emit "NOTE:could not remove orphan copy \${d##*/}"; }
      ;;
    SYNC:*)
      copy_git clean -ffdq || die "git clean failed in $repo"
      copy_git reset --hard -q "\${line#SYNC:}" || die "git reset failed in $repo"
      copy_git clean -ffdq || die "git clean failed in $repo"
      copy_git update-ref -d refs/remote-run/bridge || die "git update-ref failed in $repo"
      ;;
    SECRET:*)
      p="\${line#SECRET:}"
      real_parents "$repo" "$p" && [ ! -L "$repo/$p" ] && [ ! -d "$repo/$p" ] || die "unsafe secret path: $p"
      sent="$sent$p
"
      ;;
    SECRETS_BEGIN)
      # The manifest exists before the first secret byte, so a later run can finish an interrupted cleanup.
      rm -f "$meta/secrets.tmp" && printf "%s" "$sent" > "$meta/secrets.tmp" && mv "$meta/secrets.tmp" "$meta/secrets" || die "cannot write $meta/secrets"
      complete=0
      while IFS= read -r line; do
        [ "$line" != SECRETS_END ] || { complete=1; break; }
        printf "%s\\n" "$line" >> "$tmp/c/secrets.b64" || die "cannot buffer secrets"
      done
      [ "$complete" -eq 1 ] || break
      if echo QQ== | base64 -d >/dev/null 2>&1; then decode=-d; else decode=-D; fi
      ( umask 077; base64 "$decode" < "$tmp/c/secrets.b64" | tar -xf - --exclude "REMOTE_RUN_ID=$run_id" -C "$repo" ) || die "secret extraction failed"
      rm -f "$tmp/c/secrets.b64" || die "cannot remove the secret buffer"
      ;;
    RUN) got_run=1; break ;;
    *) die "unknown control line" ;;
  esac
done
if [ "$got_run" -eq 0 ]; then
  caught=0; stop_reason
  [ "$why" != ok ] || why=stdin_closed
  settle
  release "$why" 125
fi
run_dir="$repo\${rel_subdir:+/$rel_subdir}"
[ -d "$run_dir" ] || die "subdirectory is not in the snapshot: $rel_subdir"

emit RUNNING
[ "$timeout_sec" -eq 0 ] || echo $(($(date +%s) + timeout_sec)) > "$tmp/c/deadline"
launch() {
  "$@" sh -c ${shellQuote(launcher)} _ "$tmp/c/why" "$run_dir" "$copy_dir/home" "$tmp/t" "$(id -un)" "$run_id" ${command} </dev/null &
  child=$!
}
listen
if command -v setsid >/dev/null; then launch setsid; else set -m 2>/dev/null; launch env; set +m 2>/dev/null; fi
await_child
stop_reason
result=$rc
settle
# From here only a lost connection stops the run, which the watchdog reports afresh.
rm -f "$tmp/c/why"
case "$why:$secrets_ok:$stopped" in ok:1:1|timeout:1:1)${params.fetchPaths.length > 0 ? fetch : ""} ;; esac
release "$why" "$result"
`
  return `sh -c ${shellQuote(body)}`
}

// Prints one "COPY<TAB>key<TAB>worktree<TAB>last used<TAB>locked<TAB>has leftover secrets" line per copy.
export function buildListCopiesScript(workRoot: string, clientId: string): string {
  const body = `
${LOCK_FNS}
for d in ${shellQuote(workRoot)}/*; do
  read_marker "$d/meta/marker" && [ "$m_client" = ${shellQuote(clientId)} ] || continue
  locked=0; if find_live_lock "$d/meta" ""; then locked=1; fi
  secrets=0; if [ -e "$d/meta/secrets" ] || [ -L "$d/meta/secrets" ]; then secrets=1; fi
  printf "COPY\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "\${d##*/}" "$m_wt" "$m_last" "$locked" "$secrets"
done
exit 0
`
  return `sh -c ${shellQuote(body)}`
}

// Prints one "REMOVED|SWEPT|LOCKED|USED|FAILED<TAB>key<TAB>secrets removed" line per action.
export function buildCleanScript(workRoot: string, clientId: string, runId: string, actions: CleanAction[]): string {
  for (const { key } of actions) assertSafeCopyKey(key)
  const items = actions.map(({ action, key, lastUsedAt }) => shellQuote(`${action}:${key}:${lastUsedAt}`)).join(" ")
  const body = `
run_id=${shellQuote(runId)}
${LOCK_FNS}${PROCESS_AND_FILE_FNS}${SECRET_FNS}
owned() { read_marker "$d/meta/marker" && [ "$m_client" = ${shellQuote(clientId)} ]; }
for item in ${items}; do
  key="\${item#*:}"; listed="\${key#*:}"; key="\${key%%:*}"; d=${shellQuote(workRoot)}/"$key"; secrets_removed=0
  owned || continue
  acquire_lock "$d/meta" "$run_id"
  case $? in 0) ;; 1) printf "LOCKED\\t%s\\n" "$key"; continue ;; *) printf "FAILED\\t%s\\n" "$key"; continue ;; esac
  result=FAILED
  case "$item" in
    remove:*)
      # The listing was made without the lock, so a run may have used the copy since.
      if ! owned || [ "$m_last" != "$listed" ]; then result=USED
      elif remove_copy "$d"; then result=REMOVED; fi ;;
    sweep:*) cleanup_secrets "$d/repo" "$d/meta/secrets" ""; if [ "$secrets_ok" -eq 1 ]; then result=SWEPT; fi ;;
  esac
  rm -f "$new_lock"
  printf "%s\\t%s\\t%s\\n" "$result" "$key" "$secrets_removed"
done
exit 0
`
  return `sh -c ${shellQuote(body)}`
}

// Counts live runs under $work_root, or leaves active_runs empty if they cannot be counted; embedded in the machine probe.
export const COUNT_ACTIVE_RUNS = `
${LOCK_FNS}
active_runs=""
if count_live_runs "$work_root" ""; then active_runs="$live_runs"; fi
`
