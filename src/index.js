/**
 * dsh-ssh-panel host half: a Typert Remote service named ssh-panel that manages
 * ssh2 connections and PTY shell sessions, streaming output to the browser
 * through long-poll reads. Also registers agent tools (ssh_connect, ssh_exec,
 * ...) so the main conversation can drive the same sessions the panel shows.
 *
 * The service body is composed from src/host/service/*; this entry keeps the
 * constructor and the session wiring the service crosses with terminal I/O,
 * recording and the panel bridge, and delegates the ssh2 CommonJS interop to
 * host/ssh2-client.js.
 */
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { fail } from "./rpc/envelope.js";
import { noConnectionGuidance } from "./host/resources/agent-connect.js";
import { posixLoginShell } from "./host/exec/cwd.js";
import { t } from "./i18n/core.js";
import { SshPanelServiceCore } from "./host/service/index.js";
import { MAX_BUFFER_BYTES, MAX_COMMAND_OUTPUT_BYTES, MAX_SESSIONS, MAX_SESSIONS_PER_CONNECTION, OPERATOR_APPROVAL_TIMEOUT_MS, READ_TIMEOUT_MS, STREAM_HEARTBEAT_MS, TTY_PROBE_MS, TTY_PROBE_RETRY_DELAYS_MS } from "./host/service/constants.js";
import { streamRouteDescriptor } from "./host/service/stream-routes.js";
import { anonymousSessions, indexOwner, normalizeOwner, ownerKey, ownerSessionIds, pickOwnerSession, unindexOwner } from "./host/terminal/owner.js";
import { buildCensusScript, isPtyPath, parseCensus, pickNewTty } from "./host/terminal/census.js";
import { promptFromTerminalData } from "./host/service/text.js";
import { extractOscCwd } from "./shared/terminal-text.js";
import { markSourceRemote } from "./host/service/source-remote.js";
import { createSsh2Client } from "./host/ssh/client.js";
import { publishSshPanelService, retractSshPanelService } from "./host/runtime/service-hub.js";

export { LEGACY_VRP_ALGORITHMS, isKexMismatchError } from "./host/service/constants.js";
export { profileDomainSpec, credentialDomainSpec, knownHostDomainSpec, settingsDomainSpec, normalizeDefaultUsername, loadSettingsRecord } from "./host/service/models.js";
export { normalizeTerminalEol } from "./host/service/text.js";

/**
 * SshPanelService: one cordis service (and Typert Remote) that owns all SSH
 * connections and their PTY shell sessions for the web profile.
 */
export default class SshPanelService extends SshPanelServiceCore {
  constructor(ctx, config = {}) {
    super(ctx, "ssh-panel");
    this.config = {
      defaultReadTimeoutMs: READ_TIMEOUT_MS,
      maxBufferBytes: MAX_BUFFER_BYTES,
      maxCommandOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
      streamHeartbeatMs: STREAM_HEARTBEAT_MS,
      // Learning each terminal's remote tty costs one exec round trip, run off
      // the open path; a host without /proc simply never learns it.
      resolveTerminalTty: true,
      // Session recording is on by default; the directory defaults to
      // ~/.dsh/ssh-panel-logs and is resolved lazily on first use.
      sessionLogEnabled: true,
      sessionLogDir: undefined,
      // A pending operator approval is withdrawn after this long; see
      // askOperatorApproval in tools/ssh-session.js.
      approvalPromptTimeoutMs: OPERATOR_APPROVAL_TIMEOUT_MS,
      // One status probe may spend most of its life on a slow or flapping
      // link; keep the bound configurable so a tailnet/latency outlier can be
      // sampled without changing the default cadence for everyone else.
      monitorProbeTimeoutMs: 4000,
      monitorOptionalTimeoutMs: 4000,
      monitorDiagnostics: false,
      ...config
    };
    // The SSH terminal backend is mounted inside the isolated Persistent
    // terminals group and reaches this instance through the shared hub.
    publishSshPanelService(this);
    ctx.effect(() => () => retractSshPanelService(this), "ssh-panel: service hand-off");
    // Tear down all connections when the plugin fiber unloads.
    ctx.effect(() => () => {
      for (const task of this.transferTasks.entries.values()) task.controller.abort(new Error("Plugin unloaded"));
      this.transferTasks.close();
      for (const conn of this.connections.values()) {
        conn.closing = true;
        if (conn.reconnectTimer !== null) clearTimeout(conn.reconnectTimer);
        // Unload closes tunnel listeners too: a surviving listener's late
        // accept would call forwardOut on an ended client (#32).
        this.closeConnectionTunnels(conn);
        try { conn.client?.end(); } catch {}
        for (const hop of conn.hops ?? []) { try { hop.end(); } catch {} }
      }
      this.connections.clear();
      this.monitorStates.clear();
      this.sessions.clear();
      this.exitedSessions.clear();
      this._terminalBindings?.clear();
      for (const voucher of this.operatorApprovals.values()) {
        if (voucher.timer !== undefined) clearTimeout(voucher.timer);
      }
      this.operatorApprovals.clear();
      this.activeConnectionId = null;
      this.activeConnectionByOwner?.clear();
      // Release recorded-session write streams so the fiber can unload and a
      // re-apply does not inherit half-closed file handles.
      void this.sessionLogs?.close?.().catch(() => {});
    }, "ssh-panel: cleanup");
    // A conversation that ends must not leave a PTY behind on every server it
    // touched: the terminal belonged to that conversation, not to the server.
    ctx.effect(() => {
      const onDisposed = (session) => {
        void this.closeTerminalsForOwner?.(session?.header?.id ?? session?.id).catch(() => {});
      };
      const off = typeof ctx.on === "function" ? ctx.on("session/disposed", onDisposed) : undefined;
      return () => {
        try {
          off?.();
        } catch {}
      };
    }, "ssh-panel: terminal ownership");
    // Streaming file routes (workbench S6 patch): reactive inject — no hard
    // activation dependency, so compositions without a webserver simply never
    // serve the byte plane. The route declares `auth: "required"`, so the DSH
    // WebServer admits every request (Host/Origin + browser cookie, owned by the
    // connection service) before the handler runs; the handler must not repeat
    // that fence itself.
    ctx.inject(["webServer"], (hostCtx) => {
      hostCtx.effect(
        () => hostCtx.webServer.register(streamRouteDescriptor(this)),
        "ssh-panel: streaming file routes"
      );
    });
  }

  /**
   * Connections construct through this hook so the ssh2 CommonJS interop lives
   * in one place. It resolves Client through require() at call time — a stale
   * or partial capture from a plugin reload must not break this host until the
   * next restart (see host/ssh2-client.js), and tests override this hook to
   * exercise the connect paths without a transport.
   */
  newClient() {
    return createSsh2Client();
  }

  /**
   * Open one interactive terminal for a conversation.
   *
   * Ownership is resolved here, once. Each DSH conversation gets its own PTY
   * per connection: sharing one shell meant two chats' agents typed into each
   * other's terminal, read each other's output and mirrored exec results into
   * it. Re-requesting an owner's terminal returns the live one (the panel
   * re-requests on every layout change), and an owner with none may adopt the
   * connection's single anonymous terminal — that is what keeps "open a
   * terminal in the panel, then let the agent type into it" working for older
   * panel builds and for terminals opened before this change.
   */
  async openSession(request) {
    const conn = this.connections.get(request.connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", noConnectionGuidance(request.connectionId, this.savedResourceNameList(), this.agentAutoConnect)) };
    const ownerSessionId = normalizeOwner(request.sessionId);
    // Serialize the ownership decision with channel creation: two simultaneous
    // opens for one owner must not both conclude "no terminal yet" and create a
    // PTY each. It also keeps tty learning unambiguous — one new shell appears
    // on the transport at a time.
    return this.queueTerminalChange(conn, () => this.openOwnedSession(conn, request, ownerSessionId));
  }

  queueTerminalChange(conn, change) {
    const queued = Promise.resolve(conn.openQueue).then(change);
    conn.openQueue = queued.then(() => undefined, () => undefined);
    return queued;
  }

  /** Closing a server tab releases this conversation’s terminals on this transport. */
  async closeOwnerTab({ connectionId, sessionId }) {
    const conn = this.connections.get(connectionId);
    const unchanged = { ok: true, value: { closed: 0, disconnected: false } };
    if (conn === undefined) return unchanged;
    return this.queueTerminalChange(conn, async () => {
      if (this.connections.get(connectionId) !== conn) return unchanged;
      const owner = normalizeOwner(sessionId);
      let closed = 0;
      for (const id of [...conn.sessions]) {
        const terminal = this.sessions.get(id);
        if (terminal !== undefined && normalizeOwner(terminal.ownerSessionId) === owner) {
          const result = await this.closeSession({ sessionId: id });
          if (result.ok) closed++;
        }
      }
      const hasLiveTerminal = [...conn.sessions].some((id) => this.sessions.get(id)?.exited === null);
      if (hasLiveTerminal || this.connections.get(connectionId) !== conn) {
        return { ok: true, value: { closed, disconnected: false } };
      }
      const result = await this.disconnect({ connectionId });
      if (!result.ok) return result;
      return { ok: true, value: { closed, disconnected: true } };
    });
  }

  /**
   * The ownership decision plus channel creation, run inside the connection's
   * open queue. Returns the existing terminal whenever one already belongs to
   * this owner, so the caller never has to know whether it was created now.
   */
  async openOwnedSession(conn, request, ownerSessionId) {
    // An agent terminal after a person took the previous one over must not
    // silently reclaim the PTY the person is now driving.
    const existing = request.forceNew === true ? undefined : pickOwnerSession(this.sessions, conn, ownerSessionId);
    if (existing !== undefined) {
      this.bindActiveConnection(request.connectionId, ownerSessionId);
      return { ok: true, value: this.sessionValue(existing, { reused: true }) };
    }
    // Adoption: a terminal that no session claims (settings page, old panel
    // build, pre-upgrade terminal) becomes this conversation's, once.
    if (request.forceNew !== true && ownerSessionId !== null && request.adopt !== false) {
      const anonymous = anonymousSessions(this.sessions, conn);
      if (anonymous.length === 1) {
        const claimed = anonymous[0];
        this.claimTerminal(conn, claimed, ownerSessionId);
        this.bindActiveConnection(request.connectionId, ownerSessionId);
        return { ok: true, value: this.sessionValue(claimed, { reused: true, adopted: true }) };
      }
    }
    if ((this.sessions?.size ?? 0) >= MAX_SESSIONS) return { ok: false, error: fail("session-limit", `too many live sessions (${MAX_SESSIONS})`) };
    if ((conn.sessions?.size ?? 0) >= MAX_SESSIONS_PER_CONNECTION) {
      return { ok: false, error: fail("terminal-limit", t("这条连接上的终端数量已达上限。服务器的单连接并发通道数有限制（sshd MaxSessions），可以在服务器端调高它，或另开一条连接到同一台机器。")) };
    }
    if (!(await this.ensureAlive(conn)) || this.connections.get(request.connectionId) !== conn) {
      return { ok: false, error: fail("connection-lost", `connection "${request.connectionId}" is down and could not be re-established`) };
    }
    const sessionId = randomUUID();
    const cols = request.cols ?? 80;
    const rows = request.rows ?? 24;
    // A saved login command replaces the resource's login shell for this
    // terminal (exec + pty, `ssh -t host bash -l` semantics): the command IS
    // the session. Resolved live from the profile table so an edit applies to
    // the next terminal without a reconnect; a lookup hiccup must not block
    // opening a plain shell, so it degrades to null. Connections without a
    // saved resource (temporary panel connects, agent connects) keep the
    // server's own login shell.
    let loginCommand = null;
    if (conn.profileId) {
      try {
        loginCommand = this.requireProfileTable().get(conn.profileId)?.loginCommand ?? null;
      } catch {}
    }
    const session = {
      id: sessionId,
      connectionId: request.connectionId,
      openedAt: new Date().toISOString(),
      openedBy: request.openedBy ?? "panel",
      cols,
      rows,
      lastPrompt: null,
      waiters: [],
      streamListeners: new Set(),
      exited: null,
      stream: null,
      // The PTY receives keystrokes one at a time. Track the current command
      // locally, then allow or cancel it only when Enter is pressed.
      inputLine: "",
      inputKnown: true,
      // Which conversation owns this terminal (null = anonymous), the remote
      // tty it runs on (learned after the channel opens) and its own network
      // CLI serialization slot. All three used to live on the connection,
      // which is exactly what made two conversations interfere.
      ownerSessionId,
      tty: null,
      cliBusy: false
    };
    // Prototype-stub service instances (tests) never ran the class field
    // initializers; the maps are created on first use rather than assumed.
    this.sessions ??= new Map();
    this.exitedSessions ??= new Map();
    this.sessions.set(sessionId, session);
    this.exitedSessions.delete(sessionId);
    conn.sessions.add(sessionId);
    indexOwner(conn, sessionId, ownerSessionId);
    try {
      const stream = await new Promise((resolve, reject) => {
        const opened = (error, s) => {
          if (error) reject(error);
          else resolve(s);
        };
        // ssh2 carries agent forwarding and window resize on the exec+pty
        // channel exactly as on a shell channel (global connectConfig flag;
        // session.stream.setWindow), so the two paths converge below.
        if (loginCommand) conn.client.exec(loginCommand, { pty: { term: "xterm-256color", cols, rows } }, opened);
        else conn.client.shell({ term: "xterm-256color", cols, rows }, opened);
      });
      // The panel (or a transport loss) can close this terminal while its
      // channel is still opening: the record is published in `sessions` BEFORE
      // the await above, so closeSession() finds it, deletes it, and sees
      // `stream === null` — nothing to end. The channel that arrives afterwards
      // used to be adopted by a record nobody tracks any more: no close path
      // reached it and it held one of sshd's MaxSessions slots until the
      // transport died. Give it back instead of adopting it.
      if (this.sessions.get(sessionId) !== session || session.exited !== null) {
        try { stream.end(); } catch {}
        try { stream.close?.(); } catch {}
        return { ok: false, error: fail("session-closed", `terminal "${sessionId}" was closed while its shell was opening`) };
      }
      session.stream = stream;
      // ssh2 splits the byte stream wherever a packet ends, so a multi-byte
      // character can straddle two chunks. Decoding each chunk on its own
      // turned both halves into U+FFFD: every Chinese or emoji run that landed
      // on a boundary showed up as garbage in the panel, in terminal_read and
      // in the session log. One streaming decoder per channel carries the
      // partial sequence to the next chunk, and `end()` flushes the tail.
      const decoder = new StringDecoder("utf8");
      const flushDecoder = () => {
        const tail = decoder.end();
        if (tail !== "") this.appendSessionOutput(session, tail);
      };
      stream.on("data", (chunk) => {
        this.appendSessionOutput(session, decoder.write(chunk));
      });
      let remoteExit;
      stream.on("exit", (code, signal) => {
        if (Number.isInteger(code)) remoteExit = { code, reason: "remote-exit" };
        else if (signal) remoteExit = { code: 1, reason: "remote-signal" };
      });
      stream.on("close", () => {
        flushDecoder();
        this.recordExit(session, remoteExit ?? { code: 1, reason: "channel-closed" });
      });
      stream.on("error", () => {
        flushDecoder();
        this.recordExit(session, { code: 1, reason: "channel-error" });
      });
      // The panel opens this session immediately after a successful manual
      // connection. Remember it for THIS conversation, so agent tools can act
      // on the same server without making the model discover an opaque
      // connection id first — and without retargeting another chat's agent.
      this.bindActiveConnection(request.connectionId, ownerSessionId);
      // A terminal an agent opened (terminal_open, or the lazy open behind
      // ssh_exec) must surface in the right-side panel too, for the
      // conversation it belongs to: the reveal request carries the owner so
      // another chat's pane never pops a tab it cannot show.
      if (session.openedBy === "agent") {
        conn.agentRevealId = randomUUID();
        if (ownerSessionId !== null) conn.agentRevealOwnerSessionId = ownerSessionId;
        else delete conn.agentRevealOwnerSessionId;
        this.noteAgentActivity?.(conn, ownerSessionId, "terminal");
      }
      // Learn the terminal's remote tty off the open path: ssh_exec inherits
      // this terminal's directory through it (see exec-cwd.js).
      // Fire-and-forget, but never an unhandled rejection: a probe failure must
      // not surface as a process-level error on a host without /proc.
      void this.learnSessionTty(conn, session).catch(() => {});
      // Recording starts with the session's FIRST output, not with the
      // session: a shell that produces nothing (an accidental tab, a probe)
      // must not leave an empty log behind.
      session.logMeta = {
        sessionId, connectionId: request.connectionId,
        name: conn?.name ?? null, host: conn?.connectConfig?.host ?? conn?.username ?? null,
        port: conn?.connectConfig?.port ?? null, openedBy: session.openedBy,
        startedAt: session.openedAt
      };
    } catch (error) {
      this.sessions.delete(sessionId);
      conn.sessions.delete(sessionId);
      unindexOwner(conn, sessionId, ownerSessionId);
      return { ok: false, error: fail("shell-failed", `could not open shell on connection "${request.connectionId}"${loginCommand ? ` (login command: ${loginCommand})` : ""}: ${error.message}`) };
    }
    return { ok: true, value: this.sessionValue(session, { reused: false }) };
  }

  /**
   * Wire value for one terminal. `ownerSessionId: null` is the anonymous state
   * (a terminal no conversation claims). The RPC gateway rejects `undefined`
   * as a JSON value, so every optional field here is always present.
   */
  sessionValue(session, extra = {}) {
    return {
      sessionId: session.id,
      connectionId: session.connectionId,
      cols: session.cols,
      rows: session.rows,
      alive: session.exited === null && session.stream !== null,
      ownerSessionId: session.ownerSessionId ?? null,
      ...extra
    };
  }

  /**
   * Give an anonymous terminal to the first conversation that asks for it.
   * One-way and atomic (it runs inside the connection's open queue): a claimed
   * terminal must never be stealable later, or two chats would share it again.
   * `openedBy` is deliberately not rewritten — the log keeps saying who
   * actually opened the PTY.
   */
  claimTerminal(conn, session, ownerSessionId) {
    const previousOwner = session.ownerSessionId ?? null;
    if (ownerKey(previousOwner) === ownerKey(ownerSessionId)) return session;
    unindexOwner(conn, session.id, previousOwner);
    session.ownerSessionId = ownerSessionId;
    indexOwner(conn, session.id, ownerSessionId);
    this.log(`SSH terminal adopted: connection=${conn.id}, session=${session.id}, owner=${ownerSessionId}`);
    return session;
  }

  /**
   * Learn which remote tty this PTY runs on, off the open path.
   *
   * `ssh_exec` inherits the calling terminal's directory through the /proc
   * resolver, and that resolver used to insist on "the one foreground shell on
   * this transport" — a rule that breaks as soon as a connection carries more
   * than one terminal, which is now the normal case. Naming the tty makes the
   * target exact instead of ambiguous.
   *
   * The census is retried because a just-opened shell may not have exec'd yet,
   * and abandoned for good after two timeouts: a network-CLI device answers no
   * exec channel at all, and probing it forever would be pointless.
   */
  learnSessionTty(conn, session) {
    // Serialized per connection. Two terminals opened back to back each take a
    // census snapshot; running them concurrently meant both snapshots predated
    // both shells, so each saw "two new ttys" and the allocation fell back to
    // "newest wins" — the FIRST terminal could be handed the SECOND one's
    // shell, and ssh_exec then ran in the wrong conversation's directory.
    const run = () => this.learnSessionTtyNow(conn, session);
    const queued = Promise.resolve(conn.ttyQueue).then(run, run);
    conn.ttyQueue = queued.then(() => undefined, () => undefined);
    return queued;
  }

  async learnSessionTtyNow(conn, session) {
    // Opt-in through the service config: the constructor sets it, so a
    // prototype-stub instance (tests) never probes a fake transport.
    if (this.config?.resolveTerminalTty !== true) return;
    if (conn.ttyProbeUnsupported === true) return;
    if (conn.loginShell !== undefined && !posixLoginShell(conn.loginShell)) return;
    const before = conn.ttyCensus ?? [];
    for (const delay of TTY_PROBE_RETRY_DELAYS_MS) {
      if (delay > 0) await this.sleep(delay);
      if (session.exited !== null || session.stream === null) return;
      if (conn.closing || conn.dead || this.connections.get(conn.id) !== conn) return;
      if (conn.ttyProbeUnsupported === true) return;
      let state;
      try {
        state = await this.collectExecOutput(conn.client, buildCensusScript(), TTY_PROBE_MS);
      } catch {
        return;
      }
      if (state.timedOut && state.stdout === "") {
        conn.ttyProbeFailures = (conn.ttyProbeFailures ?? 0) + 1;
        if (conn.ttyProbeFailures >= 2) conn.ttyProbeUnsupported = true;
        return;
      }
      const rows = parseCensus(state.stdout);
      conn.ttyCensus = rows;
      if (rows.length === 0) continue;
      // Exact answer first: when this terminal is the one whose shell appeared,
      // there is nothing to guess.
      const exact = pickNewTty(before, rows);
      if (exact !== null && !this.takenTtys(conn, session).has(exact)) {
        session.tty = exact;
        this.assignTtys(conn, rows);
        return;
      }
      // Ambiguous (several shells appeared at once, or this is the first
      // census of the connection): allocate every pending terminal in open
      // order instead of handing the newest shell to whoever probes first.
      this.assignTtys(conn, rows);
      if (session.tty !== null && session.tty !== undefined) return;
    }
  }

  /** ttys already recorded for other live terminals of this connection. */
  takenTtys(conn, except) {
    const taken = new Set();
    for (const sessionId of conn.sessions ?? []) {
      const other = this.sessions.get(sessionId);
      if (other === undefined || other === except) continue;
      if (typeof other.tty === "string" && other.tty !== "") taken.add(other.tty);
    }
    return taken;
  }

  /**
   * Give every terminal of this connection that has no tty yet the oldest
   * unclaimed shell, in the order the terminals were opened.
   *
   * Opening order and shell start order are the only two facts available, and
   * both are monotone under the connection's open queue (each channel is opened
   * before the next), so pairing them is the match that cannot invent a
   * relationship: an older terminal never receives a shell a later terminal
   * opened. Ties on the jiffy-resolution start time fall back to the pid, which
   * preserves creation order in practice.
   *
   * @param {object} conn - live connection record.
   * @param {{tty: string, pid: number, startTime: number}[]} rows - census rows.
   */
  assignTtys(conn, rows) {
    const taken = this.takenTtys(conn, undefined);
    const pending = [];
    for (const sessionId of conn.sessions ?? []) {
      const other = this.sessions.get(sessionId);
      if (other === undefined || other.exited !== null) continue;
      if (other.tty === null || other.tty === undefined) pending.push(other);
    }
    if (pending.length === 0) return;
    pending.sort((left, right) => String(left.openedAt).localeCompare(String(right.openedAt)));
    const unclaimed = (rows ?? [])
      .filter((row) => isPtyPath(row.tty) && !taken.has(row.tty))
      .sort((left, right) => left.startTime - right.startTime || left.pid - right.pid);
    for (const session of pending) {
      const row = unclaimed.shift();
      if (row === undefined) break;
      taken.add(row.tty);
      session.tty = row.tty;
    }
  }

  /**
   * Whether the cwd prologue can target this terminal exactly. A learned tty
   * makes the match exact no matter how many terminals the connection carries;
   * without one, the pre-0.3.0 rule (a single interactive shell) still holds.
   */
  cwdProbeReady(conn, session) {
    if (typeof session?.tty === "string" && session.tty !== "") return true;
    let live = 0;
    for (const sessionId of conn?.sessions ?? []) {
      const other = this.sessions.get(sessionId);
      if (other !== undefined && other.exited === null && other.stream !== null) live += 1;
    }
    return live === 1;
  }

  /**
   * Close every terminal one conversation owns, on every connection. Called
   * when DSH disposes that session: the PTY belonged to the conversation, so
   * it must not outlive it.
   */
  async closeTerminalsForOwner(ownerSessionId) {
    const owner = normalizeOwner(ownerSessionId);
    if (owner === null) return { ok: true, value: { closed: 0 } };
    this.activeConnectionByOwner?.delete(owner);
    let closed = 0;
    for (const conn of [...this.connections.values()]) {
      // The conversation is gone; its activity stamp must not keep the panel
      // pulsing (and must not grow this map for the connection's lifetime).
      conn.agentActivityByOwner?.delete?.(ownerKey(owner));
      for (const sessionId of ownerSessionIds(conn, owner)) {
        const session = this.sessions.get(sessionId);
        if (session === undefined) {
          unindexOwner(conn, sessionId, owner);
          conn.sessions?.delete(sessionId);
          continue;
        }
        if (session.exited === null && session.stream !== null) {
          this.recordExit(session, { code: 0, reason: "session-closed" });
          try { session.stream.end(); } catch {}
        }
        this.detachBindingForSession?.(session);
        this.sessions.delete(sessionId);
        unindexOwner(conn, sessionId, owner);
        conn.sessions?.delete(sessionId);
        this.rememberExit(sessionId, session.exited ?? { code: 0 });
        closed += 1;
      }
    }
    return { ok: true, value: { closed } };
  }

  /** Append transport data to the session's output journal. */
  appendSessionOutput(session, text, { observePrompt = true } = {}) {
    this.terminalOutput(session).append(text);
    // A shell that announces its directory (OSC 7 / 3008) is the only source
    // that works without /proc. Recorded, not trusted for exec placement.
    const announced = extractOscCwd(text);
    if (announced !== null) session.oscCwd = announced;
    // Recording must never influence the session: a broken log is swallowed.
    try {
      const store = this.sessionLogStore();
      if (store !== null && session.logMeta !== undefined) {
        if (!store.has(session.id)) void store.begin(session.logMeta).catch(() => {});
        store.append(session.id, text);
      }
    } catch { /* keep the session alive */ }
    if (observePrompt) {
      const prompt = promptFromTerminalData(text);
      if (prompt !== null) session.lastPrompt = prompt;
    }
    this.wakeWaiters(session, null);
    this.notifyStreamListeners(session, text);
  }

  recordExit(session, exit) {
    if (session.exited !== null) return;
    session.exited = exit;
    // The PTY is gone: release its registry wrapper (and the journal it pins)
    // even when the exit came from a transport loss rather than SshTerminalSession.close().
    this.detachBindingForSession?.(session);
    if (exit?.reason) this.log(`SSH terminal ended: connection=${session.connectionId}, session=${session.id}, reason=${exit.reason}, code=${exit.code}`);
    try {
      const store = this.sessionLogStore();
      if (store !== null) void store.end(session.id, { exitCode: exit?.code ?? null, reason: exit?.reason }).then(() => store.prune()).catch(() => {});
    } catch { /* best-effort */ }
    // A naturally-exited shell must no longer count as an open terminal:
    // drop it from the connection's live-session set so list() reports only
    // live PTYs and the panel can offer to open a fresh one on that tab.
    if (session.connectionId !== undefined) {
      const conn = this.connections.get(session.connectionId);
      if (conn !== undefined) conn.sessions.delete(session.id);
    }
    this.wakeWaiters(session, exit);
    this.notifyStreamListeners(session, "");
    this.pruneExitedSessions?.();
  }
}

// DSH's typert loader imports `./typert` once per process and caches it by
// package name. A live plugin update (HMR) can therefore replace this class
// while the Gateway still holds the previous manifest, which made the status
// endpoint added in 0.4.0 answer HTTP 404 until DSH restarted. The source-mode
// Remote marker keeps that endpoint claimable through the Gateway's documented
// fallback; a fresh boot still dispatches through the generated strict
// manifest, so this only widens compatibility.
markSourceRemote(SshPanelService.prototype, "systemStats");
