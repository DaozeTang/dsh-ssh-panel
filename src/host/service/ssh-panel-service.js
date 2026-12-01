/**
 * The SSH panel service state machine: instance state, domain boot and tool
 * registration. Behaviour lives in the concern mixins composed by index.js.
 */
import { Service } from "@deepseek-ai/cordis";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import { KnownHosts } from "../ssh/hostkey.js";
import { RemoteWorkspaceStore, remoteWorkspaceDomainSpec } from "../resources/remote-workspace.js";
import { TransferTasks } from "../files/transfer-tasks.js";
import { setLanguage } from "../../i18n/core.js";
import { identitySummary } from "../exec/identity.js";
import { normalizeOwner, resolveTerminalOwner } from "../terminal/owner.js";
import { registerSshSessionTools } from "../tools/ssh-session.js";
import { registerSftpTools } from "../tools/sftp.js";
import { registerTunnelTools } from "../tools/tunnel.js";
import { registerBatchTools } from "../tools/batch.js";
import { registerSessionLogTools } from "../tools/session-log.js";
import { registerStatusTools } from "../tools/status.js";
import { profileDomainSpec, credentialDomainSpec, knownHostDomainSpec, settingsDomainSpec, loadSettingsRecord, normalizeFeatureSettings, SETTINGS_ROW_ID } from "./models.js";

/** Shared instance state and the durable-domain boot sequence. */
export class SshPanelServiceBase extends TypertRemoteService {
  static inject = ["tools", "storageDomain", "credentials"];

  /** connectionId -> live connection record */
  connections = new Map();
  /** sessionId -> live PTY shell session record */
  sessions = new Map();
  /** sessionId -> tombstoned exit records for late reads */
  exitedSessions = new Map();
  /**
   * callId -> operator approval voucher for one agent-originated dangerous
   * command. The tools/pre-execute gate asks through the host's approval
   * channel and records the grant here; the tool body consumes it exactly
   * once (and only for the same connection/command) to proceed past the
   * inner safety gate. TTL-bounded so an aborted execution cannot leak a
   * live grant. This replaced the 0.3.x confirmation-card queue: the ask
   * suspends the tool call itself, so nothing waits in a panel-side queue
   * anymore.
   */
  operatorApprovals = new Map();
  /** batchId -> operator-selected batch exec task awaiting selection/execution. */
  batchTasks = new Map();
  transferTasks = new TransferTasks({ journalPath: joinPath(homedir(), ".dsh", "ssh-panel-transfer-journal.json") });

  /**
   * The connection the agent's connection-less tool calls target, per DSH
   * conversation. Every chat keeps its own pointer: two chats on the same
   * server used to fight over one process-global value, so the second click
   * silently retargeted the first chat's agent.
   *
   * DSH session id -> connectionId. A session with no entry falls back to
   * `activeConnectionId` and then to the single-connection case.
   */
  activeConnectionByOwner = new Map();
  /**
   * Compatibility pointer for callers that carry no session id: an older
   * panel build, a settings-page action, or a host that predates the SessionId
   * plumbing. Also keeps the pre-0.3.0 "last click wins" behaviour for them.
   */
  activeConnectionId = null;
  /**
   * How a subagent's terminal is attributed. "conversation" (default) walks
   * `header.parentSession` up to the top-level chat, so a delegated agent types
   * into the conversation's own visible terminal. "agent" gives every subagent
   * its own private PTY — maximum isolation, invisible in the panel.
   */
  terminalScope = "conversation";
  /**
   * Agent auto-connect switch: when true the agent may connect
   * saved SSH resources itself (ssh_connect_profile, and ssh_list shows the
   * saved resources). Persisted in ssh_panel_settings; default OFF.
   */
  agentAutoConnect = false;
  /**
   * Global default execution policy ("standard" | "custom" | "allowAll") and
   * the custom tier's released deny-list category keys. Persisted in
   * ssh_panel_settings; the default keeps the historical behavior where every
   * destructive pattern is held for the operator. Resource records may
   * override the tier per server; a session switch (execPolicySet) overrides
   * both in memory for one connection and never persists.
   */
  execPolicy = "standard";
  execPolicyAllow = [];
  execPolicyExact = [];
  /**
   * Last username the operator saved a server with; the panel prefills its
   * new-server form with it. Persisted
   * in ssh_panel_settings on every profileSave; null falls back to "root".
   */
  defaultUsername = null;
  /**
   * Interface language last resolved from DSH's own Settings → Language by
   * the browser half ("zh" | "en"), or null before the first write-back.
   * There is no manual language switch: the plugin always follows the host,
   * and this stored value lets the host half (agent-visible messages) speak
   * the same language from the first message built after boot.
   */
  language = null;
  /**
   * Whether the plugin follows DSH's own Settings → Language ("true", the
   * default) or is pinned to the stored `language` value ("false", operator
   * edit of ssh_panel_settings.json). When false the host language is neither
   * followed nor written back by the browser half.
   */
  autoApplySystemLanguage = true;
  profileTable = null;
  groupTable = null;
  credentialTable = null;
  /** known_hosts table (host:port → fingerprint record); null until [Service.init]. */
  knownHostTable = null;
  /** KnownHosts adapter over `knownHostTable`; null until [Service.init]. */
  knownHosts = null;
  /** Operator settings table; null until [Service.init]. */
  settingsTable = null;
  /** Remote-workspace bindings table and its adapter; null until [Service.init]. */
  remoteWorkspaceTable = null;
  remoteWorkspaces = null;

  async [Service.init]() {
    const domain = await this.ctx.storageDomain.open(profileDomainSpec);
    this.profileTable = domain.table("profiles");
    this.groupTable = domain.table("groups");
    this.ctx.effect(() => () => domain.close(), "ssh-panel: profile domain close");
    const credentialDomain = await this.ctx.storageDomain.open(credentialDomainSpec);
    this.credentialTable = credentialDomain.table("credentials");
    this.ctx.effect(() => () => credentialDomain.close(), "ssh-panel: credential domain close");
    const knownHostDomain = await this.ctx.storageDomain.open(knownHostDomainSpec);
    this.knownHostTable = knownHostDomain.table("known_hosts");
    this.knownHosts = new KnownHosts(this.knownHostTable);
    this.ctx.effect(() => () => knownHostDomain.close(), "ssh-panel: known-host domain close");
    const settingsDomain = await this.ctx.storageDomain.open(settingsDomainSpec);
    this.settingsTable = settingsDomain.table("settings");
    this.ctx.effect(() => () => settingsDomain.close(), "ssh-panel: settings domain close");
    // Load the persisted operator switch; a missing row (first boot) keeps the
    // safe default off, and a read failure must not block service startup.
    try {
      const settingsRecord = this.settingsTable.get(SETTINGS_ROW_ID) ?? {};
      const loaded = loadSettingsRecord(settingsRecord);
      this.agentAutoConnect = loaded.agentAutoConnect;
      this.featureSettings = normalizeFeatureSettings(settingsRecord.features);
      this.execPolicy = loaded.execPolicy;
      this.execPolicyAllow = loaded.execPolicyAllow;
      this.execPolicyExact = loaded.execPolicyExact;
      this.defaultUsername = loaded.defaultUsername;
      // An explicit choice drives the host half from the first message it
      // builds. With no choice stored, the host keeps its default (zh) and
      // the browser half adopts DSH's language and writes it back.
      this.language = loaded.language;
      // "false" pins the stored language: the browser half must never follow
      // (or write back) the host language. Absent defaults to true so first
      // installs keep the auto-follow behaviour.
      this.autoApplySystemLanguage = loaded.autoApplySystemLanguage;
      // Materialize the default: the flag is an operator-editable field of
      // ssh_panel_settings.json, so a record that predates it must gain the
      // explicit "true" on first load after the upgrade — otherwise the
      // settings file would never show the knob the operator can flip.
      if (settingsRecord.autoApplySystemLanguage === undefined) {
        await this.settingsTable.put(SETTINGS_ROW_ID, {
 ...settingsRecord,
          autoApplySystemLanguage: true,
          updatedAt: new Date().toISOString()
        });
      }
      // The browser half refreshes this from the live host on every load;
      // until then it is the best-known host language.
      if (this.language !== null) setLanguage(this.language);
    } catch (error) {
      // Keep booting on the safe defaults (auto-connect off, standard policy),
      // but never silently: an unreadable settings record used to look exactly
      // like "my settings were reset", with nothing written anywhere to explain it.
      this.log(`SSH panel settings could not be loaded, using defaults: ${error?.message ?? error}`);
    }
    const workspaceDomain = await this.ctx.storageDomain.open(remoteWorkspaceDomainSpec);
    this.remoteWorkspaceTable = workspaceDomain.table("workspaces");
    this.remoteWorkspaces = new RemoteWorkspaceStore(this.remoteWorkspaceTable);
    this.ctx.effect(() => () => workspaceDomain.close(), "ssh-panel: remote workspace domain close");
    this.registerTools(this.ctx);
    // The model must know which of its tools reach which filesystem. Announced
    // only for a bound workspace, so an ordinary local workspace keeps the
    // system prompt it always had.
    // SSH terminals are registry sessions served by the official terminal
    // tools; the model has to know the type name and the shared-terminal
    // rules, because the host's own pty guidance describes local shells.
    this.ctx.inject(["systemPrompt"], (promptCtx) => {
      promptCtx.effect(() => promptCtx.systemPrompt.context({
        name: "ssh-panel:ssh-terminals",
        order: promptCtx.systemPrompt.getContextOrder("WORKING_DIRECTORY") + 2,
        required: false,
        interpolate: false,
        text: (context) => {
          try {
            return this.sshTerminalPromptText(context?.agent?.session);
          } catch {
            return "";
          }
        }
      }), "ssh-panel: ssh terminal prompt");
    });
    this.ctx.inject(["systemPrompt"], (promptCtx) => {
      promptCtx.effect(() => promptCtx.systemPrompt.context({
        name: "ssh-panel:remote-workspace",
        order: promptCtx.systemPrompt.getContextOrder("WORKING_DIRECTORY") + 1,
        required: false,
        interpolate: false,
        text: (context) => {
          try {
            return this.remoteWorkspacePromptFor(context?.agent?.session);
          } catch {
            return "";
          }
        }
      }), "ssh-panel: remote workspace prompt");
    });
  }

  /**
   * Resolve the terminal owner for one caller. Tools pass their `exec.agent`;
   * the service turns it into the conversation that should own the terminal.
   * @param {object|undefined} agent - the agent on whose behalf the call runs.
   * @returns {string|null} owner session id, or null for the anonymous path.
   */
  terminalOwner(agent) {
    const session = agent?.session;
    const sessionId = typeof agent?.id === "string" ? agent.id : session?.header?.id;
    return resolveTerminalOwner({
      sessionId,
      session,
      scope: this.terminalScope,
      getAgent: (id) => {
        try {
          return this.ctx.get("agents")?.get?.(id);
        } catch {
          return undefined;
        }
      }
    });
  }

  /**
   * Point one caller at a connection. A call without a session id keeps the
   * compatibility pointer; a call with one binds only that conversation.
   * @param {string|null} connectionId - the connection, or null to clear.
   * @param {unknown} ownerSessionId - the calling conversation.
   */
  bindActiveConnection(connectionId, ownerSessionId) {
    const owner = normalizeOwner(ownerSessionId);
    if (owner === null) {
      this.activeConnectionId = connectionId ?? null;
      return;
    }
    // Prototype-stub service instances (tests) never ran the class field
    // initializer, so the map is created on first use.
    this.activeConnectionByOwner ??= new Map();
    if (connectionId === null || connectionId === undefined) this.activeConnectionByOwner.delete(owner);
    else this.activeConnectionByOwner.set(owner, connectionId);
  }

  /**
   * The connection one conversation's agent tools target.
   *
   * A dead-but-reconnecting record KEEPS its binding. Releasing it here is what
   * let a network blip retarget a chat at another open server: the resolution
   * ladder fell through to "the one connection where this conversation has a
   * terminal". The record survives a transport loss (the reconnect reuses it),
   * so the binding must survive too; only a record that no longer exists — an
   * explicit disconnect, or a failed initial connect — releases it. Callers
   * that need a usable transport check liveness themselves (ensureAlive), and
   * that failure is reported honestly instead of silently running elsewhere.
   * @param {unknown} ownerSessionId - the calling conversation.
   * @returns {string|null} connection id, or null.
   */
  activeConnectionFor(ownerSessionId) {
    const owner = normalizeOwner(ownerSessionId);
    const byOwner = this.activeConnectionByOwner;
    if (owner !== null && byOwner instanceof Map) {
      const bound = byOwner.get(owner);
      if (bound !== undefined) {
        if (this.connections.has(bound)) return bound;
        byOwner.delete(owner);
      }
    }
    return this.activeConnectionId;
  }

  /** Drop every selection that points at a connection that is going away. */
  forgetActiveConnection(connectionId) {
    if (this.activeConnectionId === connectionId) this.activeConnectionId = null;
    if (!(this.activeConnectionByOwner instanceof Map)) return;
    for (const [owner, bound] of [...this.activeConnectionByOwner]) {
      if (bound === connectionId) this.activeConnectionByOwner.delete(owner);
    }
  }

  /**
   * Guidance for the host's persistent-terminal tools on SSH targets, plus the
   * live connection list to open one on. Empty while the official terminal
   * registry does not serve SSH panel (the Persistent terminals plugin is off),
   * so a composition without it keeps a clean prompt.
   * @param {object|undefined} session - the calling agent's Session.
   * @returns {string} prompt context, or an empty string.
   */
  sshTerminalPromptText(session) {
    if (typeof this.sshTerminalBackendActive !== "function" || !this.sshTerminalBackendActive()) return "";
    const lines = [
      "SSH terminals use the host's persistent-terminal tools. ssh_connect and ssh_connect_profile open THIS conversation's panel terminal on the new connection and show it in the SSH panel. That panel terminal is not a persistent-terminal registry session yet: when you need to type, first call terminal_open with type \"ssh-panel\"; it reuses the same PTY unless the person has taken it over (then it opens a fresh shell) and returns the registry session id, which you then drive with terminal_send and terminal_read, terminal_signal to interrupt a foreground command, and terminal_close to remove it. Call terminal_open again only when you deliberately need another shell (for example after the person took over the existing terminal); cwd is ignored because the shell starts in its login directory. ssh_exec opens that panel terminal automatically when it is missing and mirrors its command and output into it. The person sees the same shell in the panel; after their first keystroke you can only read it. The SSH panel's destructive-command gate follows the conversation's DSH permission mode; its approval prompt is withdrawn after 120 seconds and the command is refused. Never type passwords or one-time codes into a terminal; ask the person to type them."
    ];
    const live = [...(this.connections ?? new Map()).values()].filter((connection) => !connection.dead && !connection.closing);
    const owner = normalizeOwner(this.terminalOwner?.({ session }) ?? null);
    const active = owner === null ? null : this.activeConnectionFor?.(owner);
    if (live.length === 0) {
      lines.push("No SSH connection is open yet; connect a saved resource with ssh_connect_profile (or ssh_connect) first.");
    } else {
      lines.push("Open SSH connections: " + live.map((connection) => {
        const name = connection.name ?? connection.host;
        // The account the server actually granted belongs in the model's model
        // of "where am I": without it the first move of every conversation is a
        // whoami/id/echo $HOME sweep.
        const session = identitySummary(connection.identity);
        return `${connection.id === active ? "* " : ""}${name} (${connection.username}@${connection.host}:${connection.port}, id: ${connection.id})${session === "" ? "" : ` - session: ${session}`}`;
      }).join("; ") + ".");
      lines.push("Remote identity is probed once per connection and shown with it; call ssh_info instead of running whoami, id, echo $HOME, uname -a or cat /etc/os-release one by one. ssh_exec runs a NON-login shell, so profile-set PATH entries (pyenv, conda, modules, ~/.local/bin) are absent there - pass login: true when a command needs them. A shell prompt may abbreviate the home directory as \"~\"; that is not a path, use the home ssh_info reports.");
    }
    return lines.join("\n");
  }

  registerTools(ctx) {
    // Tool bodies live in src/tools/*; each register function binds this
    // service instance via closure (defineTool invokes execute as a bare
    // function, so the tools reach service methods through this argument).
    registerSshSessionTools(ctx, this);
    registerSftpTools(ctx, this);
    const groups = this.configuredToolGroups();
    if (groups.tunnelTools) registerTunnelTools(ctx, this);
    registerBatchTools(ctx, this);
    if (groups.logTools) registerSessionLogTools(ctx, this);
    if (groups.statusTools) registerStatusTools(ctx, this);
    this.registeredToolGroups = groups;
  }
}
