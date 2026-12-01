/**
 * The connection's identity cache: one probe, honest degradation, and a
 * verified cwd when the panel terminal cannot be followed.
 *
 * These are the three properties the model depends on. A second probe per
 * command would be a silent round trip on every exec; a probe that retries
 * forever would talk to a network device once a minute; and a cwd that stays
 * null would hand the model a command with no location — the exact gap that
 * made it sweep the server first.
 */
import assert from "node:assert/strict";
import SshPanelService from "../../../src/index.js";
import { EXEC_CWD_MARKER } from "../../../src/host/exec/cwd.js";
import { IDENTITY_END, IDENTITY_MARKER } from "../../../src/host/exec/identity.js";

const IDENTITY = {
  probe: "ok", user: "ops", uid: 1000, gid: 1000, groups: ["ops"],
  home: "/home/ops", startDir: "/srv/app", shell: "/bin/bash", loginShell: "bash",
  hostname: "web-prod-03", sysname: "Linux", kernel: "6.1.0", arch: "x86_64",
  os: "Debian GNU/Linux 12 (bookworm)", container: null, execPath: "/usr/bin:/bin",
  privilege: null, loginMismatch: false
};

const probeOutput = `${IDENTITY_MARKER}\nuser=ops\nuid=1000\nuid=1000\nshell=/bin/bash\nhome=/home/ops\nstart=/srv/app\n${IDENTITY_END}\n`;

function service() {
  const svc = Object.create(SshPanelService.prototype);
  svc.config = { maxBufferBytes: 1024 * 1024 };
  svc.connections = new Map();
  svc.sessions = new Map();
  svc.log = () => {};
  svc.scheduleReconnect = () => {};
  svc.ensureAlive = async () => true;
  return svc;
}

function liveConnection(extra = {}) {
  return { id: "c1", client: {}, sessions: new Set(), tunnels: new Map(), hops: [], username: "ops", execStalled: false, ...extra };
}

// ── one probe serves every later call, concurrent callers included ─────────
{
  const svc = service();
  const conn = liveConnection();
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => { probes += 1; return { timedOut: false, stdout: probeOutput, exitCode: 0 }; };
  const [first, second] = await Promise.all([svc.resolveRemoteIdentity(conn), svc.resolveRemoteIdentity(conn)]);
  assert.equal(probes, 1, "two simultaneous callers share one exec channel");
  assert.equal(first.user, "ops");
  assert.equal(first, second, "both callers receive the same record");
  assert.equal(conn.loginShell, "bash", "the shell family still travels with the identity");
  await svc.resolveRemoteIdentity(conn);
  assert.equal(probes, 1, "the cached identity never touches the wire again");
  assert.deepEqual(svc.cachedIdentity(undefined), first, "the sync accessor answers from the cache");
  assert.equal(await svc.resolveLoginShell(conn), "bash");
  assert.equal(probes, 1, "asking for the login shell does not re-probe");
}

// ── a silent channel is retried later, never cached as an identity ─────────
{
  const svc = service();
  const conn = liveConnection();
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => { probes += 1; return { timedOut: true, stdout: "", exitCode: null }; };
  assert.equal(await svc.resolveRemoteIdentity(conn), null);
  assert.equal(conn.execStalled, true, "the network-device signature is preserved");
  assert.equal(conn.identity, undefined, "a timeout is not an identity");
  assert.ok(conn.identityRetryAt > Date.now(), "the probe backs off instead of dialing every command");
  assert.equal(await svc.resolveRemoteIdentity(conn), null);
  assert.equal(probes, 1, "inside the backoff window the answer is local");
  // A retry after the window, with a healthy answer, recovers both facts.
  conn.identityRetryAt = 0;
  svc.collectExecOutput = async () => { probes += 1; return { timedOut: false, stdout: probeOutput, exitCode: 0 }; };
  const recovered = await svc.resolveRemoteIdentity(conn);
  assert.equal(recovered.user, "ops");
  assert.equal(conn.execStalled, false, "a healthy probe clears the stall");
  assert.equal(conn.identityRetryAt, undefined);
}

// ── a device that answers with garbage is remembered as unsupported ────────
{
  const svc = service();
  const conn = liveConnection();
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => { probes += 1; return { timedOut: false, stdout: "display clock\n<SW1>\n", exitCode: 0 }; };
  const identity = await svc.resolveRemoteIdentity(conn);
  assert.equal(identity.probe, "unsupported");
  assert.equal(conn.loginShell, null, "no POSIX shell was proven");
  await svc.resolveRemoteIdentity(conn);
  assert.equal(probes, 1, "the device is not asked again");
}

// ── refresh re-probes on purpose; transport loss forgets the answer ────────
{
  const svc = service();
  const conn = liveConnection({ identity: IDENTITY });
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => { probes += 1; return { timedOut: false, stdout: probeOutput, exitCode: 0 }; };
  const fresh = await svc.probeIdentity({ connectionId: "c1", refresh: true });
  assert.equal(fresh.ok, true);
  assert.equal(probes, 1, "refresh discards the cache and asks again");
  assert.ok(fresh.value.user);
  // A new transport is a new session: the identity must not outlive it.
  const lost = liveConnection({ identity: IDENTITY, loginShell: "bash", dead: false, closing: false });
  lost.client = {};
  svc.connections.set("c2", lost);
  svc.handleTransportLoss(lost, lost.client, null);
  assert.equal(lost.identity, undefined, "the next exec describes the reconnected session, not the old one");
  assert.equal(lost.loginShell, undefined);
  assert.equal(lost.execStalled, false);
}

// ── a failed cwd resolution reports the exact login home, not "unknown" ────
{
  const svc = service();
  const conn = liveConnection({ identity: IDENTITY, loginShell: "bash" });
  svc.connections.set("c1", conn);
  svc.ownerTerminalFor = () => undefined;
  let sent = "";
  svc.collectExecOutput = async (_client, command) => {
    sent = command;
    // The resolver ran but found no usable interactive shell: marker, no cwd.
    return { exitCode: 0, stdout: `${EXEC_CWD_MARKER}\nout\n`, stderr: "", truncated: false, timedOut: false };
  };
  const result = await svc.runPreparedExec("c1", "pwd", "pwd", false, 1000, null);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.value.cwd, "/srv/app", "the exec channel starts in startDir, so report it");
  assert.equal(result.value.cwdSource, "login-home");
  assert.equal(result.value.loginShellApplied, false, "plain exec is a non-login shell");
  // The login option wraps the command for profile PATH parity.
  const login = await svc.runPreparedExec("c1", "which python", "which python", false, 1000, null, { login: true });
  assert.equal(login.value.loginShellApplied, true);
  assert.match(sent, /-lc /, "the command rides through $SHELL -lc");
}

// ── the login shell's PATH is a separate, cached question ──────────────────
{
  const svc = service();
  const conn = liveConnection({ identity: IDENTITY, loginShell: "bash" });
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => {
    probes += 1;
    return { timedOut: false, stdout: "/home/ops/.local/bin:/usr/bin:/bin\n", exitCode: 0 };
  };
  const first = await svc.probeLoginPath({ connectionId: "c1" });
  assert.equal(first.value, "/home/ops/.local/bin:/usr/bin:/bin");
  await svc.probeLoginPath({ connectionId: "c1" });
  assert.equal(probes, 1, "the login PATH is cached on the connection");
  await svc.probeLoginPath({ connectionId: "c1", refresh: true });
  assert.equal(probes, 2, "a refresh asks again");
}
{
  const svc = service();
  const conn = liveConnection({ loginShell: "fish" });
  svc.connections.set("c1", conn);
  let probes = 0;
  svc.collectExecOutput = async () => { probes += 1; return { stdout: "", exitCode: 0 }; };
  const result = await svc.probeLoginPath({ connectionId: "c1" });
  assert.equal(result.value, null);
  assert.equal(probes, 0, "fish keeps PATH as a list: asking would report a path that is not one");
}

console.log("identity probe: single-flight, backoff, unsupported device, refresh, transport loss, cwd fallback, login PATH: passed");