/** Exercise the split monitor at the ssh2 boundary, with no live server. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import SshPanelService from "../../../src/index.js";
import { registerStatusTools, renderStatusText } from "../../../src/host/tools/status.js";

const sections = ["base", "identity", "gpu", "processes", "disks", "diskIo", "addresses"];
const request = { connectionId: "c1" };
const refresh = { ...request, refresh: true };

function payload(kind, ...lines) {
  return [`#probe-${kind}`, ...lines, "#end", ""].join("\n");
}

function baseText(step = 0) {
  const busy = 500 + step * 200;
  const idle = 9000 + step * 250;
  return payload(
    "base", "#platform", "sysname=Linux",
    "#cpu", `cpu ${busy} 0 ${busy} ${idle} 0 0 0 0`,
    "#mem", "MemTotal: 1000 kB", "MemAvailable: 500 kB",
    "#load", "0.10 0.20 0.30 2/120 900",
    "#uptime", "3600",
    "#net", `  eth0: ${1000 + step * 2000} 0 0 0 0 0 0 0 ${2000 + step * 2000} 0 0 0 0 0 0 0`
  );
}

function addressText(address) {
  return payload("addresses", "#addressesjson", JSON.stringify([{ ifname: "eth0", addr_info: [
    { family: "inet", local: address, prefixlen: 24 }
  ] }]), "#addressesjsonok");
}

function healthy(section, step) {
  switch (section) {
    case "base": return baseText(step);
    case "identity": return payload("identity", "#meta", "sysname=Linux", "kernel=6.8.0-45-generic", "arch=x86_64", "host=box", "cores=8");
    case "gpu": return payload("gpu", "#gpu", "0, Test GPU, 16, 200, 8000, 42, 40");
    case "processes": return payload("processes", "#procs", "  1 10.0 1.0 init");
    case "disks": return payload("disks", "#df", "Filesystem 1024-blocks Used Available Capacity Mounted on", "/dev/sda1 100000 40000 60000 40% /");
    case "diskIo": return payload("diskIo", "#diskstats", `8 0 sda 1000 0 ${2000 + step * 200} 10 20 0 ${300 + step * 10} 5 0 0 0`);
    case "addresses": return addressText("10.20.30.40");
    default: throw new Error("Unknown probe section: " + section);
  }
}

/**
 * The responder can hold a channel open, or withhold the open callback.
 * Only the test advances such a call; never simulate a fault with a long timer.
 */
function fakeClient(respond = () => {}) {
  const calls = [];
  const active = new Set();
  const peak = { base: 0, optional: 0, total: 0 };
  const forSection = (section) => calls.filter((call) => call.section === section);
  return {
    calls, forSection, peak,
    exec(command, options, callback) {
      const marker = /^sh -c 'echo "#probe-([a-z]+)"\r?\n/i.exec(command);
      assert.ok(marker, "each command starts with its fixed probe marker");
      const section = sections.find((key) => key.toLowerCase() === marker[1].toLowerCase());
      assert.ok(section, "known probe marker: " + marker[1]);
      assert.equal(options.pty, false, "a probe is a data channel, not a shell");
      assert.doesNotMatch(command, /api64[.]ipify[.]org/, "routine sampling never calls the public egress service");
      const step = forSection(section).length;
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      const call = {
        section, step, command, stream,
        open() { callback(null, stream); },
        data(text) { stream.emit("data", Buffer.from(text)); },
        close(code = 0) { active.delete(call); stream.emit("close", code); },
        error() { stream.emit("error", new Error("lost stream")); },
        refuse() { active.delete(call); callback(new Error("channel open failed")); },
        finish(text = healthy(section, step)) { call.data(text); call.close(); }
      };
      stream.close = () => { active.delete(call); stream.closed = true; };
      stream.destroy = () => { active.delete(call); stream.destroyed = true; };
      calls.push(call);
      active.add(call);
      const base = [...active].filter((item) => item.section === "base").length;
      peak.base = Math.max(peak.base, base);
      peak.optional = Math.max(peak.optional, active.size - base);
      peak.total = Math.max(peak.total, active.size);
      const mode = respond(call);
      if (mode === "withhold-open") return;
      if (mode === "refuse") { call.refuse(); return; }
      call.open();
      if (mode === "hold") return;
      // As in ssh2, listeners can be installed after its open callback.
      setImmediate().then(() => {
        if (typeof mode === "function") mode(call);
        else call.finish();
      });
    }
  };
}

function serviceWith(client, connectionPatch = {}) {
  const service = Object.create(SshPanelService.prototype);
  service.config = { maxCommandOutputBytes: 64 * 1024 };
  service.agentAutoConnect = false;
  service.log = () => {};
  service.connections = new Map([["c1", {
    id: "c1", host: "10.0.0.5", port: 22, username: "root", client, dead: false, closing: false,
    ...connectionPatch
  }]]);
  return service;
}

function clockFor(t, timers = false) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  if (timers) t.mock.timers.enable({ apis: ["setTimeout"] });
  return {
    advance(ms) { now += ms; if (timers) t.mock.timers.tick(ms); },
    advanceTo(iso) {
      const ms = Date.parse(iso) - now;
      assert.ok(ms > 0, "a retry time is in the future: " + iso);
      this.advance(ms + 1);
    }
  };
}

async function until(predicate, message) {
  for (let turn = 0; turn < 50; turn += 1) {
    const found = predicate();
    if (found) return found;
    await setImmediate();
  }
  assert.fail(message);
}

// Observe publication independently of the slow channel closing or timing out.
async function promptly(promise, message) {
  const observed = { done: false };
  promise.then((value) => Object.assign(observed, { value, done: true }));
  await until(() => observed.done, message);
  return observed.value;
}

function valueOf(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}

function assertSection(value, name, state) {
  const section = value.sections[name];
  assert.equal(section.state, state, name);
  if (state === "fresh" || state === "stale") {
    assert.equal(typeof section.sampledAt, "string", name);
    assert.equal(new Date(section.sampledAt).toISOString(), section.sampledAt, name);
  }
  return section;
}

async function waitForPart(service, name, key, expected) {
  for (let turn = 0; turn < 40; turn += 1) {
    const value = valueOf(await service.systemStats(request));
    if (value.sections[name][key] === expected) return value;
    await setImmediate();
  }
  assert.fail(`${name}.${key} never became ${expected}`);
}

const waitForSection = (service, name, state) => waitForPart(service, name, "state", state);
const waitForReason = (service, name, reason) => waitForPart(service, name, "reason", reason);

test("base publishes immediately, caches for one second and computes rates independently", async (t) => {
  const clock = clockFor(t);
  const client = fakeClient();
  const service = serviceWith(client);
  const first = valueOf(await service.systemStats()); // omitted request works at the Remote marker
  assert.equal(first.supported, true);
  assert.equal(first.platform, "linux");
  assert.equal(first.warmingUp, true);
  assert.equal(first.freshness, "partial");
  assert.deepEqual(Object.keys(first.sections).sort(), sections.toSorted());
  assertSection(first, "base", "fresh");
  assertSection(first, "disks", "pending");
  assert.equal(first.sections.disks.sampledAt, null);
  assert.equal(first.memory.totalBytes, 1024000);
  const [{ command }] = client.forSection("base");
  assert.doesNotMatch(command, /nvidia-smi|#(?:df|procs|addressesjson|diskstats|meta)\b/, "slow scripts never run in base");
  assert.match(command, /#end\b/);

  // Regular cached polls can see completed optionals without a base exec.
  const complete = await waitForSection(service, "disks", "fresh");
  for (const name of sections) assertSection(complete, name, "fresh");
  assert.equal(complete.freshness, "live");
  assert.equal(complete.host.hostname, "box");
  assert.equal(complete.disks[0].mount, "/");
  assert.equal(complete.processes.top[0].name, "init");
  assert.equal(complete.gpu[0].name, "Test GPU");
  assert.equal(complete.sampledAt, first.sampledAt);
  assert.equal(client.forSection("base").length, 1);
  clock.advance(2000);
  const second = valueOf(await service.systemStats(request));
  assert.equal(second.cpu.usagePercent, 61.5, "400 busy and 250 idle jiffies");
  assert.equal(second.network[0].rxBytesPerSec, 1000);
  assert.equal(second.sections.disks.sampledAt, complete.sections.disks.sampledAt);
  assert.equal(second.sections.addresses.sampledAt, complete.sections.addresses.sampledAt);
  assert.equal(client.forSection("disks").length, 1);
  assert.equal(client.forSection("addresses").length, 1);
  assert.equal(client.forSection("identity").length, 1);

  valueOf(await service.systemStats(refresh));
  assert.equal(client.forSection("base").length, 3, "manual refresh bypasses short base cache");
});

for (const stuckSection of ["gpu", "disks"]) {
  test(`prolonged ${stuckSection} leaves base live and optional work single-flight and finite`, async (t) => {
    const clock = clockFor(t, true);
    const client = fakeClient((call) => call.section === stuckSection && call.step === 0 ? "hold" : undefined);
    const service = serviceWith(client);
    service.config.monitorOptionalTimeoutMs = 10000;
    const first = valueOf(await promptly(service.systemStats(request), "optional work blocked the initial base"));
    const stuck = await until(() => client.forSection(stuckSection)[0], `no ${stuckSection} probe`);
    assertSection(first, stuckSection, "pending");

    for (let tick = 1; tick <= 3; tick += 1) {
      clock.advance(2000);
      const results = await promptly(Promise.all(Array.from({ length: 12 }, (_, index) =>
        service.systemStats(index % 2 === 0 ? request : refresh))), "overlapping refreshes waited on optional work");
      for (const result of results) {
        const value = valueOf(result);
        assertSection(value, "base", "fresh");
        assertSection(value, stuckSection, "pending");
        assert.equal(value.freshness, "partial");
        assert.equal(value.cpu.usagePercent, 61.5);
        assert.equal(value.network[0].rxBytesPerSec, 1000);
      }
      assert.equal(client.forSection("base").length, tick + 1, "refresh and regular callers coalesce in flight");
      assert.equal(client.forSection(stuckSection).length, 1);
    }
    assert.deepEqual(client.peak, { base: 1, optional: 1, total: 2 });
    clock.advance(5000);
    await until(() => stuck.stream.destroyed, "timed-out optional channel was not released");
    const failed = await waitForSection(service, stuckSection, "unavailable");
    const failure = assertSection(failed, stuckSection, "unavailable");
    assert.equal(failure.sampledAt, null);
    assert.equal(failure.reason, "probe-command-timeout");
    assertSection(failed, "base", "fresh");
    await until(() => service.monitorState("c1").optional === null, "the remaining optional jobs did not drain");
    const beforeRetry = client.calls.length;
    clock.advanceTo(failure.retryAt);
    for (let turn = 0; turn < 8; turn += 1) await setImmediate();
    assert.equal(client.calls.length, beforeRetry, "a round must not reschedule itself without demand");
    valueOf(await service.systemStats(refresh));
    const blocked = await waitForReason(service, stuckSection, "probe-busy");
    assert.equal(client.forSection(stuckSection).length, 1, "manual refresh cannot stack another channel before remote close");
    stuck.close();
    assert.ok(blocked.sections[stuckSection].retryAt);
    const recovered = await waitForSection(service, stuckSection, "fresh");
    assertSection(recovered, "base", "fresh");
    assert.equal(client.forSection(stuckSection).length, 2);
  });
}

test("complete base output resolves before remote close, even when #end spans packets", async (t) => {
  const clock = clockFor(t, true);
  const client = fakeClient(({ section }) => section === "base" ? "hold" : undefined);
  const service = serviceWith(client);
  const pending = service.systemStats(request);
  const [call] = client.forSection("base");
  await setImmediate();
  let finished = false;
  pending.then(() => { finished = true; });
  call.data(baseText().replace(/#end\n$/, "#endif\n#en"));
  await setImmediate();
  assert.equal(finished, false, "only the exact, full #end line completes the probe");
  call.data("d\n");
  clock.advance(100); // enough for close grace, well below the normal probe timeout
  const sample = valueOf(await promptly(pending, "complete output still waited for channel close"));
  assertSection(sample, "base", "fresh");
  assert.equal(sample.memory.totalBytes, 1024000);
  call.close(0);
  await waitForSection(service, "disks", "fresh");
});

test("a late open callback after timeout is disposed and cannot publish old data", async (t) => {
  const clock = clockFor(t, true);
  const client = fakeClient((call) => call.section === "base" && call.step === 0 ? "withhold-open" : undefined);
  const service = serviceWith(client);
  service.config.monitorProbeTimeoutMs = 60;
  const pending = service.systemStats(request);
  const [late] = client.forSection("base");
  clock.advance(61);
  const result = await promptly(pending, "base did not honor the open deadline");
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "probe-open-timeout");
  assert.equal((await service.systemStats(request)).error.code, "probe-backoff");
  assert.equal((await service.systemStats(refresh)).ok, false);
  assert.equal(client.forSection("base").length, 1, "refresh must not queue more opens behind the silent callback");
  late.open();
  assert.ok(late.stream.destroyed || late.stream.closed, "timed-out opener must release the late stream");
  late.finish(baseText(99));
  const recovered = valueOf(await service.systemStats(refresh));
  assertSection(recovered, "base", "fresh");
  assert.equal(recovered.network[0].rxTotalBytes, 3000, "the late payload was discarded");
  const cached = valueOf(await service.systemStats(request));
  assert.equal(cached.network[0].rxTotalBytes, recovered.network[0].rxTotalBytes);
  assert.equal(client.forSection("base").length, 2);
});

const baseFaults = {
  "open refusal": ["probe-exec-failed", "refuse"],
  "stream error": ["probe-exec-failed", (call) => { call.data(baseText(99)); call.error(); call.close(); }],
  "nonzero status": ["probe-exec-failed", (call) => { call.data(baseText(99)); call.close(7); }],
  "empty stdout": ["probe-no-output", (call) => { call.close(); }],
  "partial stdout": ["probe-incomplete", (call) => call.finish(baseText(99).replace(/#end\n$/, ""))],
  "framed Linux with no metrics": ["probe-parse-failed", (call) => call.finish(payload("base", "#platform", "sysname=Linux"))]
};

for (const [fault, [reason, behavior]] of Object.entries(baseFaults)) {
  test(`base ${fault} preserves last-good time and respects retry, then recovers`, async (t) => {
    const clock = clockFor(t);
    const client = fakeClient((call) => call.section === "base" && call.step === 1 ? behavior : undefined);
    const service = serviceWith(client);
    const first = valueOf(await service.systemStats(request));
    await waitForSection(service, "disks", "fresh");
    clock.advance(2000);
    const stale = valueOf(await service.systemStats(request));
    const base = assertSection(stale, "base", "stale");
    assert.equal(stale.freshness, "stale");
    assert.equal(base.reason, reason);
    assert.equal(stale.sampledAt, first.sampledAt, "last-good sample is not retimestamped");
    assert.equal(base.sampledAt, first.sections.base.sampledAt);
    assert.deepEqual(stale.memory, first.memory);
    assert.deepEqual(stale.network, first.network);
    assertSection(valueOf(await service.systemStats(request)), "base", "stale");
    assert.equal(client.forSection("base").length, 2, "retry window opens no base channel");
    clock.advanceTo(base.retryAt);
    const recovered = valueOf(await service.systemStats(request));
    assertSection(recovered, "base", "fresh");
    assert.notEqual(recovered.sampledAt, first.sampledAt);
    assert.equal(recovered.network[0].rxTotalBytes, 5000);
    assert.equal(recovered.cpu.usagePercent, 61.5, "bad samples did not poison the counter baseline");
  });
}

test("disk I/O samples and recovers independently of df, including stale df carry", async (t) => {
  const clock = clockFor(t);
  const client = fakeClient((call) => call.section === "disks" && call.step === 1
    ? (pending) => { pending.data("#df\n"); pending.close(1); }
    : undefined);
  const service = serviceWith(client);
  valueOf(await service.systemStats(request));
  const first = await waitForSection(service, "disks", "fresh");
  assert.equal(first.diskIo, null, "I/O needs a second diskstats sample");
  clock.advance(2000);
  valueOf(await service.systemStats(refresh));
  const stale = await waitForSection(service, "disks", "stale");
  assert.equal(stale.sections.disks.sampledAt, first.sections.disks.sampledAt);
  assert.equal(stale.disks[0].mount, "/");
  assertSection(stale, "diskIo", "fresh");
  assert.notEqual(stale.sections.diskIo.sampledAt, first.sections.diskIo.sampledAt);
  assert.ok(stale.diskIo.readBytesPerSec > 0 && stale.diskIo.writeBytesPerSec > 0);
  assert.equal(client.forSection("diskIo").length, 2);
  clock.advanceTo(stale.sections.disks.retryAt);
  const recovered = await waitForSection(service, "disks", "fresh");
  assert.notEqual(recovered.sections.disks.sampledAt, first.sections.disks.sampledAt);
});

test("private addresses carry across base ticks, age independently and recover after failure", async (t) => {
  const clock = clockFor(t);
  const client = fakeClient(({ section, step }) => section === "addresses" && step === 1
    ? (call) => call.finish(payload("addresses", "#addressesjson", "["))
    : undefined);
  const service = serviceWith(client);
  valueOf(await service.systemStats(request));
  const first = await waitForSection(service, "addresses", "fresh");
  assert.equal(first.networkAddresses.state, "ok");
  assert.equal(first.networkAddresses.addresses[0].address, "10.20.30.40");
  clock.advance(2000);
  const carried = valueOf(await service.systemStats(request));
  assert.deepEqual(carried.networkAddresses, first.networkAddresses);
  assert.equal(client.forSection("addresses").length, 1);
  clock.advance(31000);
  const stale = await waitForSection(service, "addresses", "stale");
  assert.equal(client.forSection("addresses").length, 2);
  assert.equal(stale.networkAddresses.state, "stale");
  assert.equal(stale.networkAddresses.sampledAt, first.networkAddresses.sampledAt);
  clock.advanceTo(stale.sections.addresses.retryAt);
  const recovered = await waitForSection(service, "addresses", "fresh");
  assert.equal(recovered.networkAddresses.state, "ok");
  assert.notEqual(recovered.networkAddresses.sampledAt, first.networkAddresses.sampledAt);
});

for (const heldSection of ["base", "addresses"]) {
  test(`same-ID reconnect rejects an old in-flight ${heldSection} result`, async (t) => {
    clockFor(t);
    const old = fakeClient(({ section }) => section === heldSection ? "hold" : undefined);
    const replacement = fakeClient(({ section }) => section === "addresses"
      ? (call) => call.finish(addressText("10.1.0.2"))
      : undefined);
    const service = serviceWith(old);
    const retired = service.systemStats(request);
    const pending = await until(() => old.forSection(heldSection)[0], `no old ${heldSection} channel`);
    const oldTransport = heldSection === "addresses" ? valueOf(await retired).networkTransportId : undefined;
    service.connections.get("c1").client = replacement;
    const first = valueOf(await promptly(service.systemStats(request), "replacement waited on retired transport"));
    assert.equal(first.warmingUp, true, "a replacement must not reuse old counters");
    assertSection(first, "addresses", "pending");
    if (oldTransport !== undefined) assert.notEqual(first.networkTransportId, oldTransport);
    const current = await waitForSection(service, "addresses", "fresh");
    pending.finish(heldSection === "base" ? baseText(99) : addressText("10.1.0.1"));
    if (heldSection === "base") assert.equal((await retired).error.code, "connection-lost");
    await setImmediate();
    const after = valueOf(await service.systemStats(request));
    assert.equal(after.networkTransportId, current.networkTransportId);
    assert.equal(after.networkAddresses.addresses[0].address, "10.1.0.2");
    assert.equal(after.network[0].rxTotalBytes, current.network[0].rxTotalBytes);
    assert.equal(replacement.forSection("base").length, 1);
  });
}

test("two silent base timeouts stop channel opens during the unresponsive memo", async (t) => {
  const clock = clockFor(t, true);
  const client = fakeClient(() => "hold");
  const service = serviceWith(client);
  service.config.monitorProbeTimeoutMs = 40;
  const sample = async () => {
    const pending = service.systemStats(request);
    await setImmediate();
    clock.advance(41);
    const result = await promptly(pending, "silent base did not time out");
    client.calls.at(-1).close();
    return result;
  };
  assert.equal((await sample()).error.code, "probe-no-output");
  clock.advance(2100);
  assert.equal((await sample()).error.code, "probe-no-output");
  assert.equal((await service.systemStats(request)).error.code, "probe-unresponsive");
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls.every(({ stream }) => stream.destroyed));
  clock.advance(61000);
  assert.equal((await sample()).error.code, "probe-no-output");
  assert.equal(client.calls.length, 3);
});

test("absent NVIDIA support is not a base failure", async () => {
  const client = fakeClient(({ section }) => section === "gpu" ? (call) => call.finish(payload("gpu", "#gpu", "#unavailable")) : undefined);
  const service = serviceWith(client);
  valueOf(await service.systemStats(request));
  const value = await waitForSection(service, "addresses", "fresh");
  assert.equal(assertSection(value, "gpu", "unavailable").reason, "not-supported");
  assertSection(value, "base", "fresh");
  assert.deepEqual(value.gpu, []);
});

test("unsupported hosts are memoized and do not start optional probes", async (t) => {
  const clock = clockFor(t);
  const client = fakeClient(() => (call) => call.finish(payload("base", "#platform", "sysname=Darwin")));
  const service = serviceWith(client);
  const first = valueOf(await service.systemStats(request));
  assert.equal(first.supported, false);
  assert.equal(first.reason, "no-procfs");
  assert.equal(first.platformName, "Darwin");
  clock.advance(5000);
  assert.equal(valueOf(await service.systemStats(request)).supported, false);
  assert.deepEqual(client.calls.map(({ section }) => section), ["base"]);
  clock.advance(56000);
  assert.equal(valueOf(await service.systemStats(request)).supported, false);
  assert.deepEqual(client.calls.map(({ section }) => section), ["base", "base"]);
});

test("only a recognizable markerless CLI rejection is memoized as unsupported", async (t) => {
  const clock = clockFor(t);
  const cli = ["Error: Unrecognized command found at ^ position.", "        ^", "<switch>", ""].join("\n");
  const cliClient = fakeClient(() => (call) => call.finish(cli));
  const cliService = serviceWith(cliClient);
  const unsupported = valueOf(await cliService.systemStats(request));
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.reason, "no-posix-shell");
  clock.advance(5000);
  assert.equal(valueOf(await cliService.systemStats(request)).reason, "no-posix-shell");
  assert.deepEqual(cliClient.calls.map(({ section }) => section), ["base"]);

  const bannerClient = fakeClient(() => (call) => call.finish("Welcome to the remote host." + "\n"));
  const bannerService = serviceWith(bannerClient);
  const unknown = await bannerService.systemStats(request);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "probe-incomplete");
});

test("dead and missing links open no SSH channel; removed connections lose sampler state", async () => {
  const client = fakeClient();
  const service = serviceWith(client, { dead: true });
  assert.equal((await service.systemStats(request)).error.code, "connection-lost");
  assert.equal((await service.systemStats({ connectionId: "nope" })).error.code, "no-connection");
  assert.equal(client.calls.length, 0);
  service.connections.get("c1").dead = false;
  valueOf(await service.systemStats(request));
  await waitForSection(service, "disks", "fresh");
  assert.equal(service.monitorStates.size, 1);
  service.connections.delete("c1");
  service.pruneMonitorStates();
  assert.equal(service.monitorStates.size, 0);
});

test("ssh_status summarizes the shared snapshot but redacts private address data and state", async () => {
  const service = serviceWith(fakeClient());
  valueOf(await service.systemStats(request));
  const panel = await waitForSection(service, "disks", "fresh");
  let tool;
  registerStatusTools({ tools: { register(registered) { tool = registered; } } }, service);
  const value = await tool.execute({ connection_id: "c1" });
  assert.equal(value.sections.base.state, "fresh");
  assert.equal(Object.hasOwn(value.sections, "addresses"), false);
  assert.equal(Object.hasOwn(value, "networkAddresses"), false);
  assert.equal(Object.hasOwn(value, "networkTransportId"), false);
  assert.equal(panel.sections.addresses.state, "fresh", "redaction did not mutate panel cache");
  assert.equal(panel.networkAddresses.addresses[0].address, "10.20.30.40");
  const text = renderStatusText(value);
  assert.match(text, /^box · /);
  assert.match(text, /cpu: /);
  assert.match(text, /memory: /);
  assert.match(text, /disks: \/ /);
  assert.match(text, /sampled /);
  assert.doesNotMatch(text, /10[.]20[.]30[.]40/);
  assert.match(renderStatusText({ supported: false, reason: "no-procfs" }), /no \/proc/);
  assert.match(renderStatusText({ supported: false, reason: "no-posix-shell" }), /POSIX shell/);
});

test("ssh_status text distinguishes retryable optional failures from unsupported data and I/O warm-up", () => {
  const sampledAt = "2026-01-02T03:04:05.000Z";
  const retryAt = "2026-01-02T03:04:07.000Z";
  const text = renderStatusText({ supported: true, freshness: "partial", diskIo: null, sections: {
    base: { state: "fresh", sampledAt },
    disks: { state: "stale", sampledAt, reason: "probe-command-timeout", retryAt },
    processes: { state: "unavailable", sampledAt: null, reason: "probe-exec-failed", retryAt },
    gpu: { state: "unavailable", sampledAt: null, reason: "not-supported", retryAt },
    diskIo: { state: "fresh", sampledAt }
  } });
  const lines = text.split("\n");
  const retry = `; retry available at ${retryAt}`;
  assert.ok(lines.find((line) => line.startsWith("disks: stale"))?.endsWith(retry));
  assert.ok(lines.find((line) => line.startsWith("processes: unavailable"))?.endsWith(retry));
  const unsupported = lines.find((line) => line.startsWith("gpu: unavailable"));
  assert.ok(unsupported);
  assert.doesNotMatch(unsupported, /retry available/);
  assert.ok(lines.includes("disk io: waiting for another sample to calculate rates"));
});

test("monitor diagnostic metadata does not include raw probe or connection data", async () => {
  const client = fakeClient(({ section }) => section === "addresses" ? (call) => {
    call.stream.stderr.emit("data", Buffer.from("hidden-stderr-token"));
    call.finish(addressText("10.20.30.40"));
  } : undefined);
  const service = serviceWith(client, { name: "hidden-host-name", username: "hidden-ssh-user" });
  service.config.monitorDiagnostics = true;
  const events = [];
  service.log = (line) => events.push(line);
  valueOf(await service.systemStats(request));
  await waitForSection(service, "disks", "fresh");
  const diagnostic = events.map((line) => JSON.parse(line.slice("monitor probe ".length)))
    .find((entry) => entry.kind === "addresses");
  assert.equal(diagnostic.outcome, "ok");
  assert.equal(diagnostic.lastSection, "end");
  assert.ok(diagnostic.stdoutBytes > 0 && diagnostic.stderrBytes > 0);
  assert.equal(typeof diagnostic.openMs, "number");
  assert.doesNotMatch(events.join(" "), /hidden-|10[.]20[.]30[.]40|10[.]0[.]0[.]5/);
});

test("the source-mode Remote marker still works after live plugin reload", () => {
  const markers = remoteMethods(Object.create(SshPanelService.prototype));
  assert.ok(markers.some((marker) => marker.method === "systemStats"));
  const source = Function.prototype.toString.call(SshPanelService.prototype.systemStats);
  const header = source.slice(0, source.indexOf("{"));
  assert.match(header, /^async systemStats\(request\)\s*$/, "Remote fallback needs a plain parameter list");
});
