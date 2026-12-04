import assert from "node:assert/strict";
import { test } from "node:test";
import { withPublicEgress, PUBLIC_EGRESS_COMMAND } from "../../../src/host/service/public-egress.js";
import { networkTransportId } from "../../../src/host/service/network-transport.js";
import { detectPublicEgressRequestSchema, detectPublicEgressResultSchema } from "../../../src/rpc/schemas/monitor.js";
import { registerStatusTools } from "../../../src/host/tools/status.js";

function fixture(respond) {
  const calls = [];
  const connection = { client: {}, dead: false };
  const connectionId = "c1";
  const connections = new Map([[connectionId, connection]]);
  class FakeHost {
    connections = connections;
    resolveConnection(id) {
      assert.equal(id, connectionId);
      const selected = connections.get(id);
      return selected ? { ok: true, connectionId: id, connection: selected } : { ok: false, error: { code: "no-connection", message: "Closed" } };
    }
    collectExecOutput(...args) {
      calls.push(args);
      return respond(...args);
    }
  }
  const service = new (withPublicEgress(FakeHost))();
  const request = { connectionId, networkTransportId: networkTransportId(connection.client) };
  return { service, request, connection, calls };
}

test("egress reads the fixed HTTPS endpoint with no redirects or user command input", async () => {
  const { service, request, calls, connection } = fixture(() => ({ stdout: " 2606:4700::1111\n200", exitCode: 0 }));
  assert.ok(detectPublicEgressRequestSchema.safeParse(request).success);
  assert.equal(detectPublicEgressRequestSchema.safeParse({ ...request, url: "https://example.org" }).success, false);
  const result = detectPublicEgressResultSchema.parse(await service.detectPublicEgress(request));
  assert.equal(result.ok, true);
  assert.equal(result.value.address, "2606:4700::1111");
  assert.equal(result.value.family, 6);
  assert.equal(result.value.networkTransportId, request.networkTransportId);
  assert.deepEqual(calls[0], [connection.client, PUBLIC_EGRESS_COMMAND, 4000, 132]);
  assert.match(PUBLIC_EGRESS_COMMAND, /^curl -q /);
  assert.match(PUBLIC_EGRESS_COMMAND, /--proto =https /);
  assert.match(PUBLIC_EGRESS_COMMAND, /--url https:\/\/api64\.ipify\.org\/$/);
  assert.doesNotMatch(PUBLIC_EGRESS_COMMAND, /(?:--location| -L\b|--insecure)/);
});

test("invalid bodies, redirects, timeouts and missing curl have separate outcomes", async () => {
  for (const [exec, code] of [
    [{ stdout: "10.0.0.1\n200", exitCode: 0 }, "egress-invalid"],
    [{ stdout: "2001:db8::1\n200", exitCode: 0 }, "egress-invalid"],
    [{ stdout: "8.8.8.8\n<script>\n200", exitCode: 0 }, "egress-invalid"],
    [{ stdout: "8.8.8.8\n302", exitCode: 0 }, "egress-failed"],
    [{ stdout: "8.8.8.8\n200", exitCode: 0, truncated: true }, "egress-failed"],
    [{ exitCode: 127 }, "egress-unavailable"],
    [{ timedOut: true }, "egress-timeout"],
  ]) {
    const { service, request } = fixture(() => exec);
    assert.equal((await service.detectPublicEgress(request)).error.code, code);
  }
});

test("reconnects reject old request tokens and discard in-flight responses", async () => {
  let finish;
  const { service, request, connection, calls } = fixture(() => new Promise((resolve) => { finish = resolve; }));
  assert.equal((await service.detectPublicEgress({})).error.code, "invalid-request");
  const first = service.detectPublicEgress(request);
  const second = service.detectPublicEgress(request);
  assert.equal(calls.length, 1);
  connection.client = {};
  assert.equal((await service.detectPublicEgress(request)).error.code, "connection-lost");
  finish({ stdout: "8.8.8.8\n200", exitCode: 0 });
  assert.deepEqual((await Promise.all([first, second])).map((item) => item.error.code), ["connection-lost", "connection-lost"]);
  assert.equal(calls.length, 1);
});

test("ssh_status omits panel network addresses without mutating the cached sample", async () => {
  const cached = { host: { hostname: "box" }, network: [], networkAddresses: { addresses: ["192.168.1.2"] }, networkTransportId: "panel" };
  let registered;
  registerStatusTools({ tools: { register(tool) { registered = tool; } } }, {
    systemStats: () => ({ ok: true, value: cached }),
    resolveConnection: () => ({ ok: true, connectionId: "c1" }),
    cachedIdentity: () => ({ user: "operator" })
  });
  assert.ok(registered);
  const result = await registered.execute({}, {});
  assert.equal(Object.hasOwn(result, "networkAddresses"), false);
  assert.equal(Object.hasOwn(result, "networkTransportId"), false);
  assert.equal(result.host.user, "operator");
  assert.equal(cached.host.user, undefined);
  assert.ok(cached.networkAddresses);
});
