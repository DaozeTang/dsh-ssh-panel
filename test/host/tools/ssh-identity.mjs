/**
 * The model-facing half of the identity work: what the ssh_* tools say about
 * the remote session, and that they say nothing when the server could not
 * answer.
 *
 * The render strings are the contract here — the model reads them, not the
 * JSON — so each case pins the exact line shape: a connect result names the
 * account/home/distro, a mismatch is shouted, a listing that has not probed
 * admits it, and an unanswerable device stays silent instead of printing
 * "undefined".
 */
import assert from "node:assert/strict";
import SshPanelService from "../../../src/index.js";

const IDENTITY = {
  probe: "ok",
  user: "ops",
  uid: 1000,
  gid: 1000,
  groups: ["ops", "sudo"],
  home: "/home/ops",
  startDir: "/home/ops",
  shell: "/bin/bash",
  loginShell: "bash",
  hostname: "web-prod-03",
  sysname: "Linux",
  kernel: "6.1.0-18-amd64",
  arch: "x86_64",
  os: "Debian GNU/Linux 12 (bookworm)",
  container: null,
  execPath: "/usr/local/bin:/usr/bin:/bin",
  privilege: null,
  loginMismatch: false
};

function serviceWith(overrides = {}) {
  const service = Object.create(SshPanelService.prototype);
  service.terminalOwner = () => null;
  Object.assign(service, overrides);
  const tools = [];
  service.registerTools({ tools: { register(tool) { tools.push(tool); } } });
  return { service, tools, tool: (name) => tools.find((entry) => entry.name === name) };
}

const { tool } = serviceWith();
const connect = tool("ssh_connect");
const connectProfile = tool("ssh_connect_profile");
const list = tool("ssh_list");
const info = tool("ssh_info");
assert.ok(info, "ssh_info is registered: the model needs an on-demand answer, not only a connect-time one");

const render = (definition, args, value) => definition.output.render(args, value)[0].text;

// ── a connect result names the account, home and machine ───────────────────
{
  const text = render(connect, { username: "ops", host: "192.0.2.10" }, { connectionId: "c1", remote: IDENTITY });
  assert.match(text, /^Connected ops@192\.0\.2\.10/);
  assert.match(text, /Remote session: ops \(uid 1000, gid 1000\) · home \/home\/ops · \/bin\/bash · Debian GNU\/Linux 12 \(bookworm\)/);
  assert.match(text, /Linux 6\.1\.0-18-amd64 x86_64/);
  assert.doesNotMatch(text, /⚠️/, "the account we asked for is the account we got");
}

// ── a host that could not answer adds no line at all ───────────────────────
assert.doesNotMatch(render(connect, { username: "ops", host: "h" }, { connectionId: "c1" }), /Remote session/);
assert.doesNotMatch(render(connectProfile, { resource: "dev" }, { connectionId: "c1", name: "dev", host: "h", port: 22, username: "ops", profileId: "p", reused: false, terminalOpened: false }), /Remote session/);

// ── ForceCommand / bastion: the granted account is shouted, not buried ─────
{
  const granted = { ...IDENTITY, user: "root", uid: 0, home: "/root", startDir: "/root", loginMismatch: true, privilege: "root" };
  const text = render(connect, { username: "ops", host: "192.0.2.10" }, { connectionId: "c1", remote: granted });
  assert.match(text, /⚠️ The server logged this session in as root, not ops - every ssh_exec command runs as root\./);
}

// ── the listing shows identity, and admits when it has none ────────────────
{
  const value = {
    activeConnectionId: "c1",
    connections: [
      { connectionId: "c1", name: "dev", host: "192.0.2.10", port: 22, username: "ops", connected: true, sessions: [], terminals: [], remote: { user: "ops", home: "/home/ops", os: "Debian GNU/Linux 12 (bookworm)" } },
      { connectionId: "c2", name: "old", host: "192.0.2.11", port: 22, username: "ops", connected: true, sessions: [], terminals: [] }
    ]
  };
  const text = render(list, {}, value);
  assert.match(text, /\* dev: ops@192\.0\.2\.10:22 — ops, home \/home\/ops, Debian GNU\/Linux 12 \(bookworm\)/);
  assert.match(text, /- old: ops@192\.0\.2\.11:22 — identity not probed yet/, "an unprobed connection says so instead of implying the username is the account");
}

// ── ssh_info: the on-demand answer, and the honest refusal ─────────────────
{
  const text = render(info, {}, { connectionId: "c1", name: "dev", host: "192.0.2.10", port: 22, username: "ops", remote: IDENTITY });
  assert.match(text, /^Connection: dev \(ops@192\.0\.2\.10:22\)/);
  assert.match(text, /Remote session: ops \(uid 1000, gid 1000\)/);
  assert.match(text, /groups: ops, sudo/);
  assert.match(text, /commands start in: \/home\/ops/);
  assert.match(text, /PATH \(ssh_exec\): \/usr\/local\/bin:\/usr\/bin:\/bin/);
  assert.doesNotMatch(text, /container:/, "no container is not a container named null");
  const unavailable = render(info, {}, { connectionId: "c9", host: "vrp", port: 22, username: "admin" });
  assert.match(unavailable, /Remote identity is unavailable on this host/);
  assert.match(unavailable, /network-CLI device or a Windows default shell/);
}

// ── ssh_info probes on demand, and only refreshes when asked ───────────────
{
  const calls = [];
  const { tool: t } = serviceWith({
    resolveConnection: () => ({ ok: true, connectionId: "c1", connection: { id: "c1", host: "192.0.2.10", port: 22, username: "ops", name: "dev" } }),
    touchAgentTarget: async () => ({ ok: true, value: {} }),
    probeIdentity: async (request) => { calls.push(request); return { ok: true, value: IDENTITY }; },
    probePrivilege: async () => ({ ok: true, value: "sudo-nopasswd" })
  });
  const infoTool = t("ssh_info");
  const value = await infoTool.execute({}, {});
  assert.deepEqual(calls, [{ connectionId: "c1", refresh: false }], "a plain call uses the cache-or-probe path");
  assert.equal(value.remote, IDENTITY);
  assert.equal(value.privilege, undefined, "sudo is never tested unless asked");
  const refreshed = await infoTool.execute({ refresh: true, probe_privilege: true }, {});
  assert.deepEqual(calls.at(-1), { connectionId: "c1", refresh: true });
  assert.equal(refreshed.privilege, "sudo-nopasswd");
}

// ── ssh_exec forwards login:true; the default stays a non-login shell ──────
{
  const seen = [];
  const { tool: t } = serviceWith({
    touchAgentTarget: async () => ({ ok: true, value: { connectionId: "c1" } }),
    executeCommand: async (request) => { seen.push(request); return { ok: true, value: { connectionId: "c1", host: "h", exitCode: 0, stdout: "", stderr: "", cwd: "/home/ops", cwdSource: "terminal", loginShellApplied: request.login === true, commandId: "x", startedAt: "x", finishedAt: "x", durationMs: 1, truncated: false, timedOut: false, redacted: false } }; }
  });
  const execTool = t("ssh_exec");
  await execTool.execute({ command: "which python" }, {});
  assert.equal(seen.at(-1).login, false, "plain exec keeps the non-login shell");
  const loginRun = await execTool.execute({ command: "which python", login: true }, {});
  assert.equal(seen.at(-1).login, true);
  assert.equal(loginRun.loginShellApplied, true);
}

// ── ssh_list attaches only what is already cached ─────────────────────────
{
  const { service, tool: t } = serviceWith({
    activeConnectionId: "c1",
    connections: new Map([
      ["c1", { name: "dev", host: "h", port: 22, username: "ops", transportGeneration: "generation-1", sessions: new Set() }],
      ["c2", { name: "other", host: "h2", port: 22, username: "ops", transportGeneration: "generation-2", sessions: new Set() }]
    ]),
    cachedIdentity: (connectionId) => (connectionId === "c1" ? IDENTITY : { probe: "unsupported" })
  });
  assert.equal((await service.list()).value.connections[0].transportGeneration, "generation-1");
  const value = await t("ssh_list").execute({}, {});
  assert.equal(Object.hasOwn(value.connections[0], "transportGeneration"), false, "panel cache key stays out of strict tool output");
  assert.deepEqual(value.connections[0].remote, { user: "ops", home: "/home/ops", os: IDENTITY.os });
  assert.equal(value.connections[1].remote, undefined, "a device that cannot answer carries no remote block");
}

// ── the shell-announced cwd is offered when the shell reports one ──────────
{
  const text = render(info, {}, { connectionId: "c1", host: "h", port: 22, username: "ops", remote: IDENTITY, terminalCwd: "/srv/app" });
  assert.match(text, /panel terminal is in: \/srv\/app \(announced by the shell itself; ssh_exec still starts where its \/proc resolver says\)/);
  const withPath = render(info, {}, { connectionId: "c1", host: "h", port: 22, username: "ops", remote: IDENTITY, loginPath: "/home/ops/.local/bin:/usr/bin:/bin" });
  assert.match(withPath, /PATH \(login shell\): \/home\/ops\/\.local\/bin:\/usr\/bin:\/bin \(differs - use this one to ask whether a tool exists in the operator's terminal\)/,
    "the two PATHs are compared, not blended");
  const samePath = render(info, {}, { connectionId: "c1", host: "h", port: 22, username: "ops", remote: { ...IDENTITY, execPath: "/home/ops/.local/bin:/usr/bin:/bin" }, loginPath: "/home/ops/.local/bin:/usr/bin:/bin" });
  assert.doesNotMatch(samePath, /differs/, "no divergence claim when the paths agree");
}

// ── a terminal shell running as root is called out in the listing ──────────
{
  const value = {
    activeConnectionId: "c1",
    connections: [{
      connectionId: "c1", name: "dev", host: "h", port: 22, username: "ops", connected: true, sessions: [],
      terminals: [{ sessionId: "s1", ownerSessionId: "o", openedBy: "agent", alive: true, mine: true, shellUid: 0 }],
      remote: { user: "ops", home: "/home/ops", os: "Debian GNU/Linux 12 (bookworm)" }
    }]
  };
  assert.match(render(list, {}, value), /\(its shell runs as root; ssh_exec does not\)/,
    "sudo -i in the panel is a second identity, and the model must see it");
  const asRoot = { ...value, connections: [{ ...value.connections[0], remote: { user: "root", home: "/root", os: value.connections[0].remote.os } }] };
  assert.doesNotMatch(render(list, {}, asRoot), /shell runs as root/, "no warning when both are root");
}

console.log("ssh identity tools: connect, list, info and exec-login contract passed");