import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";
import SshPanelService from "../../../src/index.js";

const loopback = "127.0.0.1";
const localRequest = { connectionId: "c", remoteHost: loopback, remotePort: 443 };
const remoteRequest = { connectionId: "c", remoteHost: loopback, remotePort: 0, targetPort: 443 };
const socksRequest = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x01, 0xbb]);

class Client extends EventEmitter {
  ports = new Set();
  releases = [];
  forwardIn(_addr, port, callback) {
    const assigned = port || 40001;
    if (this.ports.has(assigned)) return callback(new Error("address already in use"));
    this.ports.add(assigned);
    callback(null, assigned);
  }
  unforwardIn(addr, port, callback) {
    this.releases.push([addr, port]);
    this.ports.delete(port);
    callback();
  }
  forwardOut(_addr, _port, _host, _target, callback) { this.emit("open", callback); }
  end() {}
}

function harness(t) {
  const client = new Client();
  const conn = { id: "c", client, tunnels: new Map(), sessions: new Set(), hops: [], reconnectTimer: null };
  const service = Object.create(SshPanelService.prototype);
  service.connections = new Map([[conn.id, conn]]);
  service.resolveConnection = () => ({ ok: true, connection: conn });
  service.scheduleReconnect = () => {};
  service.forgetActiveConnection = () => {};
  t.after(() => service.closeConnectionTunnels(conn));
  return { conn, client, service };
}

test("refused remote bind preserves the existing forward; setup failure releases its own assigned port", async (t) => {
  const { service, client, conn } = harness(t);
  const first = await service.tunnelStartRemote({ ...remoteRequest, remotePort: 41111 });
  assert.equal(first.ok, true);
  const refused = await service.tunnelStartRemote({ ...remoteRequest, remotePort: 41111 });
  assert.equal(refused.error.code, "tunnel-start-failed");
  assert.deepEqual(client.releases, []);
  assert.equal(client.ports.has(41111), true);
  const originalBridge = conn.tunnels.get(first.value.tunnelId).bridgeInfo.bridge;
  const prepend = client.prependListener;
  client.prependListener = function (...args) {
    prepend.apply(this, args);
    throw new Error("bridge setup failed");
  };
  const failedSetup = await service.tunnelStartRemote(remoteRequest);
  assert.equal(failedSetup.error.code, "tunnel-start-failed");
  assert.deepEqual(client.releases, [[loopback, 40001]]);
  assert.deepEqual([...client.ports], [41111]);
  assert.deepEqual(client.listeners("tcp connection"), [originalBridge]);
  assert.deepEqual([...conn.tunnels.keys()], [first.value.tunnelId]);
});

for (const when of ["before", "after"]) {
  test(`remote bind acknowledged ${when} transport loss rolls back on the original client`, { timeout: 3000 }, async (t) => {
    const { service, client, conn } = harness(t);
    let acknowledge;
    const binding = new Promise((ready) => {
      client.forwardIn = (_addr, _port, cb) => {
        acknowledge = () => { client.ports.add(40001); cb(null, 40001); };
        ready();
      };
    });
    const starting = service.tunnelStartRemote(remoteRequest);
    await binding;
    if (when === "before") acknowledge();
    service.handleTransportLoss(conn, client, null);
    const replacement = new Client();
    conn.client = replacement;
    conn.dead = false;
    const second = await service.tunnelStartRemote(remoteRequest);
    assert.equal(second.ok, true);
    assert.equal((await starting).error.code, "connection-lost");
    if (when === "after") acknowledge();
    assert.deepEqual(client.releases, [[loopback, 40001]]);
    assert.equal(client.listenerCount("tcp connection"), 0);
    assert.deepEqual(replacement.releases, []);
    assert.deepEqual([...replacement.ports], [40001]);
    assert.equal(replacement.listenerCount("tcp connection"), 1);
    assert.deepEqual([...conn.tunnels.keys()], [second.value.tunnelId]);
  });
}

async function connect(t, port) {
  const socket = net.connect(port, loopback);
  t.after(() => socket.destroy());
  await once(socket, "connect");
  return socket;
}

async function open(t, tunnel, client) {
  const opening = once(client, "open");
  const socket = await connect(t, tunnel.bindPort);
  if (tunnel.kind === "dynamic") {
    const method = once(socket, "data");
    socket.write(Buffer.from([5, 1, 0]));
    assert.deepEqual((await method)[0], Buffer.from([5, 0]));
    socket.write(socksRequest);
  }
  const [complete] = await opening;
  return { socket, complete };
}

async function establish(t, tunnel, client) {
  const { socket, complete } = await open(t, tunnel, client);
  const reply = tunnel.kind === "dynamic" ? once(socket, "data") : null;
  const channel = new PassThrough();
  complete(null, channel);
  if (reply) assert.deepEqual((await reply)[0], Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  return { socket, channel };
}

async function assertEcho(socket) {
  const received = once(socket, "data");
  socket.write("still connected");
  assert.equal((await received)[0].toString(), "still connected");
}

for (const kind of ["local", "dynamic"]) {
  const method = kind === "local" ? "tunnelStartLocal" : "tunnelStartDynamic";
  test(`${kind} Stop closes established and pending connections and preserves the other tunnel`, { timeout: 3000 }, async (t) => {
    const { service, conn, client } = harness(t);
    const { value: target } = await service[method](localRequest);
    const { value: sibling } = await service.tunnelStartLocal(localRequest);
    const first = await establish(t, target, client);
    const other = await establish(t, sibling, client);
    await assertEcho(first.socket);
    const pending = await open(t, target, client);
    const clients = [first.socket, pending.socket];
    if (kind === "dynamic") {
      const accepted = once(conn.tunnels.get(target.tunnelId).server, "connection");
      clients.push(await connect(t, target.bindPort));
      await accepted;
    }
    const closed = clients.map((socket) => { socket.resume(); return once(socket, "close"); });
    const stopped = await service.tunnelStop({ connectionId: "c", tunnelId: target.tunnelId });
    assert.equal(stopped.ok, true);
    assert.equal(first.channel.destroyed, true);
    await Promise.all(closed);
    const late = new PassThrough();
    pending.complete(null, late);
    assert.equal(late.destroyed, true);
    assert.equal(other.channel.destroyed, false);
    await assertEcho(other.socket);
    assert.deepEqual([...conn.tunnels.keys()], [sibling.tunnelId]);
  });

  test(`${kind} listen completion on a replaced transport cannot register a tunnel`, async (t) => {
    const { service, conn } = harness(t);
    const start = service[method](localRequest);
    await Promise.resolve(); // let ensureAlive resolve and listen() start
    conn.client = new Client();
    assert.equal((await start).error.code, "connection-lost");
    assert.equal(conn.tunnels.size, 0);
  });
}

test("disconnect closes live SOCKS channels and discards pending local opens", { timeout: 3000 }, async (t) => {
  const { service, conn, client } = harness(t);
  const { value: dynamic } = await service.tunnelStartDynamic(localRequest);
  const { value: local } = await service.tunnelStartLocal(localRequest);
  const first = await establish(t, dynamic, client);
  const second = await open(t, local, client);
  second.socket.resume();
  const closed = Promise.all([once(first.socket, "close"), once(second.socket, "close")]);
  assert.equal((await service.disconnect({ connectionId: "c" })).ok, true);
  assert.equal(conn.tunnels.size, 0);
  assert.equal(first.channel.destroyed, true);
  const late = new PassThrough();
  second.complete(null, late);
  assert.equal(late.destroyed, true);
  await closed;
});
