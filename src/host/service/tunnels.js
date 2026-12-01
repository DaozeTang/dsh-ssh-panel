/**
 * Local, remote and dynamic SOCKS5 port forwarding.
 */
import net from "node:net";
import { randomUUID } from "node:crypto";
import { attachSocks5, SOCKS_HANDSHAKE_TIMEOUT_MS } from "../tunnels/socks5.js";
import { fail } from "../../rpc/envelope.js";

/**
 * A TCP port usable by forwardIn/forwardOut/net.connect: 0 means "let the OS
 * pick" for a listen port. Anything else (absent, a string, negative, 70000)
 * has to be refused before it reaches net.connect, whose ERR_SOCKET_BAD_PORT /
 * ERR_MISSING_ARGS would be thrown from inside ssh2's event dispatch.
 */
function isPortNumber(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535;
}

/**
 * The address a local listener actually binds.
 *
 * An absent value, an empty string and whitespace all mean "not given" — and
 * an empty string is NOT the same as 127.0.0.1: `net.Server#listen(port, "")`
 * binds the wildcard address, so a caller (or model) that sends
 * `bind_addr: ""` would turn a loopback forward into a listener on every
 * interface. The exposure gate cannot catch that either, because it judges the
 * request before this layer sees it. Normalizing HERE — the last point before
 * `listen()` — is what makes the gate's "empty means loopback" reading true.
 *
 * @param {unknown} value - requested bind address.
 * @returns {string} a non-empty address safe to pass to listen().
 */
export function normalizeBindAddress(value) {
  const text = value === undefined || value === null ? "" : String(value).trim();
  return text === "" ? "127.0.0.1" : text;
}

function currentClient(conn, client) {
  return !conn.dead && !conn.closing && conn.client === client;
}

function ownStream(tunnel, stream) {
  tunnel.streams.add(stream);
  stream.once("close", () => tunnel.streams.delete(stream));
}

function destroyStream(stream) {
  // ssh2 channels send a protocol close, which can throw after transport loss.
  try { stream?.destroy(); } catch {}
}

function closeListener(tunnel) {
  tunnel.active = false;
  const closed = new Promise((resolve) => tunnel.server.close(resolve));
  for (const stream of tunnel.streams ?? []) destroyStream(stream);
  return closed;
}

// Capture the transport before listen(). A reconnect reuses the connection record.
async function startListener(conn, tunnel, serveSocket) {
  const { client, bindAddr, bindPort } = tunnel;
  const usable = () => tunnel.active && currentClient(conn, client);
  const dynamic = tunnel.kind === "dynamic";
  const srcAddr = dynamic ? "127.0.0.1" : bindAddr;
  const srcPort = dynamic ? 0 : bindPort;
  tunnel.streams = new Set();
  function forwardOut(socket, host, port, callback) {
    if (!usable() || socket.destroyed) { socket.destroy(); return; }
    try {
      client.forwardOut(srcAddr, srcPort, host, port, (error, channel) => {
        if (!usable() || socket.destroyed) {
          destroyStream(channel);
          socket.destroy();
          return;
        }
        if (error || !channel) {
          destroyStream(channel);
          callback(error ?? new Error("forwardOut returned no channel"));
          return;
        }
        ownStream(tunnel, channel);
        callback(null, channel);
      });
    } catch (error) {
      callback(error);
    }
  }
  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (!usable()) { socket.destroy(); return; }
    ownStream(tunnel, socket);
    serveSocket(socket, (host, port, callback) => forwardOut(socket, host, port, callback));
  });
  tunnel.server = server;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindAddr, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  server.on("error", () => {});
  if (!usable()) {
    await closeListener(tunnel);
    return { ok: false, error: fail("connection-lost", `connection "${conn.id}" went down while starting the ${tunnel.kind} forward`) };
  }
  tunnel.bindPort = server.address().port;
  conn.tunnels.set(tunnel.id, tunnel);
  const value = { tunnelId: tunnel.id, kind: tunnel.kind, bindAddr, bindPort: tunnel.bindPort };
  if (!dynamic) Object.assign(value, { remoteHost: tunnel.remoteHost, remotePort: tunnel.remotePort });
  return { ok: true, value };
}

function releaseRemote(client, address, port, done = () => {}) {
  try { client.unforwardIn(address, port, done); } catch { done(); }
}

function stopRemote(tunnel, client) {
  client.removeListener("tcp connection", tunnel.bridgeInfo.bridge);
  return new Promise((resolve) => {
    // A failed transport may never acknowledge cancellation.
    const timer = setTimeout(resolve, 1000);
    timer.unref?.();
    releaseRemote(client, tunnel.bindAddr, tunnel.bindPort, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export const withTunnels = (Base) => class extends Base {
  // ── Port forwarding (tunnels) ──────────────────────────────────────────────

  /**
   * Start a local port forward: the DSH host listens on bindAddr:bindPort and
   * forwards connections through the SSH connection to remoteHost:remotePort
   * (ssh2 Client.forwardOut semantics). Returns the assigned local endpoint.
   */
  async tunnelStartLocal(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = normalizeBindAddress(request.bindAddr);
    const bindPort = request.bindPort ?? 0;
    // The target is validated BEFORE the listener exists, for the same reason
    // the remote forward validates its own: a missing host or an out-of-range
    // port made net.connect/forwardOut throw once per accepted connection,
    // inside the accept callback, while the call had already reported success.
    // The tunnel then looked started and silently failed every connection,
    // with no error anywhere the operator could see.
    if (!isPortNumber(bindPort)) {
      return { ok: false, error: fail("tunnel-invalid-listen-port", `local listen port must be an integer between 0 and 65535, got ${JSON.stringify(request.bindPort ?? null)}`) };
    }
    const targetHost = typeof request.remoteHost === "string" ? request.remoteHost.trim() : "";
    if (targetHost.length === 0) {
      return { ok: false, error: fail("tunnel-invalid-target", "local forward needs a remote_host: the server-side host every accepted connection is forwarded to") };
    }
    const targetPort = request.remotePort;
    if (!isPortNumber(targetPort) || targetPort === 0) {
      return { ok: false, error: fail("tunnel-invalid-target", `local forward needs a remote_port between 1 and 65535, got ${JSON.stringify(targetPort ?? null)}`) };
    }
    const tunnel = { id: tunnelId, kind: "local", active: true, client: conn.client, bindAddr, bindPort, remoteHost: targetHost, remotePort: targetPort };
    try {
      return await startListener(conn, tunnel, (socket, forwardOut) => {
        forwardOut(targetHost, targetPort, (error, channel) => {
          if (error) { socket.destroy(); return; }
          channel.on("error", () => socket.destroy());
          socket.on("error", () => destroyStream(channel));
          socket.once("close", () => destroyStream(channel));
          socket.pipe(channel).pipe(socket);
        });
      });
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", `local ${bindAddr}:${bindPort} -> ${targetHost}:${targetPort}: ${error.message}`) };
    }
  }

  /**
   * Start a remote port forward: the server listens on remoteHost:remotePort
   * and every connection is forwarded back through the SSH connection to
   * targetHost:targetPort on the DSH host (ssh2 Client.forwardIn). The
   * returned bindAddr/bindPort are the endpoint the server actually bound,
   * which differs from the request when it asked for port 0. Requires the
   * server's sshd to allow remote forwards (AllowTcpForwarding); typically
   * needs root or a GatewayPorts-capable sshd.
   */
  async tunnelStartRemote(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    // remoteHost/remotePort are the endpoint the SERVER listens on (the ssh -R
    // "bind" side) and targetHost/targetPort are the local target. bindAddr/
    // bindPort are accepted only as a fallback for older callers.
    const listenAddr = normalizeBindAddress(request.remoteHost ?? request.bindAddr);
    const listenPort = request.remotePort ?? request.bindPort ?? 0;
    // Both ports are validated HERE, before forwardIn opens anything: the
    // bridge runs inside ssh2's own 'tcp connection' dispatch, where a throw
    // from net.connect (ERR_MISSING_ARGS for an absent port,
    // ERR_SOCKET_BAD_PORT for an out-of-range one) escapes the EventEmitter
    // and takes the host down. The tool schema does not make target_port
    // required, so "remote forward with no target" is an ordinary mistake, not
    // a hostile one — it must cost this call, never the process (#review P0-3).
    if (!isPortNumber(listenPort)) {
      return { ok: false, error: fail("tunnel-invalid-listen-port", `remote listen port must be an integer between 0 and 65535, got ${JSON.stringify(request.remotePort ?? request.bindPort ?? null)}`) };
    }
    const targetHost = request.targetHost === undefined || request.targetHost === null
      ? "127.0.0.1"
      : String(request.targetHost).trim();
    if (targetHost.length === 0) {
      return { ok: false, error: fail("tunnel-invalid-target", "remote forward needs a target_host: the local host the server's connections are forwarded to (default 127.0.0.1)") };
    }
    const targetPort = request.targetPort;
    if (!isPortNumber(targetPort) || targetPort === 0) {
      return { ok: false, error: fail("tunnel-invalid-target", `remote forward needs a target_port between 1 and 65535 (the local service the server's connections are forwarded to), got ${JSON.stringify(targetPort ?? null)}`) };
    }
    const client = conn.client;
    const lost = () => fail("connection-lost", `connection "${conn.id}" went down while starting the remote forward`);
    if (!currentClient(conn, client)) return { ok: false, error: lost() };
    const pending = conn.pendingRemoteForwards ??= new Set();
    let cancel, assignedPort, bridge;
    try {
      await new Promise((resolve, reject) => {
        cancel = () => reject(new Error("connection closed"));
        pending.add(cancel);
        client.forwardIn(listenAddr, listenPort, (error, port) => {
          if (error) { reject(error); return; }
          const boundPort = isPortNumber(port) && port > 0 ? port : listenPort;
          if (boundPort === 0) {
            reject(new Error(`the server did not report an assigned listen port for ${listenAddr}:${listenPort}`));
            return;
          }
          if (!pending.has(cancel)) {
            // Disconnect already settled the call. This late success still owns a port.
            releaseRemote(client, listenAddr, boundPort);
            return;
          }
          assignedPort = boundPort;
          resolve();
        });
      });
      if (!pending.has(cancel) || !currentClient(conn, client)) throw new Error("connection closed");
      // Bridge every accepted remote connection to the local target.
      bridge = (info, accept) => {
        // ssh2 emits 'tcp connection' from its own packet dispatch, so nothing
        // thrown here is caught anywhere: one bad event would end the process.
        // The body therefore never lets an exception out, and a failed bridge
        // costs exactly the one forwarded channel.
        let stream;
        try {
          // sshd reports the address the client connected to, not the wildcard
          // the forward was bound to; match a wildcard bind by port only.
          const addressMatches = listenAddr === "0.0.0.0" || listenAddr === "::" || info?.destIP === listenAddr;
          if (!currentClient(conn, client) || !addressMatches || info?.destPort !== assignedPort) return;
          stream = accept();
          const socket = net.connect(targetPort, targetHost);
          socket.on("error", () => stream.destroy());
          stream.on("error", () => socket.destroy());
          stream.pipe(socket).pipe(stream);
        } catch {
          try { stream?.destroy?.(); } catch {}
        }
      };
      client.prependListener("tcp connection", bridge);
      const bridgeInfo = { kind: "remote", bindAddr: listenAddr, bindPort: assignedPort, bridge };
      conn.tunnels.set(tunnelId, {
        id: tunnelId,
        kind: "remote",
        bindAddr: listenAddr,
        bindPort: assignedPort,
        remoteHost: listenAddr,
        remotePort: assignedPort,
        targetHost,
        targetPort,
        active: true,
        client,
        bridgeInfo
      });
      return {
        ok: true,
        value: {
          tunnelId,
          kind: "remote",
          bindAddr: listenAddr,
          bindPort: assignedPort,
          remoteHost: listenAddr,
          remotePort: assignedPort,
          targetHost,
          targetPort
        }
      };
    } catch (error) {
      if (bridge) {
        try { client.removeListener("tcp connection", bridge); } catch {}
      }
      if (assignedPort !== undefined) releaseRemote(client, listenAddr, assignedPort);
      if (!currentClient(conn, client) || !pending.has(cancel)) return { ok: false, error: lost() };
      return { ok: false, error: fail("tunnel-start-failed", `remote ${listenAddr}:${listenPort}: ${error.message}`) };
    } finally {
      pending.delete(cancel);
    }
  }

  /**
   * Dynamic SOCKS5 forwarding (the `ssh -D` equivalent): one local listener
   * whose clients choose the destination per connection; each chosen address
   * is opened as a fresh channel on the SSH connection, so the client reaches
   * whatever that server can reach.
   */
  async tunnelStartDynamic(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    if (!(await this.ensureAlive(conn))) {
      return { ok: false, error: fail("connection-lost", `connection "${conn.id}" is down and could not be re-established`) };
    }
    const tunnelId = `tun-${randomUUID().slice(0, 8)}`;
    const bindAddr = normalizeBindAddress(request.bindAddr);
    const bindPort = request.bindPort ?? 0;
    const tunnel = { id: tunnelId, kind: "dynamic", active: true, client: conn.client, bindAddr, bindPort, connections: 0 };
    try {
      return await startListener(conn, tunnel, (socket, forwardOut) => {
        tunnel.connections += 1;
        attachSocks5(socket, {
          handshakeTimeoutMs: this.config?.socksHandshakeTimeoutMs ?? SOCKS_HANDSHAKE_TIMEOUT_MS,
          forwardOut,
          onClose: () => { tunnel.connections -= 1; }
        });
      });
    } catch (error) {
      return { ok: false, error: fail("tunnel-start-failed", error.message) };
    }
  }

  async tunnelStop(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const conn = selected.connection;
    const tunnel = conn.tunnels.get(request.tunnelId);
    if (tunnel === void 0) return { ok: false, error: fail("no-tunnel", `tunnel "${request.tunnelId}" does not exist on this connection`) };
    try {
      if (!tunnel.stopping) {
        tunnel.active = false;
        tunnel.stopping = tunnel.server ? closeListener(tunnel) : stopRemote(tunnel, tunnel.client ?? conn.client);
      }
      await tunnel.stopping;
      if (conn.tunnels.get(tunnel.id) === tunnel) conn.tunnels.delete(tunnel.id);
      return { ok: true, value: { tunnelId: request.tunnelId, stopped: true } };
    } catch (error) {
      return { ok: false, error: fail("tunnel-stop-failed", error.message) };
    }
  }

  /** Retire forward requests and listeners before disconnect or reconnect. */
  closeConnectionTunnels(conn) {
    for (const cancel of conn.pendingRemoteForwards ?? []) cancel();
    conn.pendingRemoteForwards?.clear();
    for (const tunnel of conn.tunnels.values()) {
      tunnel.active = false;
      if (tunnel.stopping) continue;
      if (tunnel.server) {
        void closeListener(tunnel).catch(() => {});
      } else if (tunnel.bridgeInfo?.bridge) {
        // The server releases the bind with its SSH transport.
        try { (tunnel.client ?? conn.client).removeListener("tcp connection", tunnel.bridgeInfo.bridge); } catch {}
      }
    }
    conn.tunnels.clear();
  }

  /** List tunnels on a connection. */
  async tunnelList(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const tunnels = [...selected.connection.tunnels.values()].map((t) => {
      const entry = {
        tunnelId: t.id,
        kind: t.kind,
        bindAddr: t.bindAddr,
        bindPort: t.bindPort,
        active: t.active
      };
      // A dynamic (SOCKS5) forward has no remote endpoint; emitting the keys
      // with `undefined` is what the tool's output validator chokes on.
      if (t.remoteHost !== undefined) entry.remoteHost = t.remoteHost;
      if (t.remotePort !== undefined) entry.remotePort = t.remotePort;
      if (t.targetHost !== undefined) entry.targetHost = t.targetHost;
      if (t.targetPort !== undefined) entry.targetPort = t.targetPort;
      if (t.connections !== undefined) entry.connections = t.connections;
      return entry;
    });
    return { ok: true, value: { tunnels } };
  }
};
