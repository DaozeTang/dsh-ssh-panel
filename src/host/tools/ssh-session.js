/**
 * Agent tools for the SSH transport lifecycle: list, connect, exec, disconnect.
 * They drive the same connections the right-side panel shows; interactive
 * terminals are the host's persistent-terminal tools (backend type
 * `ssh-panel`), so this file no longer defines read/write tools.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { assessShellCommand, CATEGORY_DELETE_FILES } from "../policy/safety.js";
import { parseSimpleDeleteCommand } from "../files/trash.js";
import { t } from "../../i18n/core.js";
import { OPERATOR_APPROVAL_TIMEOUT_MS } from "../service/constants.js";
import { processTerminalInput } from "../terminal/input.js";
import { execPolicyLabel } from "../../shared/exec-policy-label.js";
import { identityDetail, identityMismatchWarning } from "../exec/identity.js";

/**
 * One connection's remote session facts, as a tool result carries them.
 *
 * Every field is required because the probe always produces the same shape:
 * a value the server could not answer (uid, home, shell…) is null, never
 * absent. Only `probe: "unsupported"` identities stay out of results - there
 * is nothing to describe on a device with no POSIX exec channel.
 */
const identitySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    probe: { type: "string", required: true },
    user: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    uid: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
    gid: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
    groups: { type: "array", required: true, items: { type: "string" } },
    home: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    startDir: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    shell: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    loginShell: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    hostname: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    sysname: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    kernel: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    arch: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    os: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    container: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    execPath: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    privilege: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    loginMismatch: { type: "boolean", required: true }
  }
};

/** The compact projection a connection list carries: who, home, machine. */
const identityBriefSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    user: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    home: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
    os: { oneOf: [{ type: "string" }, { type: "null" }], required: true }
  }
};

/** Whether an identity has anything worth reporting. */
function reportableIdentity(identity) {
  return identity !== undefined && identity !== null && identity.probe !== "unsupported";
}

/** The compact form of one identity, for listings. */
function briefIdentity(identity) {
  return { user: identity.user, home: identity.home, os: identity.os };
}

/** Whole seconds a prompt waits before SSH panel withdraws it, for operator-facing copy. */
export function approvalTimeoutSeconds(timeoutMs) {
  const value = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : OPERATOR_APPROVAL_TIMEOUT_MS;
  return Math.max(1, Math.round(value / 1000));
}

/**
 * Assess one terminal_send against the command that will actually be
 * submitted, not only the fragment in this call.
 *
 * The official terminal tool writes text into the PTY; an agent can split a
 * command across calls (type "r", then "m -rf ...", then Enter). Screening only
 * the current text would let the completed line bypass the deny-list. The
 * session's input mirror already tracks the operator/agent line, so simulate
 * this text against a clone of that mirror and decide every Enter it contains.
 * A text without Enter is allowed to type (it cannot execute yet); the later
 * submit call re-checks the accumulated line.
 *
 * @param {object|undefined} binding - the SSH panel's terminal binding for the registry session.
 * @param {string} text - this terminal_send call's text.
 * @param {object} policy - the resolved SSH panel/DSH policy.
 * An unknown mirror is reported as `unverified`, never as a blank line: this
 * Enter would submit a line nobody can name, so the caller must deny instead of
 * asking the operator to approve " ".
 *
 * @returns {{ok: boolean, reason?: string, category?: string, line?: string|null, unverified?: boolean}}
 */
export function assessTerminalSend(binding, text, policy) {
  const session = binding?.session;
  if (session === undefined || typeof text !== "string") return assessShellCommand(text, policy);
  const simulated = {
    inputLine: typeof session.inputLine === "string" ? session.inputLine : "",
    inputKnown: session.inputKnown !== false
  };
  let blocked = null;
  const { blockedReason } = processTerminalInput(simulated, text, (line) => {
    const decision = assessShellCommand(line, policy);
    if (!decision.ok && blocked === null) blocked = { ...decision, line };
    return decision;
  });
  if (blocked !== null) return blocked;
  if (blockedReason !== null) return { ok: false, reason: blockedReason, line: null, unverified: true };
  return { ok: true };
}

/**
 * Ask the operator through the host's approval channel. Returns the raw
 * outcome ("allowed-once" | "rejected" | "cancelled" | "unavailable") plus
 * whether the SSH panel's own deadline ended the wait, and degrades to "unavailable"
 * whenever the host composes no approval service, exposes none to plugins, or
 * the call has no agent to route the prompt to — fail-closed in every
 * direction.
 *
 * DSH deliberately gives approvals no TTL: the request waits until an answerer
 * decides or the caller's signal aborts. A tool call must not inherit that
 * unbounded wait, so this seam owns a deadline. It aborts the request signal,
 * which makes the approval service settle "cancelled" and makes the DSH
 * Gateway withdraw the browser card; a late "allowed-once" that races the
 * deadline is still reported as a timeout and never grants the command.
 *
 * @param ctx - host context carrying the optional approval service.
 * @param execution - the tool execution being gated.
 * @param reason - operator-facing explanation of the command.
 * @param timeoutMs - deadline in milliseconds; defaults to the shared constant.
 * @returns the outcome and whether the deadline (not an answer) ended the ask.
 */
export async function askOperatorApproval(ctx, execution, reason, timeoutMs = OPERATOR_APPROVAL_TIMEOUT_MS) {
  let approval;
  try { approval = ctx.get("approval"); } catch { approval = undefined; }
  if (approval === undefined || execution?.agent === undefined || execution?.callId === undefined) {
    return { outcome: "unavailable", timedOut: false };
  }
  if (execution.signal?.aborted) return { outcome: "cancelled", timedOut: false };
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : OPERATOR_APPROVAL_TIMEOUT_MS;
  const deadline = new AbortController();
  const signal = execution.signal === undefined
    ? deadline.signal
    : AbortSignal.any([execution.signal, deadline.signal]);
  // The race is the guarantee, not just the signal: a deployment whose
  // approval answerer never settles on abort must not suspend the tool call.
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      deadline.abort(new Error("approval prompt timed out"));
      resolve({ outcome: "cancelled", timedOut: true });
    }, limit);
  });
  const answer = Promise.resolve()
    .then(() => approval.request({
      agent: execution.agent,
      toolName: execution.name,
      callId: execution.callId,
      reason,
      signal
    }))
    .then(
      (outcome) => ({ outcome: typeof outcome === "string" ? outcome : "unavailable", timedOut: false }),
      () => ({ outcome: "unavailable", timedOut: false })
    );
  try {
    const settled = await Promise.race([answer, expired]);
    // A timer that fired while the answer was landing still wins the security
    // decision: a grant that arrives at the deadline must not run the command.
    return deadline.signal.aborted
      ? { outcome: "cancelled", timedOut: true }
      : settled;
  } finally {
    clearTimeout(timer);
  }
}

export function registerSshSessionTools(ctx, service) {
  // Dangerous-command gate for every agent path that types on a remote host:
  // ssh_exec, and the host's terminal_send when it targets a SSH panel SSH
  // terminal. The tools/pre-execute waterfall evaluates the exact policy the
  // exec path enforces and, when the command is deny-listed, suspends the whole
  // call on the host's approval channel — the agent cannot act, retry, or route
  // around while the operator decides. ssh_exec on "allow" records a one-shot
  // voucher (callId -> connection + command) that its body consumes past the
  // inner gate; terminal_send needs none because the write itself is the call.
  // No approval channel at all degrades to deny, never to execute.
  if (typeof ctx.on === "function") ctx.on("tools/pre-execute", (execution, next) => {
    const name = execution?.name;
    if (name !== "ssh_exec" && name !== "terminal_send") return typeof next === "function" ? next() : undefined;
    return (async () => {
      const command = typeof execution.arguments?.command === "string"
        ? execution.arguments.command
        : typeof execution.arguments?.text === "string" ? execution.arguments.text : "";
      // The gate must evaluate the tier in force for THIS conversation: the
      // operator's per-connection switch is keyed by conversation now, so a
      // relaxed gate in one chat cannot pre-approve another chat's command.
      const ownerSessionId = service.terminalOwner?.(execution.agent);
      let target;
      if (name === "terminal_send") {
        // Only the SSH panel's own registry sessions are gated here; local shells and
        // unknown ids stay with whatever gate the host's terminal plugin has.
        const binding = service.bindingForTerminal?.(execution.arguments?.sessionId);
        if (binding === undefined) return typeof next === "function" ? next() : undefined;
        target = { connectionId: binding.connectionId, connection: service.connections?.get(binding.connectionId), binding };
      } else {
        target = service.resolveConnection(execution.arguments?.connection_id, ownerSessionId);
        if (!target.ok) return typeof next === "function" ? next() : undefined; // no target: let the tool report the honest error
      }
      const policy = service.resolveExecPolicy(target.connectionId, ownerSessionId);
      // A terminal_send may be only a fragment of a line the agent has already
      // typed. Assess the accumulated input line that this call will submit,
      // not just the fragment, or split sends could bypass the deny-list.
      const sentText = name === "terminal_send" && execution.arguments?.submit !== false
        ? `${command}\r`
        : command;
      const decision = target.binding !== undefined
        ? assessTerminalSend(target.binding, sentText, policy)
        : assessShellCommand(command, policy);
      const assessedCommand = decision.line ?? command;
      if (decision.ok) return typeof next === "function" ? next() : undefined;
      // The mirror cannot say what this Enter submits (history navigation,
      // completion, an editing key). There is nothing to show the operator, and
      // an "allow" would submit the hidden line — so this fails closed instead
      // of asking. Ctrl-C resets the shell's line and the mirror with it.
      if (decision.unverified === true) {
        return {
          kind: "deny",
          reason: t("终端当前行无法验证（此前出现过方向键、补全或行编辑键），无法判断这次回车会提交什么，命令未执行。可先向该终端发送 Ctrl-C（^C）清空当前行，或让操作者在终端里回车后重试。")
        };
      }
      // The DSH session mode can be read-only, or its approval policy can be
      // "never". Neither leaves a channel to ask: return the reason directly
      // instead of calling approval.request() just to receive an immediate
      // "rejected" that looks like a human refusal.
      if (policy.approval === "never") {
        return {
          kind: "deny",
          reason: policy.dsh?.ceiling === "readOnly"
            ? t("本次对话处于 DSH 只读模式，危险命令未执行。请勿重试或绕行；如确需执行，请让操作者在 DSH 权限选择器中切换模式。")
            : t("本次对话的 DSH 审批策略已关闭（never），无法请求授权，危险命令未执行。请勿重试；如确需执行，请让操作者在 DSH 权限选择器中切换模式，或直接在终端执行。")
        };
      }
      // Only ssh_exec has a rewrite point: its body replaces an approved
      // literal delete with a trash move. terminal_send types the line into a
      // live PTY, so promising a trash move there would be false — warn
      // instead, and point at the tool that can make the delete reversible.
      let trashNote = "";
      if (decision.category === CATEGORY_DELETE_FILES) {
        if (name === "ssh_exec" && parseSimpleDeleteCommand(assessedCommand)) {
          trashNote = t("（批准后实际执行的是移入回收站的可逆操作，不会真删）");
        } else if (name === "terminal_send") {
          trashNote = t("（注意：这条命令会在远端 shell 中原样执行，不会移入回收站；如需可逆删除，请改用 ssh_exec）");
        }
      }
      const host = target.connection?.host ?? "";
      const timeoutMs = service.config?.approvalPromptTimeoutMs ?? OPERATOR_APPROVAL_TIMEOUT_MS;
      const seconds = approvalTimeoutSeconds(timeoutMs);
      const reason = t(`AI 请求在 ${host} 上执行危险命令，已被执行策略（${execPolicyLabel(policy.mode)}）拦截：\n${assessedCommand}\n风险类别：${t(decision.category ?? decision.reason)}${trashNote}\n批准=本次执行；拒绝=命令不会运行。`) + "\n\n" + t(`本次确认等待 ${seconds} 秒；超时未选择将自动拒绝，命令不会执行。`);
      const { outcome, timedOut } = await askOperatorApproval(ctx, execution, reason, timeoutMs);
      if (timedOut) {
        return {
          kind: "deny",
          reason: t(`审批等待超过 ${seconds} 秒，危险命令未执行。请勿自动重试；如仍需执行，请让操作者在提示出现时选择，或直接在终端执行。`)
        };
      }
      if (outcome === "allowed-once") {
        if (name === "ssh_exec") service.recordOperatorApproval(execution.callId, target.connectionId, command);
        return typeof next === "function" ? next() : undefined;
      }
      if (outcome === "rejected") {
        return { kind: "deny", reason: t(`操作者拒绝了该危险命令（${assessedCommand}）。请勿重试或换写法绕行；如确需执行，请让操作者自行在终端运行，或请其调整右侧面板的执行策略。`) };
      }
      if (outcome === "cancelled") {
        return { kind: "deny", reason: t("危险命令的确认被取消，命令未执行。请勿重试；如确需执行请与操作者确认。") };
      }
      return { kind: "deny", reason: t(`该命令属于危险操作（${t(decision.category ?? decision.reason)}），必须由操作者确认，但当前宿主没有可用的审批通道，命令未执行。请勿重试或绕行；请操作者直接在终端手动执行。`) };
    })();
  });


  ctx.tools.register(defineTool({
    name: "ssh_list",
    description: "List currently open SSH connections and identify the active server. This reports only live connection metadata (name, host, port, username and active state); it never returns credentials. When the operator enabled AI auto-connect in the SSH panel's settings, the result also lists the operator's saved SSH resources (name, host, username, whether already connected) — connect one with ssh_connect_profile. Use this tool when the user asks which server is connected or which saved servers exist. For an interactive shell call terminal_open with type \"ssh-panel\" (and terminal_list for open sessions); for one-shot commands ssh_exec targets the active connection automatically.",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          activeConnectionId: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
          connections: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                connectionId: { type: "string", required: true },
                name: { type: "string" },
                host: { type: "string", required: true },
                port: { type: "integer", required: true },
                username: { type: "string", required: true },
                connected: { type: "boolean", required: true },
                // Cached only: listing a connection never opens a probe channel.
                remote: identityBriefSchema,
                sessions: { type: "array", required: true, items: { type: "string" } },
                terminals: {
                  type: "array",
                  required: true,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      sessionId: { type: "string", required: true },
                      ownerSessionId: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
                      openedBy: { type: "string", enum: ["panel", "agent"], required: true },
                      alive: { type: "boolean", required: true },
                      mine: { type: "boolean", required: true },
                      // uid of the shell on this tty when the census saw it;
                      // null when unknown (not Linux, tty not learned yet).
                      shellUid: { oneOf: [{ type: "integer" }, { type: "null" }] }
                    }
                  }
                },
                agentSession: { type: "boolean" },
                agentSessionMine: { type: "boolean" },
                agentRevealId: { type: "string" },
                agentRevealOwnerSessionId: { type: "string" },
                agentActive: { type: "boolean" },
                agentLastActivityAt: { type: "string" },
                agentActivityKind: { type: "string" }
              }
            }
          },
          resources: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                profileId: { type: "string", required: true },
                name: { type: "string", required: true },
                host: { type: "string", required: true },
                port: { type: "integer", required: true },
                username: { type: "string", required: true },
                connected: { type: "boolean", required: true }
              }
            }
          }
        }
      },
      render(_args, value) {
        const lines = [];
        // "terminal open" means THIS conversation's terminal: another chat's
        // live shell on the same server is reported separately, because the
        // agent can neither read nor write it.
        const mine = (connection) => (connection.terminals ?? []).filter((terminal) => terminal.mine && terminal.alive);
        const otherCount = (connection) => (connection.terminals ?? []).filter((terminal) => !terminal.mine && terminal.alive).length;
        if (value.connections.length === 0) lines.push("No SSH connection is currently open.");
        else lines.push(...value.connections.map((connection) => {
          const others = otherCount(connection);
          const own = mine(connection);
          // The id in this listing belongs to the panel PTY, not the persistent
          // terminal registry; naming it invited terminal_send to reject it.
          const terminalNote = own.length > 0 ? " (your panel terminal is open; call terminal_open with type ssh-panel to get its registry session id)" : "";
          // Who the server says this session is. Until the probe has run, say so
          // instead of leaving the model to guess from the username we asked for.
          const session = connection.remote
            ? [connection.remote.user, connection.remote.home ? `home ${connection.remote.home}` : null, connection.remote.os].filter(Boolean).join(", ")
            : "identity not probed yet (call ssh_info)";
          // A terminal whose shell is root while ssh_exec is not is the one case
          // where "who am I" has two different right answers.
          const rootShell = own.some((terminal) => terminal.shellUid === 0) && connection.remote?.user !== "root";
          const rootNote = rootShell ? " (its shell runs as root; ssh_exec does not)" : "";
          return `${connection.connectionId === value.activeConnectionId ? "* " : "- "}${connection.name ?? connection.host}: ${connection.username}@${connection.host}:${connection.port} — ${session}${rootNote}${terminalNote}${others ? ` (+${others} terminal${others === 1 ? "" : "s"} in other conversations)` : ""}`;
        }));
        if (value.resources !== undefined) {
          lines.push("");
          lines.push(value.resources.length === 0
            ? t("Saved SSH resources: none saved yet — the operator can add servers in 设置 → SSH 资源.")
 : `Saved SSH resources (connectable via ssh_connect_profile): ${value.resources.map((resource) => `${resource.name} → ${resource.username}@${resource.host}:${resource.port}${resource.connected ? " [connected]" : ""}`).join("; ")}`);
        }
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    async execute(_args, exec) {
      const result = await service.list(
        { sessionId: service.terminalOwner?.(exec?.agent) ?? undefined },
        { includeTransportGeneration: false }
      );
      if (!result.ok) throw new Error(`ssh_list failed: ${result.error.message}`);
      const value = result.value;
      // The cache only. A listing that probed would turn "which servers are
      // open?" into one exec round trip per server.
      value.connections = value.connections.map((connection) => {
        const identity = service.cachedIdentity?.(connection.connectionId);
        const enriched = (connection.terminals ?? []).map((terminal) => ({
          ...terminal,
          shellUid: service.terminalShellUid?.(terminal.sessionId) ?? null
        }));
        const next = { ...connection, terminals: enriched };
        return reportableIdentity(identity) ? { ...next, remote: briefIdentity(identity) } : next;
      });
      return value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_connect",
    description: "Connect to a remote server over SSH, open it in the SSH panel, and make it the current connection for later SSH tools. This also opens THIS conversation's panel terminal on the new connection, so ssh_exec output is visible in the panel. That panel terminal is not a persistent-terminal registry session: to drive it with terminal_send/terminal_read, call terminal_open with type \"ssh-panel\"; it reuses the same PTY unless the person has taken it over (then it opens a fresh shell) and returns the registry session id. Call terminal_open again only after the person has taken that terminal over (a fresh shell is opened then); while one of this conversation's terminals is alive the call is refused, so use terminal_send with its session id, or terminal_close it first.",
    parameters: {
      host: { type: "string", required: true, description: "Remote hostname or IP address." },
      port: { type: "integer", description: "SSH port, defaults to 22." },
      username: { type: "string", required: true, description: "SSH username." },
      auth: {
        type: "object",
        required: true,
        additionalProperties: false,
        description: "Authentication. Either {kind: 'password', password} or {kind: 'key', privateKey, passphrase?}.",
        properties: {
          kind: { type: "string", enum: ["password", "key"], required: true },
          password: { type: "string" },
          privateKey: { type: "string" },
          passphrase: { type: "string" }
        }
      },
      legacy: { type: "boolean", description: "Only for old network devices (Huawei legacy VRP e.g. S12712, some old IOS/Comware) that offer no modern SSH key exchange. Omit it and the plugin retries automatically once if the handshake fails on key-exchange selection, returning legacyFallback. Pass true to use the legacy algorithm set immediately, or false to forbid the automatic retry." },
      name: { type: "string", description: "Optional display name for this connection." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          name: { type: "string" },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          // What the server actually granted, probed once at connect time.
          // Absent on a device with no POSIX exec channel to ask.
          remote: identitySchema,
          legacyFallback: { type: "boolean" },
          bannerRepair: { type: "boolean" },
          terminalOpened: { type: "boolean" },
          terminalWarning: { type: "string" },
          warning: { type: "string" }
        }
      },
      render(args, value) {
        const conn = value ?? {};
        const base = `Connected ${args.username}@${args.host} (id: ${conn.connectionId ?? "?"})`;
        // The one line that stops the model from asking who it is: account,
        // home, shell and machine, as the server itself reported them.
        const remote = reportableIdentity(conn.remote) ? `\nRemote session: ${identityDetail(conn.remote)}` : "";
        // A ForceCommand or bastion wrapper can put the session under an
        // account other than the one we authenticated as; every later command
        // runs as THAT account.
        const mismatch = reportableIdentity(conn.remote) ? identityMismatchWarning(conn.remote, args.username) : null;
        // Anything unusual about the handshake must be visible in the tool
        // result, not only in the host log — a weakened transport or a rewritten
        // banner is something the operator has to know about to act on it.
        const terminal = conn.terminalOpened === true
          ? "\nThe SSH panel opened this conversation's panel terminal. To type in it with the host terminal tools, call terminal_open with type \"ssh-panel\"; it reuses that PTY unless the person has taken it over (then it opens a fresh shell) and returns the registry session id for terminal_send/terminal_read."
          : conn.terminalOpened === false && conn.terminalWarning
            ? `\nThe connection is open, but the side-panel terminal could not be opened: ${conn.terminalWarning}`
            : "";
        const warning = conn.warning ? `\n⚠️ ${conn.warning}` : "";
        return [{ type: "text", text: base + remote + (mismatch ? `\n⚠️ ${mismatch}` : "") + terminal + warning }];
      }
    },
    async execute(args, exec) {
      const ownerSessionId = service.terminalOwner?.(exec?.agent) ?? undefined;
      const result = await service.connect({
        host: args.host,
        port: args.port,
        username: args.username,
        auth: args.auth,
        legacy: args.legacy,
        name: args.name,
        sessionId: ownerSessionId
      });
      if (!result.ok) throw new Error(`ssh_connect failed: ${result.error.message}`);
      // A raw connect used to leave the sidebar blind: no terminal, no reveal.
      // Open the conversation's terminal and let the panel show the machine.
      // The identity probe runs alongside it: both are facts about the session
      // the model is about to work in, and neither may fail the connect.
      const visibilityRequest = Promise.resolve()
        .then(() => service.touchAgentTarget?.({
          connectionId: result.value.connectionId,
          ownerSessionId,
          kind: "connect",
          ensureTerminal: true
        }))
        .catch(() => undefined);
      // A host whose service predates the probe (or a test double) simply has
      // no identity to add: connect must never depend on it.
      const identityRequest = Promise.resolve()
        .then(() => service.probeIdentity?.({ connectionId: result.value.connectionId }))
        .catch(() => null);
      const [visibility, identityResult] = await Promise.all([visibilityRequest, identityRequest]);
      const value = { ...result.value };
      if (identityResult?.ok === true && reportableIdentity(identityResult.value)) value.remote = identityResult.value;
      if (visibility?.ok === true) {
        // The panel terminal id stays internal: terminal_send/terminal_read
        // address the persistent-terminal registry, whose ids are minted only
        // by terminal_open. Returning the panel id here made the model hand it
        // to terminal_send, which cannot resolve it.
        value.terminalOpened = visibility.value?.panelTerminalId !== undefined;
        if (visibility.value?.warning !== undefined) value.terminalWarning = visibility.value.warning;
      } else {
        value.terminalOpened = false;
        if (visibility?.error?.message !== undefined) value.terminalWarning = visibility.error.message;
      }
      return value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_connect_profile",
    description: "Connect to one of the operator's saved SSH resources by name (Settings → SSH panel) and make it the active connection: later ssh_exec and terminal tools without connection_id target it for THIS conversation, and a panel terminal owned by this conversation opens in the right-side panel so the operator can see which machine you are on. That panel terminal is not a registry session; call terminal_open with type \"ssh-panel\" to reuse it and get the session id for terminal_send/terminal_read. Only works when the operator enabled AI auto-connect in the SSH panel's settings; with the switch off the call fails — then ask the operator to connect the server, and NEVER fall back to ssh_connect with credentials you gathered from conversation. Reuses an already-open connection for the same resource instead of connecting twice.",
    parameters: {
      resource: { type: "string", required: true, description: "The saved resource's name as shown by ssh_list (e.g. 'dev', 'prod'), or its profile id. A unique partial name is accepted; unknown or ambiguous names fail with the list of available resources." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          profileId: { type: "string", required: true },
          name: { type: "string", required: true },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          reused: { type: "boolean", required: true },
          remote: identitySchema,
          terminalOpened: { type: "boolean", required: true },
          warning: { type: "string" }
        }
      },
      render(_args, value) {
        const base = t(`已连接保存的服务器「${value.name}」（${value.username}@${value.host}:${value.port}，id: ${value.connectionId}），并已设为当前 SSH 连接，后续 ssh_exec 等工具默认作用于这台机器。${value.reused ? t("复用了该服务器已有的连接。") : ""}${value.terminalOpened ? t("已为它打开终端会话（可在右侧 SSH 面板查看该机器）。") : ""}`);
        const hint = value.terminalOpened
          ? "\n" + t("需要交互时，调用 terminal_open（type 为 ssh-panel）复用这条面板终端（若你已接管则新开一条）并取得 registry session id；terminal_list 只列出 registry 会话。")
          : "";
        const remote = reportableIdentity(value.remote) ? `\nRemote session: ${identityDetail(value.remote)}` : "";
        const mismatch = reportableIdentity(value.remote) ? identityMismatchWarning(value.remote, value.username) : null;
        const warning = value.warning ? `\n⚠️ ${value.warning}` : "";
        return [{ type: "text", text: base + remote + (mismatch ? `\n⚠️ ${mismatch}` : "") + warning + hint }];
      }
    },
    async execute(args, exec) {
      const result = await service.agentConnectProfile({ resource: args.resource, sessionId: service.terminalOwner?.(exec?.agent) ?? undefined });
      if (!result.ok) throw new Error(`ssh_connect_profile failed: ${result.error.message}`);
      // The account behind the connection is part of "which machine did I just
      // land on"; asking here saves the model a discovery sweep.
      const identityResult = await Promise.resolve()
        .then(() => service.probeIdentity?.({ connectionId: result.value.connectionId }))
        .catch(() => null);
      const value = { ...result.value };
      if (identityResult?.ok === true && reportableIdentity(identityResult.value)) value.remote = identityResult.value;
      return value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_exec",
    description: "Run a normal SSH command on the server currently open in the right-side SSH terminal and return its output. This runs one non-interactive command and returns when it finishes; command output is mirrored into YOUR conversation's terminal, not into other chats'. If this conversation has no terminal on the target, one is opened automatically so the operator can see the command and its output in the SSH panel. Tasks that need terminal interaction — switching users (sudo -i / su), entering a container (docker exec -it), or connecting onward to another machine (ssh) — do not fit here; call terminal_open with type \"ssh-panel\" and then use terminal_send in the conversation's terminal instead. Omit connection_id when the user means the current server; do not call ssh_list first. On Linux/POSIX hosts the dedicated exec channel starts in YOUR conversation's terminal's verified current directory. A busy or ambiguous terminal falls back to the login directory (the result's first line reports the cwd actually used); a terminal whose directory cannot be read rejects the command instead of guessing. SSH configuration, package changes, service reloads, and config edits are allowed and remain subject to DSH permissions. Explicitly destructive or irreversible commands follow the conversation's DSH permission mode: the SSH panel's approval prompt waits 120 seconds and then refuses; under Auto review or full access the session's own gate applies; read-only refuses them. Never retry or route around a refusal. The command and output are also shown in the terminal panel.",
    parameters: {
      connection_id: { type: "string", description: "Optional. Omit to target the current right-side SSH connection." },
      command: { type: "string", required: true, description: "The shell command to execute." },
      timeout_ms: { type: "integer", description: "Timeout in milliseconds, defaults to 30000." },
      login: { type: "boolean", description: "Run the command through the login shell (\"$SHELL\" -lc) so profile PATH entries (pyenv, conda, modules, ~/.local/bin) exist, exactly as in the panel terminal. Off by default: a profile that prints a banner leaks into stdout, and it costs one shell startup per command. Ignored when the login shell is not POSIX-family." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          exitCode: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
          stdout: { type: "string", required: true },
          stderr: { type: "string", required: true },
          cwd: { oneOf: [{ type: "string" }, { type: "null" }], required: true },
          // Where cwd came from: the panel terminal's directory ("terminal"),
          // the login home the exec channel starts in ("login-home"), or
          // nothing known ("unknown"). The command runs in cwd either way.
          cwdSource: { type: "string" },
          // True only when login:true was honoured (POSIX login shell).
          loginShellApplied: { type: "boolean" },
          commandId: { type: "string", required: true },
          startedAt: { type: "string", required: true },
          finishedAt: { type: "string", required: true },
          durationMs: { type: "integer", required: true },
          truncated: { type: "boolean", required: true },
          timedOut: { type: "boolean", required: true },
          redacted: { type: "boolean", required: true },
          blocked: { type: "boolean" },
          reason: { type: "string" },
          command: { type: "string" },
          policy: { type: "string" },
          policySource: { type: "string" },
          policyBasis: { type: "string" },
          // Set when the connection is visible but its terminal could not be
          // opened; the exec itself still succeeded.
          warning: { type: "string" },
          // Present when an approved delete ran through the reversible trash
          // rewrite: one entry per target with its outcome.
          trashed: { type: "array", items: { type: "object", additionalProperties: true } }
        }
      },
      render(args, value) {
        if (value.blocked) {
          const tierNote = value.policy
            ? "\n" + t(`当前连接执行策略：${execPolicyLabel(value.policy)}${value.policySource === "session" ? t("（操作者本次会话内切换）") : ""}。若操作者希望放开此类命令，请其自行在右侧面板的策略开关中调整；请勿重试。`)
 : "";
          return [{ type: "text", text: t(`⚠️ 已拦截：${value.reason ?? ""}\n命令未执行。危险命令必须由操作者确认，本次调用没有获得批准（操作者拒绝，或宿主没有可用的审批通道）。\n\`\`\`bash\n${value.command ?? ""}\n\`\`\`\n请勿重试或换写法绕行；把命令交给操作者自行执行，或请其调整执行策略。`) + tierNote }];
        }
        const out = value.stdout ?? "";
        const err = value.stderr ?? "";
        let body = out;
        if (err.length > 0) {
          if (body.length > 0 && !body.endsWith("\n")) body += "\n";
          body += `[stderr]\n${err}`;
        }
        if (body.length === 0) body = "(no output)";
        if (value.exitCode !== null && value.exitCode !== 0) body += `\n[exit code: ${value.exitCode}]`;
        if (value.timedOut) body += "\n[command timed out]";
        if (value.truncated) body += "\n[output truncated for safe model context]";
        if (value.redacted) body += "\n[sensitive values redacted]";
        if (value.warning) body += `\n[side-panel terminal unavailable] ${value.warning}`;
        if (Array.isArray(value.trashed) && value.trashed.length > 0) {
          const lines = value.trashed.map((entry) => entry.status === "moved"
            ? t(`${entry.original} → 回收站 ${entry.trashPath ?? ""}`)
            : t(`${entry.original} → 未处理（${entry.status}）`));
          body += `\n[trash]\n${lines.join("\n")}`;
        }
        // Where the command ran. First line, so relative-path output always
        // has its context above it. When the panel terminal's directory cannot
        // be resolved the exec channel still starts in the login home, and that
        // path is reported rather than a vague "login directory": a guessed
        // path would be worse than none, an exact one is better than both.
        let cwdNote;
        if (value.cwd) {
          cwdNote = value.cwdSource === "login-home"
            ? `[cwd: ${value.cwd} — login home; the panel terminal's directory was not detected]`
            : `[cwd: ${value.cwd}]`;
        } else {
          cwdNote = "[cwd: unknown — no interactive shell directory, and no login home reported]";
        }
        return [{ type: "text", text: `${cwdNote}\n${body}` }];
      }
    },
    async execute(args, exec) {
      const ownerSessionId = service.terminalOwner?.(exec?.agent) ?? undefined;
      // Visibility first: bind the connection, stamp activity, and open THIS
      // conversation's terminal if it has none, so runPreparedExec has a place
      // to mirror the command and output. A refused PTY must not fail the exec.
      const visibility = await service.touchAgentTarget?.({
        connectionId: args.connection_id,
        ownerSessionId,
        kind: "exec",
        ensureTerminal: true
      });
      if (visibility?.ok === false) throw new Error(`ssh_exec failed: ${visibility.error.message}`);
      const connectionId = visibility?.value?.connectionId ?? args.connection_id;
      const result = await service.executeCommand({
        // Use the connection the visibility step resolved, so a second
        // connection cannot appear between resolution and the exec.
        connectionId,
        command: args.command,
        timeoutMs: args.timeout_ms ?? 30000,
        // Opt-in login-shell semantics: the same PATH the operator sees in the
        // panel, at the cost of one shell startup and any profile banner.
        login: args.login === true,
        sessionId: ownerSessionId,
        // The pre-execute gate records its voucher under the execution id;
        // the inner gate consumes it so an operator-approved command runs.
        approvalToken: exec?.callId
      });
      if (!result.ok) throw new Error(`ssh_exec failed: ${result.error.message}`);
      const value = result.value;
      if (visibility?.value?.warning !== undefined) value.warning = visibility.value.warning;
      return value;
    }
  }));



  ctx.tools.register(defineTool({
    name: "ssh_info",
    description: "Report who this SSH session actually is on the server and where it lives: remote user, uid/gid/groups, home directory, login shell, distro, kernel and architecture, the PATH the exec channel sees, and the directory commands actually start in. The facts are probed once when the connection opens and cached; pass refresh after the operator changed identity inside the panel terminal (sudo -i, docker exec -it) or remounted the home. Use this instead of running whoami, id, echo $HOME, uname -a or cat /etc/os-release one by one. Note that ssh_exec runs a NON-login shell, so profile-set PATH entries (pyenv, conda, modules, ~/.local/bin) are absent unless ssh_exec is called with login: true.",
    parameters: {
      connection_id: { type: "string", description: "Optional. Omit to target the current right-side SSH connection." },
      refresh: { type: "boolean", description: "Discard the cached answer and probe the server again." },
      probe_privilege: { type: "boolean", description: "Also test whether this account can sudo without a password. Off by default: the check writes an auth-log entry on some servers and can be slow against a remote NSS backend." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          name: { type: "string" },
          host: { type: "string", required: true },
          port: { type: "integer", required: true },
          username: { type: "string", required: true },
          remote: identitySchema,
          privilege: { type: "string" },
          // The PATH a login shell reports; differs from the exec channel's.
          loginPath: { type: "string" },
          // Best effort: the directory the panel shell announced through OSC 7 /
          // 3008. Absent on servers without shell integration.
          terminalCwd: { type: "string" },
          unavailable: { type: "string" }
        }
      },
      render(_args, value) {
        const lines = [`Connection: ${value.name ?? value.host} (${value.username}@${value.host}:${value.port})`];
        if (!reportableIdentity(value.remote)) {
          // A device with no POSIX exec channel has no identity to report, and
          // saying so is more useful than an empty object.
          lines.push("Remote identity is unavailable on this host: the exec channel never answered the probe (a network-CLI device or a Windows default shell).");
        } else {
          const remote = value.remote;
          lines.push(`Remote session: ${identityDetail(remote)}`);
          if (remote.groups.length > 0) lines.push(`groups: ${remote.groups.join(", ")}`);
          lines.push(`commands start in: ${remote.startDir ?? "unknown"}`);
          if (remote.execPath !== null) lines.push(`PATH (ssh_exec): ${remote.execPath}`);
          if (value.loginPath !== undefined) {
            const differs = remote.execPath !== null && value.loginPath !== remote.execPath;
            lines.push(`PATH (login shell): ${value.loginPath}${differs ? " (differs - use this one to ask whether a tool exists in the operator's terminal)" : ""}`);
          }
          if (remote.container !== null) lines.push(`container: ${remote.container}`);
          if (remote.privilege === "root") lines.push("permission: root (uid 0)");
          const mismatch = identityMismatchWarning(remote, value.username);
          if (mismatch !== null) lines.push(`⚠️ ${mismatch}`);
        }
        if (value.terminalCwd !== undefined) {
          lines.push(`panel terminal is in: ${value.terminalCwd} (announced by the shell itself; ssh_exec still starts where its /proc resolver says)`);
        }
        if (value.privilege !== undefined) {
          lines.push(`passwordless sudo: ${value.privilege === "sudo-nopasswd" ? "yes" : value.privilege === "root" ? "not needed (already root)" : "no"}`);
        }
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    async execute(args, exec) {
      const ownerSessionId = service.terminalOwner?.(exec?.agent) ?? undefined;
      const selected = service.resolveConnection(args.connection_id, ownerSessionId);
      if (!selected.ok) throw new Error(`ssh_info failed: ${selected.error.message}`);
      // Read-only, but still agent activity: reveal the machine in the panel.
      // No terminal is forced for a question.
      try {
        await service.touchAgentTarget?.({ connectionId: selected.connectionId, ownerSessionId, kind: "status", ensureTerminal: false });
      } catch {}
      const connection = selected.connection;
      // The resolved connection, not the caller's spelling: the probe must land
      // on the same server the render describes, even if the active one moved.
      const result = await service.probeIdentity({ connectionId: selected.connectionId, refresh: args.refresh === true });
      if (!result.ok) throw new Error(`ssh_info failed: ${result.error.message}`);
      const value = {
        connectionId: selected.connectionId,
        host: connection.host,
        port: connection.port,
        username: connection.username
      };
      if (connection.name !== undefined) value.name = connection.name;
      if (reportableIdentity(result.value)) value.remote = result.value;
      else value.unavailable = "the server never answered the identity probe";
      // The login PATH is the one fact that explains "which python works in my
      // terminal but not in ssh_exec", so it travels with the same answer.
      const loginPath = await Promise.resolve()
        .then(() => service.probeLoginPath?.({ connectionId: selected.connectionId, refresh: args.refresh === true }))
        .catch(() => null);
      if (loginPath?.ok === true && loginPath.value !== null) value.loginPath = loginPath.value;
      if (args.probe_privilege === true) {
        const privilege = await service.probePrivilege({ connectionId: selected.connectionId }).catch(() => null);
        if (privilege?.ok === true) value.privilege = privilege.value;
      }
      // Best effort, and recorded only: exec placement still comes from the
      // /proc resolver, never from a marker the shell wrote.
      try {
        const own = [...(service.sessions?.values?.() ?? [])].find((session) =>
          session.connectionId === selected.connectionId
          && session.exited === null
          && (ownerSessionId === null || session.ownerSessionId === ownerSessionId)
          && typeof session.oscCwd === "string");
        if (own !== undefined) value.terminalCwd = own.oscCwd;
      } catch { /* a session store that cannot be read has nothing to add */ }
      return value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "ssh_disconnect",
    description: "Close the current SSH connection and any open shell sessions on it. Omit connection_id for the current right-side SSH server.",
    parameters: {
      connection_id: { type: "string", description: "Optional. Omit to target the current right-side SSH connection." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          disconnected: { type: "boolean", required: true }
        }
      },
      render(args, value) {
        return [{ type: "text", text: value.disconnected ? "Disconnected." : "Connection not found." }];
      }
    },
    async execute(args, exec) {
      const result = await service.disconnectCurrentConnection({ connectionId: args.connection_id, sessionId: service.terminalOwner?.(exec?.agent) ?? undefined });
      if (!result.ok) throw new Error(`ssh_disconnect failed: ${result.error.message}`);
      return result.value;
    }
  }));
}
