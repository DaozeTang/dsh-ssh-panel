
import { t } from "../../i18n/core.js";
import { shellQuote } from "../policy/safety.js";

/** Resolve a unique foreground POSIX shell on this SSH transport, never by PID age. */
export const EXEC_CWD_MARKER = '__DSH_SSH_PANEL_CWD_V2__';
export const EXEC_CWD_ERROR_PREFIX = 'ssh_exec:';
const POSIX_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ash', 'ksh', 'mksh']);
export function posixLoginShell(name) {
  return typeof name === 'string' && POSIX_SHELLS.has(name.toLowerCase());
}

/**
 * procRoot is injectable for filesystem fixtures; production always uses /proc.
 *
 * `tty` narrows the resolver to one terminal's shell. Until 0.2.2 a connection
 * carried exactly one interactive terminal, so "the unique foreground shell on
 * this transport" was a valid way to find it. Per-conversation terminals make
 * several shells the normal case, and "several matches" degrades to the login
 * directory — precisely when the inheritance matters most. The host learns each
 * terminal's tty (see terminal-census.js) and passes it here, which makes the
 * match exact again while every idle/foreground rule stays in force.
 */
/**
 * The pid the tty census learned for one terminal, when it knows one.
 *
 * `buildCwdResolverPrefix` uses it as a hint so the common case costs one
 * pid instead of a scan of every process on the machine.
 */
export function censusPidFor(conn, tty) {
  if (typeof tty !== 'string' || tty === '') return null;
  const row = (conn?.ttyCensus ?? []).find((candidate) => candidate?.tty === tty);
  return Number.isSafeInteger(row?.pid) && row.pid > 0 ? row.pid : null;
}

export function buildCwdResolverPrefix({ procRoot = '/proc', tty = null, pid = null } = {}) {
  const ttyFilter = typeof tty === 'string' && tty.startsWith('/') ? tty : '';
  // The hint is only meaningful together with the tty filter: without it a
  // recycled pid could point at an unrelated interactive shell.
  const pidHint = ttyFilter !== '' && Number.isSafeInteger(pid) && pid > 0 ? String(pid) : '';
  return `
__dsh_tty_filter=${shellQuote(ttyFilter)}
__dsh_hint=${shellQuote(pidHint)}
__dsh_find_shell() {
  __dsh_count=0; __dsh_seen=0; __dsh_busy=0; __dsh_nonint=0; __dsh_pid=''; __dsh_detail=''
  __dsh_hint_tried=''; __dsh_hint_path=''
  # A hint only helps together with a tty filter, and it is tried first: one
  # pid instead of every process on the machine.
  if [ -z "$__dsh_tty_filter" ]; then __dsh_hint=''; fi
  if [ -n "$__dsh_hint" ]; then __dsh_hint_path=${shellQuote(procRoot)}/"$__dsh_hint"; fi
  [ -n "$SSH_CONNECTION" ] || return 1
  for __dsh_p in $__dsh_hint_path ${shellQuote(procRoot)}/[0-9]*; do
    __dsh_n=\${__dsh_p##*/}
    case $__dsh_n in ''|*[!0-9]*) continue ;; esac
    # The hinted pid is in this list twice (explicitly, then through the
    # glob): inspect it once.
    if [ -n "$__dsh_hint_path" ] && [ "$__dsh_p" = "$__dsh_hint_path" ]; then
      if [ -n "$__dsh_hint_tried" ]; then continue; fi
      __dsh_hint_tried=1
    fi
    __dsh_t=$(readlink "$__dsh_p/fd/0" 2>/dev/null) || continue
    case $__dsh_t in /dev/pts/*|/dev/tty[0-9]*|/dev/ttys[0-9]*) ;; *) continue ;; esac
    if [ -n "$__dsh_tty_filter" ] && [ "$__dsh_t" != "$__dsh_tty_filter" ]; then continue; fi
    __dsh_c=$(cat "$__dsh_p/comm" 2>/dev/null) || continue
    case $__dsh_c in bash|zsh|sh|dash|ash|ksh|mksh) ;; *) continue ;; esac
    tr '\\0' '\\n' < "$__dsh_p/environ" 2>/dev/null | grep -Fxq "SSH_CONNECTION=$SSH_CONNECTION" || continue
    __dsh_seen=$((__dsh_seen + 1))
    __dsh_stat=$(cat "$__dsh_p/stat" 2>/dev/null) || continue
    __dsh_stat=\${__dsh_stat##*) }
    # Field-split through read, not through unquoted expansion: zsh keeps
    # SH_WORD_SPLIT off by default, so \`set -- $__dsh_stat\` yields one word
    # there and every field below reads back empty. read splits on IFS in
    # every shell this resolver may be handed to.
    __dsh_st=''; __dsh_ppid=''; __dsh_pgrp=''; __dsh_sid=''; __dsh_tty=''; __dsh_tpgid=''
    read -r __dsh_st __dsh_ppid __dsh_pgrp __dsh_sid __dsh_tty __dsh_tpgid __dsh_rest <<EOF
$__dsh_stat
EOF
    [ -n "$__dsh_tpgid" ] && [ "$__dsh_pgrp" = "$__dsh_tpgid" ] && [ "$__dsh_tty" != 0 ] || {
      __dsh_busy=$((__dsh_busy + 1))
      # Status 3 names up to three rejected candidates, so a "terminal busy"
      # report can be told apart from a resolver-side mismatch in the field.
      [ "$__dsh_busy" -le 3 ] && __dsh_detail="$__dsh_detail $__dsh_c($__dsh_n pgrp=$__dsh_pgrp tpgid=$__dsh_tpgid)"
      continue
    }
    # Foreground is necessary but not sufficient: bash -c/script jobs are
    # noninteractive, even when they inherit the terminal and SSH environment.
    __dsh_args=$(tr '\\0' '\\n' < "$__dsh_p/cmdline" 2>/dev/null | sed '1d')
    __dsh_valid=yes
    while IFS= read -r __dsh_arg; do
      case $__dsh_arg in ''|-i|-l|-il|-li|-|--|-s|--login|--noprofile|--norc) ;; *) __dsh_valid=no ;; esac
    done <<EOF
$__dsh_args
EOF
    [ "$__dsh_valid" = yes ] || {
      __dsh_nonint=$((__dsh_nonint + 1))
      [ "$__dsh_nonint" -le 3 ] && __dsh_detail="$__dsh_detail $__dsh_c($__dsh_n non-interactive)"
      continue
    }
    __dsh_count=$((__dsh_count + 1)); __dsh_pid=$__dsh_n
    # The tty filter makes the hint's answer unique: no need to scan on.
    if [ -n "$__dsh_hint" ] && [ "$__dsh_n" = "$__dsh_hint" ]; then break; fi
  done
  if [ "$__dsh_count" -eq 1 ]; then printf '%s' "$__dsh_pid"; return 0; fi
  [ "$__dsh_count" -gt 1 ] && return 2
  [ "$__dsh_seen" -eq 0 ] && return 1
  # Status 3 carries the rejected-candidate summary on stdout: the function
  # runs inside command substitution, so plain variables cannot cross back.
  printf '%s' "$__dsh_detail"
  return 3
}
__dsh_out=$(__dsh_find_shell); __dsh_status=$?
__dsh_pid=''; __dsh_encoded=''
if [ "$__dsh_status" -eq 0 ]; then
  __dsh_pid=$__dsh_out
  if ! cd -- ${shellQuote(procRoot)}/"$__dsh_pid"/cwd 2>/dev/null || ! pwd -P >/dev/null 2>&1; then
    printf '${EXEC_CWD_MARKER}\\n'
    printf '%s\\n' '${EXEC_CWD_ERROR_PREFIX} interactive directory is unavailable; command was not executed' >&2
    exit 125
  fi
  # The kernel cwd is right, but $PWD still names the proc path: bash trusts
  # any $PWD that resolves to the same inode, so a plain pwd in the user's
  # command printed that synthetic path instead of the directory it stands for.
  cd -- "$(pwd -P)" 2>/dev/null || true
  __dsh_encoded=$(pwd -P | base64 | tr -d '\\r\\n')
elif [ "$__dsh_status" -eq 2 ]; then
  printf '%s\\n' '${EXEC_CWD_ERROR_PREFIX} multiple interactive shells match this connection; continuing from the login directory' >&2
elif [ "$__dsh_status" -eq 3 ]; then
  __dsh_msg='${EXEC_CWD_ERROR_PREFIX} interactive shell is busy or non-interactive; continuing from the login directory'\${__dsh_out:+ candidates:$__dsh_out}
  printf '%s\\n' "$__dsh_msg" >&2
fi
printf '${EXEC_CWD_MARKER}%s\\n' "$__dsh_encoded"
`.trim();
}
export function buildCwdAwareCommand(command, options) {
  return `${buildCwdResolverPrefix(options)}\n${command}`;
}

/** Decode the actual post-cd pwd, including spaces and newline-containing names. */
export function extractExecCwd(stdout) {
  const text = String(stdout ?? '');
  if (!text.startsWith(EXEC_CWD_MARKER)) return { cwd: null, stdout: text };
  const newline = text.indexOf('\n');
  if (newline === -1) return { cwd: null, stdout: '' };
  const encoded = text.slice(EXEC_CWD_MARKER.length, newline);
  const decoded = /^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ? Buffer.from(encoded, 'base64').toString('utf8') : '';
  const cwd = decoded.endsWith('\n') ? decoded.slice(0, -1) : '';
  return { cwd: cwd.startsWith('/') && !cwd.includes('\0') ? cwd : null, stdout: text.slice(newline + 1) };
}
export function execEchoWarning(cwd) {
  if (cwd !== null) return null;
  return t('\x1b[90m[ssh_exec · 未确认交互目录；请以退出码和错误信息确认是否执行，未探测到终端时使用登录初始目录]\x1b[0m');
}
