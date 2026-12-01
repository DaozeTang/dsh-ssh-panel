/**
 * The pane's view of its own terminal, and the RPC shapes that carry the
 * conversation id.
 *
 * The host resolves ownership; the browser must still pick the right terminal
 * and must never render another conversation's shell by accident ("the first
 * session on this connection" is exactly what it used to do).
 */
import assert from "node:assert/strict";
import { hasOwnTerminal, resolvePaneTerminal } from "../../../src/client/state/session-terminals.js";
import { connectionListSnapshot, refreshConnections, subscribeConnectionList } from "../../../src/client/state/store.js";
import { SshPanelApi } from "../../../src/client/core/api.js";

const connection = (terminals, sessions = terminals.map((terminal) => terminal.sessionId)) => ({
  connectionId: "c1",
  host: "192.0.2.10",
  port: 22,
  username: "root",
  connected: true,
  sessions,
  terminals
});

// ── my terminal, when I have one ────────────────────────────────────────────
{
  const info = connection([
    { sessionId: "s1", ownerSessionId: "conv-a", openedBy: "panel", alive: true, mine: true },
    { sessionId: "s2", ownerSessionId: "conv-b", openedBy: "agent", alive: true, mine: false }
  ]);
  const view = resolvePaneTerminal(info, "conv-a");
  assert.equal(view.sessionId, "s1");
  assert.equal(view.total, 2);
  assert.deepEqual(view.others.map((terminal) => terminal.sessionId), ["s2"]);
  assert.equal(hasOwnTerminal(info, "conv-a"), true);
}

// ── another conversation's terminal is counted, never shown ─────────────────
{
  const info = connection([
    { sessionId: "s2", ownerSessionId: "conv-b", openedBy: "panel", alive: true, mine: false }
  ]);
  const view = resolvePaneTerminal(info, "conv-a");
  assert.equal(view.sessionId, null, "the pane must not fall back to somebody else's shell");
  assert.equal(view.total, 1);
  assert.equal(view.others.length, 1);
  assert.equal(hasOwnTerminal(info, "conv-a"), false);
}

// ── dead terminals do not count as "mine" ──────────────────────────────────
{
  const info = connection([
    { sessionId: "s1", ownerSessionId: "conv-a", openedBy: "panel", alive: false, mine: true },
    { sessionId: "s2", ownerSessionId: "conv-b", openedBy: "panel", alive: true, mine: false }
  ]);
  const view = resolvePaneTerminal(info, "conv-a");
  assert.equal(view.sessionId, null);
  assert.equal(view.total, 1, "an exited shell is not offered as a live terminal");
  assert.equal(view.others.length, 1);
}

// ── an older host has no terminals array: its first session is "the terminal" ─
{
  const legacy = { connectionId: "c1", host: "h", port: 22, username: "u", connected: true, sessions: ["s9"] };
  assert.equal(resolvePaneTerminal(legacy, "conv-a").sessionId, "s9");
  assert.equal(hasOwnTerminal(legacy, "conv-a"), true);
  assert.equal(resolvePaneTerminal({ ...legacy, sessions: [] }, "conv-a").sessionId, null);
  assert.deepEqual(resolvePaneTerminal(undefined, "conv-a"), { sessionId: null, own: null, owned: [], others: [], total: 0 });
}

// ── the host's mine flag is trusted; ownerSessionId is the fallback ─────────
{
  const withoutFlag = connection([{ sessionId: "s1", ownerSessionId: "conv-a", openedBy: "panel", alive: true }]);
  assert.equal(resolvePaneTerminal(withoutFlag, "conv-a").sessionId, "s1");
  assert.equal(resolvePaneTerminal(withoutFlag, "conv-b").sessionId, null);
}

// Opening a second shell never replaces the first one. Explicit picks survive
// a refreshed list; a dead/foreign pick is resolved back to a live local PTY.
{
  const human = { sessionId: "human", ownerSessionId: "A", openedBy: "panel", alive: true };
  const agent = { sessionId: "agent", ownerSessionId: "A", openedBy: "agent", alive: true };
  const foreign = { ...agent, sessionId: "foreign", ownerSessionId: "B", mine: true };
  assert.equal(resolvePaneTerminal(connection([human]), "A").sessionId, "human");
  const current = connection([human, agent, foreign]);
  assert.deepEqual(resolvePaneTerminal(current, "A").owned.map((term) => term.sessionId), ["human", "agent"]);
  assert.equal(resolvePaneTerminal(current, "A").sessionId, "human");
  assert.equal(resolvePaneTerminal(current, "A", "agent").sessionId, "agent");
  assert.equal(resolvePaneTerminal(current, "A", "foreign").sessionId, "human");
  assert.equal(resolvePaneTerminal(connection([human, { ...agent, alive: false }]), "A", "agent").sessionId, "human");
}

// A contradictory mine flag must never select a foreign or unclaimed PTY.
{
  for (const ownerSessionId of ["conv-b", null]) {
    const info = connection([{ sessionId: "foreign", ownerSessionId, mine: true }]);
    assert.equal(resolvePaneTerminal(info, "conv-a").sessionId, null);
  }
}

// Interleave requests across conversations, within a conversation and across its final unmount.
{
  const replies = [];
  const api = { list: (owner) => new Promise((resolve, reject) => replies.push({ owner, resolve, reject })) };
  const subscribe = (owner) => subscribeConnectionList(owner, () => {});
  const listing = (id) => ({ connections: [connection([{ sessionId: id, ownerSessionId: id, mine: true }])], activeConnectionId: id });
  const leaveA = subscribe("a");
  const leaveB = subscribe("b");
  const oldA = refreshConnections(api, "a");
  const freshA = refreshConnections(api, "a");
  const b = refreshConnections(api, "b");
  assert.deepEqual(replies.map((reply) => reply.owner), ["a", "a", "b"]);
  replies[2].resolve(listing("b"));
  await b;
  replies[1].resolve(listing("a"));
  await freshA;
  replies[0].reject(new Error("stale"));
  await oldA;
  for (const owner of ["a", "b"]) {
    const state = connectionListSnapshot(owner);
    assert.equal(state.activeConnectionId, owner);
    assert.equal(state.error, null);
    assert.equal(resolvePaneTerminal(state.connections[0], owner).sessionId, owner);
  }
  const abandoned = refreshConnections(api, "a");
  leaveA();
  const returnA = subscribe("a");
  replies[3].resolve(listing("gone"));
  await abandoned;
  assert.equal(connectionListSnapshot("a").loaded, false);
  const failed = refreshConnections(api, "a");
  replies[4].reject(new Error("offline"));
  await failed;
  assert.match(connectionListSnapshot("a").error, /offline/);
  assert.equal(connectionListSnapshot("b").error, null);
  const retried = refreshConnections(api, "a");
  replies[5].resolve(listing("a"));
  await retried;
  assert.equal(connectionListSnapshot("a").error, null);
  returnA();
  leaveB();
}

// ── SshPanelApi: the conversation id rides on the request ────────────────────
{
  const calls = [];
  const api = new SshPanelApi(() => ({
    list: async (request) => { calls.push(["list", request]); return { ok: true, value: { ok: true, value: { connections: [], activeConnectionId: null } } }; },
    closeOwnerTab: async (request) => { calls.push(["closeOwnerTab", request]); return { ok: true, value: { ok: true, value: { closed: 1, disconnected: false } } }; },
    openSession: async (request) => { calls.push(["openSession", request]); return { ok: true, value: { ok: true, value: { sessionId: "s1", connectionId: "c1", cols: 100, rows: 30, alive: true, ownerSessionId: "conv-a", reused: false } } }; },
    selectConnection: async (request) => { calls.push(["selectConnection", request]); return { ok: true, value: { ok: true, value: { activeConnectionId: "c1" } } }; },
    execPolicyGet: async (request) => { calls.push(["execPolicyGet", request]); return { ok: true, value: { ok: true, value: { effective: "standard", source: "global", allow: [], global: { policy: "standard", allow: [] }, profileOverride: null } } }; },
    execPolicySet: async (request) => { calls.push(["execPolicySet", request]); return { ok: true, value: { ok: true, value: { effective: request.policy, source: "session", allow: [], global: { policy: "standard", allow: [] }, profileOverride: null } } }; }
  }));

  await api.list();
  await api.list("conv-a");
  await api.closeOwnerTab("c1", "conv-a");
  await api.openSession("c1", 100, 30, { sessionId: "conv-a", adopt: true, openedBy: "panel" });
  await api.openSession("c1", 100, 30);
  await api.selectConnection("c1", "conv-a");
  await api.execPolicyGet("c1", "conv-a");
  await api.execPolicySet("c1", "allowAll", "conv-a");

  assert.deepEqual(calls, [
    ["list", {}],
    ["list", { sessionId: "conv-a" }],
    ["closeOwnerTab", { connectionId: "c1", sessionId: "conv-a" }],
    ["openSession", { connectionId: "c1", cols: 100, rows: 30, sessionId: "conv-a", openedBy: "panel", adopt: true }],
    ["openSession", { connectionId: "c1", cols: 100, rows: 30 }],
    ["selectConnection", { connectionId: "c1", sessionId: "conv-a" }],
    ["execPolicyGet", { connectionId: "c1", sessionId: "conv-a" }],
    ["execPolicySet", { connectionId: "c1", policy: "allowAll", sessionId: "conv-a" }]
  ]);
}

console.log("pane terminals: own/others selection, legacy host fallback, RPC session scoping: passed");
