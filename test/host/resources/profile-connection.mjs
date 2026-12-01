import assert from "node:assert/strict";
import test from "node:test";
import SshPanelService from "../../../src/index.js";
import { findReusableProfileConnection } from "../../../src/host/resources/profile-connection.js";

const profileId = "00000000-0000-4000-8000-000000000001";
const jumpId = "00000000-0000-4000-8000-000000000002";
const app = { name: "app", host: "app.test", username: "deploy", authKind: "password" };
const bastion = { name: "jump", host: "jump.test", username: "ops", authKind: "password" };
const inlineHop = { host: "edge.test", username: "ops", port: 2222, hostKeyMode: "verify" };

test("compare the saved endpoint, forwarding and ordered effective jump routes", () => {
  const profile = { ...app, proxyJump: [{ profileId: jumpId }, inlineHop] };
  const rows = new Map([[profileId, profile], [jumpId, bastion]]);
  const live = { ...app, profileId, port: 22, hostKeyMode: "accept-new", proxyJump: [bastion, inlineHop] };
  const select = (...candidates) => findReusableProfileConnection(candidates, profileId, rows);
  assert.equal(select(live), live);
  for (const change of [
    { host: "elsewhere.test" }, { port: 222 }, { username: "ops" }, { hostKeyMode: "verify" },
    { connectConfig: { agentForward: true } }, { profileId: jumpId }, { closing: true },
    { dead: true }, { connecting: true }, { ephemeralProfileRoute: true },
    { proxyJump: [] }, { proxyJump: [inlineHop, bastion] },
    { proxyJump: [bastion, { ...inlineHop, hostKeyMode: "off" }] }
  ]) {
    const stale = { ...live, ...change };
    assert.equal(select(stale), null);
    assert.equal(select(stale, live), live);
  }
  for (const change of [{ host: "new.test" }, { port: 2200 }, { username: "new" }, { hostKeyMode: "verify" }]) {
    rows.set(jumpId, { ...bastion, ...change });
    assert.equal(select(live), null);
  }
  rows.delete(jumpId);
  assert.equal(select(live), null);
});

test("saved RPC and agent reuse only the current route and preserve prior terminals", async () => {
  const service = Object.create(SshPanelService.prototype);
  service.profileTable = new Map([[profileId, { ...app, proxyJump: [{ profileId: jumpId }] }], [jumpId, bastion]]);
  service.connections = new Map();
  service.sessions = new Map();
  service.agentAutoConnect = true;
  service.resolveCredentialAuth = async () => ({ kind: "password", password: "fixture" });
  service.connectClient = async (connection) => { connection.dead = false; return { ok: true }; };
  service.openSession = async ({ connectionId, sessionId }) => {
    const id = `pty-${connectionId}`;
    service.sessions.set(id, { connectionId, ownerSessionId: sessionId, exited: null, stream: {} });
    service.connections.get(connectionId).sessions.add(id);
    return { ok: true, value: { sessionId: id } };
  };
  const connect = async (extra = {}) => {
    const result = await service.profileConnect({ profileId, reuseExisting: true, ...extra });
    assert.equal(result.ok, true, result.error?.message);
    return result.value.connectionId;
  };
  const overridden = await connect({ proxyJumpProfileIds: [jumpId] });
  const original = await connect();
  assert.notEqual(original, overridden, "even an equivalent one-off route stays private");
  assert.equal(await connect(), original);
  const direct = await connect({ proxyJumpProfileIds: [] });
  assert.notEqual(direct, original);
  assert.equal(service.connections.get(direct).proxyJump.length, 0);
  await service.openSession({ connectionId: original, sessionId: "operator" });
  service.profileTable.set(jumpId, { ...bastion, host: "replacement.test" });
  const agent = await service.agentConnectProfile({ resource: "app", sessionId: "chat" });
  assert.equal(agent.ok, true, agent.error?.message);
  assert.equal(agent.value.reused, false);
  assert.equal(service.connections.get(agent.value.connectionId).proxyJump[0].host, "replacement.test");
  assert.equal((await service.agentConnectProfile({ resource: "app", sessionId: "chat" })).value.reused, true);
  assert.equal(service.sessions.has(`pty-${original}`), true);
  service.profileTable.set(profileId, { ...app, host: "another.test" });
  service.connectClient = async (connection) => {
    service.profileTable.set(profileId, { ...app, host: "edited-during-handshake.test" });
    connection.dead = false;
    return { ok: true };
  };
  const before = [...service.connections.keys()];
  const raced = await service.agentConnectProfile({ resource: "app", sessionId: "chat" });
  assert.equal(raced.error.code, "profile-route-changed");
  assert.deepEqual([...service.connections.keys()], before);
  assert.equal(service.activeConnectionFor("chat"), agent.value.connectionId);
  service.profileTable.set(profileId, { ...app, host: "operator-choice.test" });
  assert.equal((await service.profileConnect({ profileId })).error.code, "profile-route-changed");
  assert.deepEqual([...service.connections.keys()], before);
  service.profileTable.set(profileId, { ...app, proxyJump: [{ profileId: jumpId }] });
  service.openSession = async () => {
    service.profileTable.set(profileId, { ...app, host: "edited-during-pty.test" });
    return { ok: true, value: { sessionId: "late-pty" } };
  };
  const closed = [];
  service.closeSession = async ({ sessionId }) => { closed.push(sessionId); };
  const afterPty = await service.agentConnectProfile({ resource: "app", sessionId: "second-chat" });
  assert.equal(afterPty.error.code, "profile-route-changed");
  assert.deepEqual(closed, ["late-pty"]);
  assert.equal(service.sessions.has(`pty-${original}`), true);
});
