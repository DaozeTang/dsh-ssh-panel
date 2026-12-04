/**
 * Non-interactive exec channels, network-CLI fallback and the terminal input gate.
 */
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { extractCliPrompt, promptReturned, cliPageRequested, stripCliOutput, sanitizeCliCommand } from "../exec/network-cli.js";
import { assessShellCommand, CATEGORY_DELETE_FILES } from "../policy/safety.js";
import { buildTrashCommand, parseSimpleDeleteCommand, parseTrashOutput } from "../files/trash.js";
import { EXEC_CWD_ERROR_PREFIX, buildCwdAwareCommand, censusPidFor, execEchoWarning, extractExecCwd, posixLoginShell } from "../exec/cwd.js";
import { buildIdentityCommand, buildLoginPathCommand, buildLoginShellCommand, buildPrivilegeCommand, parseIdentityOutput } from "../exec/identity.js";
import { processTerminalInput } from "../terminal/input.js";
import { anonymousSessions, pickOwnerSession } from "../terminal/owner.js";
import { fail } from "../../rpc/envelope.js";
import { t } from "../../i18n/core.js";
import { appendCapped, tailCapped, normalizeTerminalEol } from "./text.js";
import { LOGIN_SHELL_PROBE_RETRY_MS, OPERATOR_APPROVAL_TTL_MS } from "./constants.js";

export const withExec = (Base) => class extends Base {
  // ── Agent-facing helpers (called directly by tools, not over the wire) ────

  /**
   * Open one non-interactive exec channel and collect stdout/stderr until the
   * channel closes or the timeout fires (then the channel is closed and the
   * timeout flag set). Shared by the batch channel (raw) and the agent
   * ssh_exec path (mirrored into the panel terminal).
   */
  async collectExecOutput(client, command, timeoutMs, outputLimit = this.config.maxCommandOutputBytes, monitor) {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
    // One budget covers the whole operation: the channel-open round trip and
    // the command itself. ssh2 puts no timer on the exec request, so a peer
    // that accepts the packet but never opens the channel used to leave this
    // await pending forever — and every caller (ssh_exec, the monitor probe,
    // the login-shell probe, batch) hung on a promise that could never settle.
    const deadline = Date.now() + budget;
    const state = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
    const openedAt = Date.now();
    let openSettled = false;
    const resolveLease = (stream) => {
      if (monitor === undefined || openSettled) return;
      openSettled = true;
      monitor.onOpen(stream);
    };
    const stream = await new Promise((resolve, reject) => {
      let settled = false;
      const openTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, budget);
      const opened = (error, openedStream) => {
        resolveLease(error ? null : openedStream);
        if (settled) {
          // The peer answered after the deadline: the channel belongs to
          // nobody now, so give it back instead of adopting it. destroy() is
          // end+close in ssh2; a bare close() would wait on the same silent
          // peer that just missed the deadline.
          try {
            if (typeof openedStream?.destroy === "function") openedStream.destroy();
            else openedStream?.close?.();
          } catch {}
          return;
        }
        settled = true;
        clearTimeout(openTimer);
        if (error) reject(error);
        else resolve(openedStream);
      };
      try {
        client.exec(command, { pty: false }, opened);
      } catch (error) {
        resolveLease(null);
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        reject(error);
      }
    });
    if (stream === null || stream === undefined) {
      state.timedOut = true;
      state.openTimedOut = true;
      return state;
    }
    if (monitor !== undefined) {
      state.openMs = Math.max(0, Date.now() - openedAt);
      state.firstByteMs = null;
      state.stdoutBytes = 0;
      state.stderrBytes = 0;
    }
    // One decoder per pipe: an SSH packet boundary can fall inside a UTF-8
    // sequence, and decoding each chunk on its own turned both halves into
    // U+FFFD (most visible with Chinese and emoji output).
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const collect = (which, decoder, text) => {
      const result = appendCapped(state[which], text, outputLimit);
      state[which] = result.text;
      state.truncated ||= result.truncated;
    };
    const flushDecoders = () => {
      collect("stdout", stdoutDecoder, stdoutDecoder.end());
      collect("stderr", stderrDecoder, stderrDecoder.end());
    };
    let settle = () => {};
    let settled = false;
    let timer;
    let completionTimer;
    const observed = (field, chunk) => {
      if (monitor === undefined) return;
      if (state.firstByteMs === null && chunk.length !== 0) state.firstByteMs = Math.max(0, Date.now() - openedAt);
      state[field] += chunk.length;
    };
    const onStdout = (chunk) => {
      const length = state.stdout.length;
      observed("stdoutBytes", chunk);
      collect("stdout", stdoutDecoder, stdoutDecoder.write(chunk));
      // The fixed probe puts its terminator last. Scan only new text and a
      // short overlap so very large frames still cost linear time to inspect.
      if (monitor !== undefined && completionTimer === undefined && monitor.isComplete(state.stdout.slice(Math.max(0, length - 8)))) {
        completionTimer = setTimeout(() => { state.closeTimedOut = true; finish(true); }, 75);
      }
    };
    const onStderr = (chunk) => { observed("stderrBytes", chunk); collect("stderr", stderrDecoder, stderrDecoder.write(chunk)); };
    const onClose = (code) => {
      state.exitCode = typeof code === "number" ? code : null;
      finish(false);
    };
    const onError = () => { state.streamError = true; finish(true); };
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(completionTimer);
      stream.removeListener?.("data", onStdout);
      stream.removeListener?.("close", onClose);
      stream.removeListener?.("error", onError);
      stream.stderr?.removeListener?.("data", onStderr);
    };
    // Settling is local-first. ssh2 destroy() sends EOF and CLOSE, but the
    // peer can withhold its acknowledgement. The sampler tracks this lease
    // separately; resolving the read is not proof of remote process exit.
    const finish = (destroy) => {
      if (settled) return;
      settled = true;
      flushDecoders();
      cleanup();
      if (destroy) { try { stream.destroy(); } catch {} }
      settle();
    };
    const finished = new Promise((resolve) => { settle = resolve; });
    stream.on("data", onStdout);
    stream.stderr?.on?.("data", onStderr);
    stream.on("close", onClose);
    stream.on("error", onError);
    const remaining = Math.max(1, deadline - Date.now());
    timer = setTimeout(() => { state.timedOut = true; finish(true); }, remaining);
    await finished;
    return state;
  }

  /**
   * Run one command over a dedicated exec channel. No policy gate and no
   * terminal mirror: used by the batch channel, where the operator already
   * confirmed the command against a chosen server list. Returns raw output.
   */
  async execRawOnClient(client, command, timeoutMs = 30000) {
    try {
      return { ok: true, value: await this.collectExecOutput(client, command, timeoutMs) };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    }
  }

  /**
   * One-time probe of the remote session's identity — which account this
   * connection really runs as, where its home is, and which machine it is —
   * cached on the connection record.
   *
   * It replaces the old `echo $SHELL` probe rather than adding a second
   * channel: the same read-only exec round trip now answers "who am I" as well
   * as "which shell". Without that answer the model received nothing but the
   * username we ASKED for, so every conversation rediscovered the same facts
   * with its own whoami/id/echo $HOME/uname pipeline before it dared to act.
   *
   * A transient failure clears itself so a later exec can retry; a host that
   * answers the channel with something other than the probe (a VRP banner, a
   * Windows cmd.exe echo) is remembered as "unsupported" so nothing asks again.
   *
   * @param {object} conn - live connection record.
   * @returns {Promise<object|null>} the identity, or null when the host never
   *   answered (network CLI, Windows default shell, silent exec channel).
   */
  async resolveRemoteIdentity(conn) {
    if (conn.identity !== undefined) return conn.identity;
    if (conn.identityProbe !== undefined) return conn.identityProbe;
    // A silent probe is retried later, not turned into a permanent fact: a
    // slow NFS home or a temporarily full MaxSessions looks exactly like a
    // network device, and caching "no shell" for the record's lifetime routed
    // every later exec through the interactive terminal with no way back.
    if (typeof conn.identityRetryAt === "number" && Date.now() < conn.identityRetryAt) {
      return null;
    }
    const probe = this.collectExecOutput(conn.client, buildIdentityCommand(), 10000)
      .then((state) => {
        // This probe is the authoritative exec-channel test in BOTH directions:
        // a timeout with nothing back may be the network-device signature (#33)
        // — or a healthy host having a bad minute — while an identity coming
        // back proves the channel works, so a stall remembered earlier is
        // cleared instead of downgrading a healthy host for good.
        if (state.timedOut && state.stdout === "" && state.exitCode === null) {
          conn.execStalled = true;
          // Back off geometrically: a real network device would otherwise get
          // one fresh exec channel every minute for the life of the process.
          const failures = (conn.identityFailures ?? 0) + 1;
          conn.identityFailures = failures;
          const delay = Math.min(60 * 60 * 1000, LOGIN_SHELL_PROBE_RETRY_MS * 2 ** Math.min(failures - 1, 5));
          conn.identityRetryAt = Date.now() + delay;
          return null;
        }
        conn.execStalled = false;
        conn.identityFailures = 0;
        conn.identityRetryAt = undefined;
        // The connection's own username is what we authenticated as; the
        // probe reports what the server granted, which can differ behind a
        // ForceCommand or a bastion wrapper.
        const identity = parseIdentityOutput(state.stdout, { requestedUser: conn.username });
        conn.identity = identity ?? { probe: "unsupported" };
        conn.loginShell = identity === null ? null : identity.loginShell;
        return conn.identity;
      })
      .catch(() => {
        // Leave identity undefined: the next exec re-probes once the transport
        // is healthy again. This call keeps the plain behavior.
        return null;
      });
    conn.identityProbe = probe;
    const clear = () => { if (conn.identityProbe === probe) conn.identityProbe = undefined; };
    probe.then(clear, clear);
    return probe;
  }

  /**
   * The connection's already-probed identity, or undefined when it has not been
   * asked yet. Never touches the wire: list and prompt paths must not block.
   *
   * @param {string|undefined} connectionId - the connection, or the active one.
   * @returns {object|undefined} the cached identity.
   */
  cachedIdentity(connectionId) {
    const selected = this.resolveConnection(connectionId);
    return selected.ok ? selected.connection.identity : undefined;
  }

  /**
   * Probe (or deliberately re-probe) one connection's identity for a tool.
   *
   * A refresh exists because the operator can change who the session is from
   * inside the panel terminal (`sudo -i`, `docker exec -it`) or remount the
   * home; the cached answer would then describe a session that no longer exists.
   *
   * @param {{connectionId?: string, refresh?: boolean}} [request] - target and
   *   whether the cached answer should be discarded first.
   * @returns {Promise<{ok: true, value: object|null}|{ok: false, error: object}>}
   */
  async probeIdentity(request = {}) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (request.refresh === true) {
      conn.identity = undefined;
      conn.identityRetryAt = undefined;
    }
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${selected.connectionId}" is down and could not be re-established`) };
    }
    return { ok: true, value: await this.resolveRemoteIdentity(conn) };
  }

  /**
   * The uid the interactive shell on one terminal's tty had when the census
   * looked at it, or null when that is unknown (not Linux, no tty learned yet).
   *
   * It answers "is the shell I am watching a different account than the one
   * ssh_exec runs as?" — the sudo/su surprise where the prompt says root and
   * the command runs as the login user.
   *
   * @param {string} sessionId - a live PTY session id.
   * @returns {number|null} the shell's uid, or null.
   */
  terminalShellUid(sessionId) {
    const session = this.sessions?.get?.(sessionId);
    if (session === undefined) return null;
    const tty = session.tty;
    if (typeof tty !== "string" || tty === "") return null;
    const conn = this.connections?.get?.(session.connectionId);
    const row = (conn?.ttyCensus ?? []).find((candidate) => candidate.tty === tty);
    return typeof row?.uid === "number" ? row.uid : null;
  }

  /**
   * The PATH the login shell reports, or null when it cannot be asked.
   *
   * `ssh_exec` runs a non-login shell, so `which python` there can disagree
   * with the terminal the operator is looking at: profile files add pyenv,
   * conda, modules and ~/.local/bin. Reporting both paths turns that silent
   * disagreement into a fact the model can reason about.
   *
   * Only POSIX-family shells are asked: fish keeps PATH as a list, so its
   * answer would look like a path and not be one.
   *
   * @param {{connectionId?: string, refresh?: boolean}} [request] - target.
   * @returns {Promise<{ok: true, value: string|null}|{ok: false, error: object}>}
   */
  async probeLoginPath(request = {}) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (request.refresh === true) conn.loginPath = undefined;
    if (conn.loginPath !== undefined) return { ok: true, value: conn.loginPath };
    const shell = await this.resolveLoginShell(conn);
    if (!posixLoginShell(shell)) return { ok: true, value: null };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${selected.connectionId}" is down and could not be re-established`) };
    }
    // The absolute shell path the identity probe saw answers best; the bare
    // family name is a working fallback (the login shell resolves itself).
    const state = await this.collectExecOutput(conn.client, buildLoginPathCommand(conn.identity?.shell ?? shell), 5000);
    const answer = state.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    conn.loginPath = answer.includes("/") ? answer : null;
    return { ok: true, value: conn.loginPath };
  }

  /**
   * Whether this account can escalate — asked only when a tool call asks for it.
   *
   * The answer is one of "root" | "sudo-nopasswd" | "user", cached for the
   * connection because the operator's sudoers file does not change per command.
   *
   * @param {{connectionId?: string, refresh?: boolean}} [request] - target.
   * @returns {Promise<{ok: true, value: string}|{ok: false, error: object}>}
   */
  async probePrivilege(request = {}) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (request.refresh === true) conn.privilege = undefined;
    if (typeof conn.privilege === "string") return { ok: true, value: conn.privilege };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${selected.connectionId}" is down and could not be re-established`) };
    }
    const state = await this.collectExecOutput(conn.client, buildPrivilegeCommand(), 5000);
    // The device may echo the command; the answer is the LAST line printed.
    const answer = state.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    const value = answer === "root" || answer === "sudo-nopasswd" ? answer : "user";
    conn.privilege = value;
    return { ok: true, value };
  }

  /**
   * The shell sshd runs exec channels through — not necessarily the one the
   * panel's interactive PTY shows. Thin wrapper over the cached identity so the
   * call sites that only need the family name stay unchanged.
   *
   * @param {object} conn - live connection record.
   * @returns {Promise<string|null>} e.g. "bash", or null when unknown.
   */
  async resolveLoginShell(conn) {
    // A known family answers without the wire: the exec path asks this on every
    // command, and the identity probe is one round trip that must happen once.
    if (conn.loginShell !== undefined) return conn.loginShell;
    const identity = await this.resolveRemoteIdentity(conn);
    return identity?.loginShell ?? null;
  }

  /**
   * A real exec channel completed. Whatever made the login-shell probe time
   * out is no longer true, so stop routing this connection to the terminal.
   * The cached shell name is left alone — an empty `$SHELL` is a fact about
   * the server, not a failure — only the probe backoff and the stall flag go.
   */
  markExecChannelHealthy(conn) {
    conn.execStalled = false;
    conn.identityFailures = 0;
    conn.identityRetryAt = undefined;
  }

  /**
   * Run one command over a dedicated exec channel on a connection. The
   * command line and its output are ALSO appended to the connection's shell
   * session buffers (if any), so the panel shows what the agent did.
   */
  /**
   * The one terminal this caller acts on.
   *
   * Resolution is: the conversation's own live terminal, else the connection's
   * single anonymous terminal (claimed here, so "open a terminal in the panel,
   * then let the agent use it" survives the upgrade), else nothing. Never
   * "whichever shell happens to be first" — that is the sharing this change
   * removes.
   *
   * @param {string} connectionId - the server.
   * @param {unknown} ownerSessionId - the calling conversation.
   * @returns {object|undefined} the terminal record, when one exists.
   */
  ownerTerminalFor(connectionId, ownerSessionId) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return undefined;
    const existing = pickOwnerSession(this.sessions, conn, ownerSessionId);
    if (existing !== undefined) return existing;
    const anonymous = anonymousSessions(this.sessions, conn);
    if (anonymous.length !== 1) return undefined;
    return this.claimTerminal(conn, anonymous[0], ownerSessionId);
  }

  async execOnConnection(connectionId, command, timeoutMs = 30000, approvalToken, ownerSessionId, options = {}) {
    const policy = this.resolveExecPolicy(connectionId, ownerSessionId);
    const decision = assessShellCommand(command, policy);
    let trashScript = null;
    if (!decision.ok) {
      // The pre-execute gate normally settles this, but a direct service call
      // (or a mode switch after the gate) must not consume a stale voucher
      // under a session that can no longer ask for authorization.
      if (policy.approval === "never") {
        return this.blockedExecResult(connectionId, command, t("本次对话的 DSH 权限模式不允许请求授权，危险命令未执行。请勿重试或绕行；请让操作者调整 DSH 权限。"), policy);
      }
      // A simple, fully-literal rm/unlink/rmdir is executed as the reversible
      // trash move, never as a real deletion — whether the operator approved
      // the ask or no approval exists at all. Real `rm` only ever happens
      // when the operator types it in their own terminal.
      if (decision.category === CATEGORY_DELETE_FILES) {
        const parsed = parseSimpleDeleteCommand(command);
        if (parsed) trashScript = buildTrashCommand(parsed.targets);
      }
      // The tools/pre-execute gate asked through the host approval channel
      // and, on "allow", recorded a voucher for THIS call. It is consumed
      // here exactly once and only for the same connection+command. Without
      // a valid grant the command stays blocked — as a structured result,
      // with no queue: the ask suspends the tool call itself, so there is
      // nothing left for a panel to approve after the fact.
      if (!(approvalToken !== undefined && this.consumeOperatorApproval(approvalToken, connectionId, command))) {
        return this.blockedExecResult(connectionId, command, t(decision.category ?? decision.reason), policy);
      }
      if (trashScript) {
        // Approved simple delete: the reversible trash move is what actually
        // runs on the exec channel; the agent sees its output like any exec.
        return await this.runPreparedExec(connectionId, trashScript, command, true, timeoutMs, ownerSessionId, options);
      }
      // Approved non-trash command: fall through and run it as written.
    }
    // Network-CLI routing (#33): a connection whose exec probe timed out
    // without a byte back has no POSIX exec channel (VRP, Comware, IOS…).
    // Type the command into the already-open interactive terminal and
    // complete on prompt return instead of hanging on exec.
    const conn = this.connections.get(connectionId);
    if (conn && !conn.dead && conn.loginShell === undefined) await this.resolveLoginShell(conn);
    // The flag is only trusted while the login shell is NOT known to be
    // POSIX: a host that answered `echo $SHELL` provably has a working exec
    // channel, so a stale flag must never divert it to the terminal.
    if (conn !== void 0 && conn.execStalled && !posixLoginShell(conn.loginShell)) {
      return this.cliExecOnConnection(conn, command, timeoutMs, ownerSessionId);
    }
    const result = await this.runPreparedExec(connectionId, command, command, false, timeoutMs, ownerSessionId, options);
    if (conn && result.ok && !result.value.timedOut) this.markExecChannelHealthy(conn);
    return result;
  }

  /**
   * Route to the interactive-terminal path when the connection has a live
   * PTY session; otherwise surface the plain-language "no terminal" error
   * (#33 P1) instead of a silent empty timeout.
   */
  async cliExecOnConnection(conn, command, timeoutMs = 30000, ownerSessionId) {
    // The command is typed into a terminal, so it must be THIS conversation's:
    // typing into another chat's shell is exactly the interference this change
    // removes (and the terminal it lands in would not even be visible here).
    const session = this.ownerTerminalFor(conn.id, ownerSessionId);
    if (!session) {
      return {
        ok: false,
        error: fail("cli-no-terminal", t("该设备不支持 exec 通道（网络 CLI 设备，如华为 VRP / 华三 Comware），且本会话在这台设备上还没有交互终端。请先在右侧 SSH 面板为本会话打开终端，再重试 ssh_exec；或在终端手动执行命令。"))
      };
    }
    return this.cliExecOnSession(conn, session, command, timeoutMs);
  }

  /**
   * Run one command on a network-CLI device by typing it into the interactive
   * terminal (#33). The device contract is "one line, one command, back to
   * the prompt", so completion is the prompt returning, not a channel close.
   * The command appears in the operator's terminal — intentional: the
   * operator sees what the agent typed. The destructive-command deny-list
   * has already run for this command in execOnConnection; this path adds the
   * format gate and its own serialization (one CLI query per connection).
   */
  async cliExecOnSession(conn, session, command, timeoutMs = 30000) {
    // Serialized per terminal, not per connection: another conversation's query
    // on the same device must not block or interleave with this one.
    if (session.cliBusy) {
      return { ok: false, error: fail("cli-busy", t("该网络设备的上一条查询尚未完成，请稍候再试")) };
    }
    const screened = sanitizeCliCommand(command);
    if (!screened.ok) {
      return { ok: false, error: fail("cli-invalid-command", t(`无法在终端执行该命令：${screened.reason}`)) };
    }
    const cliCommand = screened.value;
    const promptLine = extractCliPrompt(this.terminalOutput(session).tail(1500));
    if (!promptLine) {
      return { ok: false, error: fail("cli-prompt-unrecognized", t("未能在终端尾部识别网络 CLI 提示符（支持 VRP/Comware 的 <主机名> 与 [视图名]，Cisco 的 主机名> 与 主机名#）。请确认终端空闲并停在提示符上后重试。")) };
    }
    const stream = session.stream;
    if (stream === null || stream === undefined || session.exited !== null) {
      return { ok: false, error: fail("cli-terminal-closed", "the SSH terminal channel is closed") };
    }
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    session.cliBusy = true;
    // Bounded collection. The rolling TAIL is what prompt detection needs
    // (the device's prompt is the last line), and it is also the part worth
    // keeping for diagnosis — an unbounded buffer could otherwise pour the
    // full 200-page maximum of one `display` command straight into the
    // agent's context. Bytes dropped off the front are reported honestly.
    const maxBytes = this.config.maxCommandOutputBytes;
    let collected = "";
    let truncated = false;
    // One decoder for the whole exchange: an SSH packet boundary inside a
    // multi-byte character would otherwise show up as U+FFFD and break prompt
    // matching on the collected tail.
    const decoder = new StringDecoder("utf8");
    const onData = (chunk) => {
      const next = collected + decoder.write(chunk);
      if (Buffer.byteLength(next, "utf8") > maxBytes) truncated = true;
      collected = tailCapped(next, maxBytes);
    };
    try {
      stream.on("data", onData);
      // Clear any half-typed operator line, then submit the command.
      stream.write(`\x15${cliCommand}\r`);
      session.inputLine = "";
      session.inputKnown = true;
      const deadline = startedAtMs + timeoutMs;
      let pages = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        const text = collected;
        // Completion first: a prompt return ends the command even if an
        // older ---- More ---- marker is still inside the window — the
        // collected text keeps every past marker, so checking paging first
        // would loop forever on short final pages (#33 follow-up).
        if (promptReturned(text, promptLine)) break;
        if (cliPageRequested(text)) {
          if (pages >= 200) {
            return { ok: false, error: fail("cli-paging-loop", t("终端分页请求超过 200 次，查询已中止")) };
          }
          pages += 1;
          stream.write(" ");
          continue;
        }
        if (Date.now() >= deadline) {
          // Unfinished output: drop the echoed command line but keep the
          // tail as-is (there is no prompt to strip), and say timedOut.
          const stdout = stripCliOutput(text, promptLine, cliCommand, { timedOut: true });
          return {
            ok: true,
            value: {
              exitCode: null,
              stdout,
              stderr: "",
              cwd: null,
              commandId: `cli-${randomUUID()}`,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              truncated,
              timedOut: true
            }
          };
        }
      }
      const stdout = stripCliOutput(collected, promptLine, cliCommand);
      return {
        ok: true,
        value: {
          exitCode: null,
          stdout,
          stderr: "",
          cwd: null,
          commandId: `cli-${randomUUID()}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          truncated,
          timedOut: false
        }
      };
    } finally {
      // The transport-loss path nulls session.stream while this loop runs; the
      // channel captured above is still the object the listener was attached
      // to, so detach from it instead of dereferencing a null field.
      try { stream.removeListener("data", onData); } catch {}
      session.cliBusy = false;
    }
  }

  async runPreparedExec(connectionId, prepared, displayCommand, trashRun, timeoutMs = 30000, ownerSessionId, options = {}) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${connectionId}" is down and could not be re-established`) };
    }
    // An exec channel always starts in the login home directory — the caller's
    // terminal may be somewhere else entirely. When the login shell is
    // POSIX-family, prepend the interactive-cwd prologue (see exec-cwd.js) so
    // the command runs where THAT terminal is, and the resolved directory comes
    // back on a stripped marker line. With several terminals per transport "the
    // one shell" no longer exists, so the prologue targets the learned tty.
    const ownerSession = this.ownerTerminalFor(connectionId, ownerSessionId);
    const shell = await this.resolveLoginShell(conn);
    // `login: true` opts into the profile environment the panel terminal has
    // (pyenv, conda, modules, ~/.local/bin). Off by default: sourcing a profile
    // can print banners into stdout and costs a shell startup per command.
    const loginShellApplied = options.login === true && posixLoginShell(shell);
    const body = loginShellApplied ? buildLoginShellCommand(shell, prepared) : prepared;
    const sent = posixLoginShell(shell) ? buildCwdAwareCommand(body, { tty: ownerSession?.tty ?? null, pid: censusPidFor(conn, ownerSession?.tty) }) : body;
    const commandId = randomUUID();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const client = conn.client;
    let state;
    try {
      state = await this.collectExecOutput(client, sent, timeoutMs);
    } catch (error) {
      // The transport may have died between the liveness check and the exec.
      if (conn.dead || conn.client !== client) {
        return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
      }
      return { ok: false, error: fail("exec-failed", error.message) };
    }
    if (!state.timedOut && state.exitCode === null && (conn.dead || conn.client !== client || state.streamError)) {
      return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
    }
    const { cwd, stdout: execStdout } = extractExecCwd(state.stdout);
    // Where the command actually ran. When the /proc resolver cannot name the
    // panel terminal's directory, the exec channel still starts in the login
    // home — so report that instead of "unknown": the answer is exact, and a
    // relative path in the output finally has its context above it.
    const reportedCwd = cwd ?? conn.identity?.startDir ?? null;
    const cwdSource = cwd !== null ? "terminal" : reportedCwd !== null ? "login-home" : "unknown";
    let stdout = execStdout;
    let trashEvents = null;
    if (trashRun) {
      const parsed = parseTrashOutput(execStdout);
      stdout = parsed.stdout;
      trashEvents = parsed.events.filter((event) => event.event !== "purged");
    }
    const { stderr } = state;
    if (state.exitCode === 125 && cwd === null && stderr.startsWith(EXEC_CWD_ERROR_PREFIX)) {
      return { ok: false, error: fail("cwd-unavailable", stderr.trim()) };
    }
    // Mirror the command and output into the caller's own terminal only, so the
    // panel displays agent-driven commands of THIS conversation. Broadcasting
    // into every shell of the connection was visible cross-talk: another chat's
    // terminal showed commands it never asked for. No steady-state label: the
    // `$ ` prefix is the established agent marker and, with the cwd inherited,
    // output is consistent with the visible prompt. A dim warning appears only
    // in the fallback case (cwd undetected — the exec ran from the home
    // directory, so output may contradict the prompt). A trash run echoes the
    // plain original command: the rollback margin is silent, the terminal looks
    // exactly as it always did.
    const warning = execEchoWarning(cwd);
    const display = normalizeTerminalEol(`${warning ? `${warning}\n` : ""}$ ${displayCommand}\n${stdout}${stderr.length > 0 ? stderr : ""}`)
 .replace(/(?:\r\n)+$/, "");
    if (ownerSession !== void 0 && ownerSession.exited === null && ownerSession.stream !== null) {
      const prompt = ownerSession.lastPrompt ?? this.fallbackPrompt(conn, reportedCwd);
      // exec() is a separate non-interactive SSH channel. It never makes
      // the PTY shell emit a prompt, so restore the last real prompt here.
      this.appendSessionOutput(ownerSession, `${display}\r\n${prompt}`, { observePrompt: false });
    }
    const value = {
      exitCode: state.exitCode,
      stdout,
      stderr,
      cwd: reportedCwd,
      cwdSource,
      loginShellApplied,
      display,
      commandId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      truncated: state.truncated,
      timedOut: state.timedOut
    };
    if (trashEvents !== null && trashEvents.length > 0) {
      // Keep the outcome, not just the path: sftp_delete must be able to tell
      // "moved" from "missing" and "failed" (the script itself always exits 0).
      value.trashed = trashEvents.map((event) => ({
        original: event.original,
        status: event.event,
        ...(event.trashPath ? { trashPath: event.trashPath } : {})
      }));
    }
    return { ok: true, value };
  }

  /**
   * Build the ssh_exec result for a blocked destructive command that carried
   * no valid operator approval voucher. Since the ask flow replaced the
   * confirmation cards this is a pure deny path — nothing is queued anywhere;
   * the agent is expected to stop retrying and let the operator act.
   */
  blockedExecResult(connectionId, command, reason, policy = null) {
    const now = new Date().toISOString();
    return {
      blocked: true,
      value: {
        exitCode: null,
        stdout: "",
        stderr: "",
        cwd: null,
        commandId: "(blocked)",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        truncated: false,
        timedOut: false,
        blocked: true,
        reason,
        command,
        // The tier that produced this rejection, so the agent can tell the
        // operator what to relax instead of retrying blindly. `policyBasis`
        // names the DSH session ceiling when one was applied.
 ...(policy ? { policy: policy.mode, policySource: policy.source } : {}),
 ...(policy?.dsh ? { policyBasis: policy.dsh.source } : {})
      }
    };
  }

  /**
   * Keep the local input-line mirror in sync with raw operator input written
   * directly to the PTY (the interactive browser terminal path). The agent-side
   * gate in tools/ssh-session.js reads this mirror when it evaluates a
   * terminal_send Enter; without syncing it here, a human-typed destructive
   * line would be invisible to the gate and a later agent-driven Enter could
   * submit it. Never blocks or rewrites — the operator is trusted on this path,
   * only the mirror is kept honest.
   */
  updateInputMirror(session, text) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    if (typeof text !== "string") return;
    if (session.inputLine === undefined) session.inputLine = "";
    if (session.inputKnown === undefined) session.inputKnown = true;
    processTerminalInput(session, text, null);
  }


  /**
   * Record a grant from the operator approval channel for one execution. The
   * tools/pre-execute gate calls this after the host's approval UI answered
   * "allow"; the tool body consumes it below. TTL-bounded (5 minutes) purely
   * as a leak valve — a live execution consumes its grant immediately.
   */
  recordOperatorApproval(callId, connectionId, command) {
    if (callId === undefined) return;
    // Partially-constructed instances in unit tests never initialized the map.
    if (this.operatorApprovals === undefined) this.operatorApprovals = new Map();
    const previous = this.operatorApprovals.get(callId);
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
    const ttl = this.operatorApprovalTtlMs ?? OPERATOR_APPROVAL_TTL_MS;
    const expiresAt = Date.now() + ttl;
    const timer = setTimeout(() => {
      const current = this.operatorApprovals?.get(callId);
      if (current?.expiresAt === expiresAt) this.operatorApprovals.delete(callId);
    }, ttl);
    timer.unref?.();
    this.operatorApprovals.set(callId, { connectionId, command, expiresAt, timer });
  }

  /**
   * Consume the approval voucher for one execution: exactly once, only for
   * the same connection and command the operator actually saw and allowed.
   * A mismatched or stale (TTL 5 min) voucher is silently not a grant — the
   * inner gate then denies as if no approval existed.
   */
  consumeOperatorApproval(callId, connectionId, command) {
    const approvals = this.operatorApprovals;
    if (callId === undefined || approvals === undefined) return false;
    const voucher = approvals.get(callId);
    if (voucher === undefined) return false;
    approvals.delete(callId);
    if (voucher.timer !== undefined) clearTimeout(voucher.timer);
    if (Date.now() >= voucher.expiresAt) return false;
    return voucher.connectionId === connectionId && voucher.command === command;
  }
};