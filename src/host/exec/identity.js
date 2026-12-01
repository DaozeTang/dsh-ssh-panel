/**
 * One-shot remote session identity: which account the server actually granted,
 * where its home is, and which machine this is.
 *
 * A connection used to hand the model only "username@host:port" - the account
 * we ASKED for, never the account the server granted, and never a home path.
 * Every conversation therefore rediscovered the same facts with its own
 * whoami / id / echo $HOME / uname pipeline before it dared to act, and those
 * answers disagreed between the non-login exec channel and the panel's login
 * shell. This module answers all of them in the read-only exec channel the
 * connection already opened for `echo $SHELL`.
 *
 * The script is deliberately shell-family agnostic: sshd runs it through the
 * user's login shell, which may be fish or csh, so it is wrapped in `sh -c`
 * and contains no single quote at all (the wrapper then needs no escaping).
 * Everything is a read: no writes, no sudo, and no /proc dependency for the
 * facts that matter on macOS and the BSDs too.
 */
import { shellQuote } from "../../shared/shell-quote.js";

/** First line of the probe output; exact match so an echoed command cannot fake it. */
export const IDENTITY_MARKER = "__DSH_SSH_PANEL_ID_V1__";
/** Last line: without it the run was truncated (a device that does not speak sh). */
export const IDENTITY_END = "__DSH_SSH_PANEL_ID_END__";

/** Group lists longer than this carry no usable signal and only cost context. */
const MAX_GROUPS = 16;

/**
 * The probe body. Every value is printed as `key=value` on its own line; the
 * parser strips os-release quoting, so the script needs no sed/tr for it and
 * the no-single-quote invariant survives.
 *
 * @returns {string} a POSIX sh script, safe inside `sh -c '...'`.
 */
export function buildIdentityScript() {
  return [
    `printf "%s\\n" "${IDENTITY_MARKER}"`,
    `printf "user=%s\\n" "$(id -un 2>/dev/null)"`,
    `printf "uid=%s\\n" "$(id -u 2>/dev/null)"`,
    `printf "gid=%s\\n" "$(id -g 2>/dev/null)"`,
    `printf "groups=%s\\n" "$(id -Gn 2>/dev/null)"`,
    `printf "home=%s\\n" "$HOME"`,
    `printf "shell=%s\\n" "\${SHELL:-}"`,
    `printf "start=%s\\n" "$(pwd -P 2>/dev/null)"`,
    `printf "host=%s\\n" "$(uname -n 2>/dev/null)"`,
    `printf "sysname=%s\\n" "$(uname -s 2>/dev/null)"`,
    `printf "kernel=%s\\n" "$(uname -r 2>/dev/null)"`,
    `printf "arch=%s\\n" "$(uname -m 2>/dev/null)"`,
    `printf "os=%s\\n" "$(grep -m1 "^PRETTY_NAME=" /etc/os-release 2>/dev/null)"`,
    `printf "macos=%s\\n" "$(sw_vers -productVersion 2>/dev/null)"`,
    `printf "path=%s\\n" "$PATH"`,
    `printf "docker=%s\\n" "$([ -f /.dockerenv ] && printf yes || printf no)"`,
    `printf "cgroup=%s\\n" "$(head -n 5 /proc/1/cgroup 2>/dev/null | tr "\\n" " ")"`,
    `printf "%s\\n" "${IDENTITY_END}"`
  ].join("\n");
}

/**
 * The exact command line sent over the exec channel. Kept beside the script so
 * a test can assert the whole wire string (no single quote, marker first, end
 * marker last) instead of guessing at it.
 *
 * @returns {string} the command sshd will run through the login shell.
 */
export function buildIdentityCommand() {
  return `sh -c ${shellQuote(buildIdentityScript())}`;
}

/**
 * The login shell's PATH, in its own words. Run only when the login shell is
 * POSIX-family: fish stores PATH as a list, so asking it would report a
 * space-joined answer that looks like a path and is not one.
 *
 * @param {string} shell - absolute login shell path, e.g. "/bin/bash".
 * @returns {string} the command line.
 */
export function buildLoginPathCommand(shell) {
  return `${shellQuote(shell)} -lc 'printf %s "$PATH"'`;
}

/**
 * Wrap one command so it runs under the login shell, with the profile files a
 * panel terminal would have read.
 *
 * `ssh_exec` normally runs a NON-login, non-interactive shell: PATH entries
 * installed by /etc/profile, ~/.profile or ~/.bash_profile (pyenv, conda,
 * modules, ~/.local/bin) simply do not exist there, so `which python` answers
 * differently from the shell the operator is watching. Opting in is explicit
 * because sourcing a profile can also print banners into stdout.
 *
 * @param {string} shell - absolute login shell path.
 * @param {string} command - the command as the caller wrote it.
 * @returns {string} a command line that runs `command` under `shell -lc`.
 */
export function buildLoginShellCommand(shell, command) {
  return `${shellQuote(shell)} -lc ${shellQuote(command)}`;
}

/**
 * The opt-in privilege check.
 *
 * `sudo -n true` is deliberately NOT part of the identity probe: it writes an
 * auth-log entry on some servers and can stall for seconds against a slow
 * NSS backend, which is too much for a fact nobody asked for. `ssh_info`
 * requests it explicitly, and the answer is cached on the connection.
 *
 * @returns {string} a command line that prints root | sudo-nopasswd | user.
 */
export function buildPrivilegeCommand() {
  return `sh -c ${shellQuote('if [ "$(id -u 2>/dev/null)" = 0 ]; then printf root; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then printf sudo-nopasswd; else printf user; fi')}`;
}

const CONTAINER_PATTERN = /(docker|kubepods|lxc|containerd|podman)/i;

/** Parse one decimal field, or null when the server said nothing usable. */
function numberField(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** An absolute POSIX path, or null (Windows shells answer "C:\\..."). */
function pathField(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.startsWith("/") && !text.includes("\u0000") ? text : null;
}

/** `PRETTY_NAME="Ubuntu 22.04.5 LTS"` -> `Ubuntu 22.04.5 LTS`. */
function osField(value) {
  let text = typeof value === "string" ? value.trim() : "";
  if (text.startsWith("PRETTY_NAME=")) text = text.slice("PRETTY_NAME=".length).trim();
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) {
    text = text.slice(1, -1).trim();
  }
  return text.length > 0 ? text : null;
}

/**
 * Turn one probe run into the identity the connection caches.
 *
 * `null` means "this host never answered the script" (no marker line): a
 * network-CLI device or a Windows default shell. A marker without the end
 * line is reported as `partial` - the fields that arrived are still true.
 *
 * @param {string} stdout - the exec channel's stdout.
 * @param {{requestedUser?: string}} [options] - the SSH account we asked for.
 * @returns {object|null} the identity, or null when the host did not answer.
 */
export function parseIdentityOutput(stdout, options = {}) {
  const text = typeof stdout === "string" ? stdout : "";
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === IDENTITY_MARKER);
  if (start === -1) return null;
  const fields = new Map();
  let ended = false;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === IDENTITY_END) { ended = true; break; }
    const equals = line.indexOf("=");
    // A value may legitimately contain "="; only the first one splits.
    if (equals <= 0) continue;
    fields.set(line.slice(0, equals), line.slice(equals + 1));
  }
  const get = (key) => (fields.has(key) ? fields.get(key).trim() : "");
  const user = get("user");
  const shellPath = pathField(get("shell"));
  const groups = get("groups").split(/\s+/).filter(Boolean);
  const cgroup = get("cgroup");
  const osName = osField(get("os")) ?? (get("macos") !== "" ? `macOS ${get("macos")}` : null);
  const identity = {
    probe: ended ? "ok" : "partial",
    user: user !== "" ? user : null,
    uid: numberField(get("uid")),
    gid: numberField(get("gid")),
    // The cap keeps a machine with 200 groups from eating the model's context.
    groups: groups.length > MAX_GROUPS ? [...groups.slice(0, MAX_GROUPS), "..."] : groups,
    home: pathField(get("home")),
    // Where the exec channel actually starts. Equal to home normally; different
    // behind a chroot, and "/" when sshd could not enter the home at all.
    startDir: pathField(get("start")),
    shell: shellPath,
    loginShell: shellPath === null ? null : shellPath.slice(shellPath.lastIndexOf("/") + 1).toLowerCase() || null,
    hostname: get("host") || null,
    sysname: get("sysname") || null,
    kernel: get("kernel") || null,
    arch: get("arch") || null,
    os: osName ?? (get("sysname") !== "" ? get("sysname") : null),
    container: get("docker") === "yes" ? "docker" : (CONTAINER_PATTERN.exec(cgroup)?.[1].toLowerCase() ?? null),
    execPath: get("path") || null,
    // Passwordless sudo is NOT probed: it writes to the server's auth log and can
    // stall on a slow NSS backend. ssh_info can ask for it explicitly instead.
    privilege: numberField(get("uid")) === 0 ? "root" : null
  };
  const requested = typeof options.requestedUser === "string" ? options.requestedUser : "";
  // The server may run this session under an account other than the one we
  // authenticated as (ForceCommand, a bastion wrapper, a login script that
  // execs `su`). Every later command runs as THAT account, so it is worth a
  // loud warning rather than a silent surprise.
  identity.loginMismatch = requested !== "" && identity.user !== null && identity.user !== requested;
  return identity;
}

/**
 * One line for a connection list or a prompt context: who, home, machine.
 * Empty when the host never answered.
 *
 * @param {object|undefined|null} identity - a cached identity.
 * @returns {string} e.g. `tangdz, home /home/tangdz, Ubuntu 22.04.5 LTS`.
 */
export function identitySummary(identity) {
  if (identity === undefined || identity === null || identity.probe === "unsupported") return "";
  const parts = [];
  if (identity.user !== null) parts.push(identity.user);
  if (identity.home !== null) parts.push(`home ${identity.home}`);
  if (identity.os !== null) parts.push(identity.os);
  return parts.join(", ");
}

/**
 * The full line for a connect result: account, ids, home, shell, machine.
 *
 * @param {object|undefined|null} identity - a cached identity.
 * @returns {string} e.g. `tangdz (uid 1000, gid 1000) · home /home/tangdz · /bin/bash · Ubuntu 22.04.5 LTS · Linux 5.15.0-185-generic x86_64`.
 */
export function identityDetail(identity) {
  if (identity === undefined || identity === null || identity.probe === "unsupported") return "";
  const parts = [];
  if (identity.user !== null) {
    const ids = [];
    if (identity.uid !== null) ids.push(`uid ${identity.uid}`);
    if (identity.gid !== null) ids.push(`gid ${identity.gid}`);
    parts.push(ids.length > 0 ? `${identity.user} (${ids.join(", ")})` : identity.user);
  }
  if (identity.home !== null) parts.push(`home ${identity.home}`);
  if (identity.shell !== null) parts.push(identity.shell);
  if (identity.os !== null) parts.push(identity.os);
  const machine = [identity.sysname, identity.kernel, identity.arch].filter((value) => typeof value === "string" && value !== "");
  if (machine.length > 0) parts.push(machine.join(" "));
  return parts.join(" · ");
}

/**
 * The warning a mismatched account deserves, or null.
 *
 * @param {object|undefined|null} identity - a cached identity.
 * @param {string} requestedUser - the account the connection authenticated as.
 * @returns {string|null} one sentence naming both sides.
 */
export function identityMismatchWarning(identity, requestedUser) {
  if (identity === undefined || identity === null || identity.loginMismatch !== true) return null;
  return `The server logged this session in as ${identity.user}, not ${requestedUser} - every ssh_exec command runs as ${identity.user}.`;
}