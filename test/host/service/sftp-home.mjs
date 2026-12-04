/**
 * sftpHome answers "where does the file pane open".
 *
 * SFTP has no shell expansion, so "~" is not a path the protocol understands:
 * the host resolves `realpath(".")` and the client navigates to the absolute
 * answer. The refusals matter as much as the success — a relative, empty or
 * drive-absolute answer would make the pane render a tree rooted at a path the
 * POSIX breadcrumb math cannot walk, and a refusal is what keeps the old "/"
 * start instead.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import SshPanelService from "../../../src/index.js";

function fixture(client) {
  const service = Object.create(SshPanelService.prototype);
  service.config = {};
  const connection = { id: "c1", client, sftp: null, sessions: new Set(), hops: [] };
  service.resolveConnection = () => ({ ok: true, connection });
  service.closeConnectionTunnels = () => {};
  service.scheduleReconnect = () => {};
  service.log = () => {};
  return { service, connection };
}

function makeSftp(realpath) {
  return Object.assign(new EventEmitter(), { realpath });
}

function serviceWith(realpath) {
  return fixture({ sftp(callback) { callback(null, makeSftp(realpath)); } }).service;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// ── the server's own answer is the home ────────────────────────────────────
{
  const asked = [];
  const service = serviceWith((path, callback) => { asked.push(path); callback(null, "/home/ops"); });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, true, result.error?.message);
  assert.deepEqual(result.value, { path: "/home/ops" });
  assert.deepEqual(asked, ["."], "the home is the session's realpath('.'), not a guessed /home/<user>");
}

// ── a trailing slash is the same directory, so it is normalized away ───────
{
  const service = serviceWith((path, callback) => callback(null, "/home/ops/"));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.value.path, "/home/ops", "the pane compares this string to its crumbs");
}

// ── a server that will not answer keeps the pane at "/" ────────────────────
{
  const service = serviceWith((path, callback) => callback(new Error("Failure")));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "sftp-home-failed");
  assert.match(result.error.message, /Failure/, "the server's own reason survives");
}

// ── only an absolute POSIX path is usable by the pane's path math ──────────
for (const [answer, why] of [
  ["relative/home", "a relative path cannot be crumbed or joined"],
  ["", "an empty answer is not a directory"],
  ["C:/Users/ops", "a Windows drive path has no POSIX ancestors"]
]) {
  const service = serviceWith((path, callback) => callback(null, answer));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false, `refused: ${why}`);
  assert.equal(result.error.code, "sftp-home-failed");
}

// ── a dead subsystem keeps its own code, so the client can downgrade to SCP
{
  const service = Object.create(SshPanelService.prototype);
  service.resolveConnection = () => ({ ok: true, connection: { id: "c1" } });
  service.requireSftp = async () => ({ ok: false, error: { code: "sftp-failed", message: "could not open SFTP subsystem" } });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "sftp-failed", "the client downgrades on exactly this code");
}

// ── a vanished connection is reported, not turned into a home ──────────────
{
  const service = Object.create(SshPanelService.prototype);
  service.resolveConnection = () => ({ ok: false, error: { code: "connection-lost", message: "gone" } });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-lost");
}

test("pane and agent share one REALPATH and cache only the normalized success", async () => {
  let opens = 0;
  const requests = [];
  const wrapper = makeSftp((path, callback) => requests.push({ path, callback }));
  const { service, connection } = fixture({ sftp(callback) { opens += 1; callback(null, wrapper); } });
  const pane = service.sftpHome({ connectionId: "c1" });
  const agent = service.remoteHomeFor(connection);
  await tick();
  assert.equal(opens, 1);
  assert.deepEqual(requests.map(({ path }) => path), ["."]);
  requests[0].callback(null, "/home/ops///");
  assert.deepEqual(await pane, { ok: true, value: { path: "/home/ops" } });
  assert.equal(await agent, "/home/ops");
  assert.deepEqual(await service.sftpHome({ connectionId: "c1" }), await pane);
  assert.equal(await service.remoteHomeFor(connection), "/home/ops");
  assert.equal(requests.length, 1);
});

test("a failed or malformed home lookup is retried on the same wrapper", async () => {
  let requests = 0;
  const { service, connection } = fixture({ sftp(callback) {
    callback(null, makeSftp((_path, done) => {
      requests += 1;
      if (requests === 1) done(new Error("Failure"));
      else done(null, requests === 2 ? "relative" : "///");
    }));
  } });
  assert.equal((await service.sftpHome({ connectionId: "c1" })).error.code, "sftp-home-failed");
  assert.equal(await service.remoteHomeFor(connection), null);
  assert.deepEqual(await service.sftpHome({ connectionId: "c1" }), { ok: true, value: { path: "/" } });
  assert.equal(requests, 3);
});

test("a timed-out REALPATH reply cannot replace a later successful lookup", async () => {
  const requests = [];
  const service = serviceWith((_path, callback) => requests.push(callback));
  service.config.sftpOperationTimeoutMs = 5;
  const timedOut = await service.sftpHome({ connectionId: "c1" });
  assert.match(timedOut.error.message, /timed out/);
  service.config.sftpOperationTimeoutMs = 1000;
  const fresh = service.sftpHome({ connectionId: "c1" });
  await tick();
  requests[1](null, "/fresh");
  assert.equal((await fresh).value.path, "/fresh");
  requests[0](null, "/stale");
  assert.equal((await service.sftpHome({ connectionId: "c1" })).value.path, "/fresh");
});

for (const loss of ["wrapper", "transport"]) {
  test(`late REALPATH and SFTP events cannot poison a replacement after ${loss} loss`, async () => {
    let staleReply;
    let freshReads = 0;
    const older = makeSftp((_path, callback) => { staleReply = callback; });
    const newer = makeSftp((_path, callback) => { freshReads += 1; callback(null, "/new"); });
    const wrappers = [older, newer];
    const client = { sftp(callback) { callback(null, wrappers.shift()); } };
    const { service, connection } = fixture(client);
    const stale = service.sftpHome({ connectionId: "c1" });
    await tick();
    if (loss === "wrapper") {
      older.emit("end");
    } else {
      service.handleTransportLoss(connection, client, null);
      connection.client = { ...client };
      connection.dead = false;
    }
    assert.equal(await service.remoteHomeFor(connection), "/new");
    staleReply(null, "/old");
    older.emit("close");
    older.emit("error", new Error("late wrapper error"));
    older.emit("error", new Error("repeated wrapper error"));
    assert.equal((await stale).error.code, "connection-lost");
    assert.equal(await service.remoteHomeFor(connection), "/new");
    assert.equal(freshReads, 1);
  });
}

test("a wrapper that closes in the ready callback is never reused", async () => {
  let opens = 0;
  const first = new EventEmitter();
  const replacement = makeSftp((_path, callback) => callback(null, "/new"));
  const { service, connection } = fixture({ sftp(callback) {
    opens += 1;
    if (opens > 1) { callback(null, replacement); return; }
    callback(null, first);
    first.emit("close");
    first.emit("error", new Error("late error"));
  } });
  const closed = await service.requireSftp(connection);
  assert.equal(closed.error.code, "sftp-failed");
  assert.equal(connection.sftp, null);
  assert.equal(await service.remoteHomeFor(connection), "/new");
  assert.equal(opens, 2);
});

test("late subsystem open cannot replace the new transport’s channel", async () => {
  let staleOpen;
  const oldClient = { sftp(callback) { staleOpen = callback; } };
  const { service, connection } = fixture(oldClient);
  const stale = service.requireSftp(connection);
  await tick();
  service.handleTransportLoss(connection, oldClient, null);
  const newer = makeSftp((_path, callback) => callback(null, "/new"));
  connection.client = { sftp(callback) { callback(null, newer); } };
  connection.dead = false;
  assert.equal((await service.requireSftp(connection)).sftp, newer);
  let closed = 0;
  const older = Object.assign(new EventEmitter(), { end() { closed += 1; } });
  staleOpen(null, older);
  assert.equal((await stale).error.code, "connection-lost");
  assert.equal(connection.sftp, newer);
  assert.equal(closed, 1);
});
