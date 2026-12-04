
/**
 * End-to-end check of the status sampler against a real SSH transport.
 *
 * The unit tests fake the exec channel, so what remains unproven is the wire:
 * a real ssh2 client, fixed "sh -c '<script>'" commands running in the remote
 * shell, and independent base and optional payloads parsed on this side.
 *
 * The repo's test sshd serves whatever shell the machine has, so the assertion
 * is platform-aware: on Linux (this project's CI) the sample must be supported
 * and the second sample must carry rates; elsewhere (macOS, where /proc does
 * not exist) the honest "unsupported" envelope is what must come back.
 */
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { Client } from "ssh2";
import { startTestSshd } from "../support/start-test-sshd.mjs";
const { default: SshPanelService } = await import(process.env.DSH_TEST_BUILT_HOST ? "../../lib/index.js" : "../../src/index.js");

const { port, child, ready } = await startTestSshd();

const client = new Client();
try {
  await ready;
  await new Promise((resolve, reject) => {
    client.on("ready", resolve);
    client.on("error", reject);
    client.connect({ host: "127.0.0.1", port, username: "test", password: "test123", readyTimeout: 8000 });
  });

  const service = Object.create(SshPanelService.prototype);
  service.config = { maxCommandOutputBytes: 64 * 1024 };
  service.agentAutoConnect = false;
  const connection = { id: "local-ssh", host: "127.0.0.1", port, username: "test", client, dead: false, closing: false, sessions: new Set() };
  service.connections = new Map([["local-ssh", connection]]);

  const request = { connectionId: "local-ssh" };
  const first = await service.systemStats(request);
  assert.equal(first.ok, true, "a real exec channel answers the probe");
  assert.equal(typeof first.value.sampleMs, "number");
  assert.equal(first.value.supported, process.platform === "linux",
    "the probe is supported exactly where /proc exists");

  if (process.platform === "linux") {
    assert.ok(first.value.cpu, "a Linux host reports CPU counters");
    assert.equal(first.value.warmingUp, true, "the first sample has no interval to diff");
    assert.equal(first.value.sections.base.state, "fresh");
    assert.equal(first.value.sections.disks.state, "pending", "base does not wait for df");
    assert.ok(first.value.memory && first.value.memory.totalBytes > 0, "meminfo was parsed");

    // Poll normally rather than force-refreshing the optional round repeatedly.
    const deadline = Date.now() + 12000;
    let enriched = first.value;
    while (enriched.sections.identity.state !== "fresh" || enriched.sections.disks.state !== "fresh") {
      assert.ok(Date.now() < deadline, "identity and df must settle over SSH: " + JSON.stringify(enriched.sections));
      await setTimeout(80);
      const polled = await service.systemStats(request);
      assert.equal(polled.ok, true, JSON.stringify(polled));
      enriched = polled.value;
      assert.equal(enriched.sections.base.state, "fresh");
    }
    assert.equal(typeof enriched.host?.kernel, "string", "the identity came back from uname");
    assert.ok(enriched.disks.some((disk) => disk.mount === "/"), "the mount table was read");

    // Rate baselines need time to pass, even when bypassing the base cache.
    await setTimeout(250);
    const second = await service.systemStats({ ...request, refresh: true });
    assert.equal(second.ok, true);
    assert.equal(typeof second.value.cpu.usagePercent, "number", "a second sample produces a real percentage");
    assert.ok(second.value.cpu.usagePercent >= 0 && second.value.cpu.usagePercent <= 100);
    assert.equal(second.value.warmingUp, undefined, "and it is no longer warming up");
  } else {
    assert.equal(first.value.supported, false);
    assert.ok(["no-procfs", "no-posix-shell"].includes(first.value.reason), "the unsupported reason is machine-readable: " + first.value.reason);
    // The pane renders that reason as a sentence, so the code must match one.
    assert.equal(typeof first.value.platformName, "string", "the platform is named (e.g. Darwin), not guessed");
  }

  // Exercise a slow optional command over a real SSH transport even on macOS,
  // where normal /proc data is unavailable. The fixture server owns/kills the
  // child process on channel close; the app never runs this fault command.
  await service.monitorState("local-ssh").optional;
  let diskCalls = 0;
  let slowChannelClosed = false;
  let slowOutput = "";
  const realExec = client.exec.bind(client);
  client.exec = (command, options, callback) => {
    const frame = (lines) => `printf '%s\n' ${lines.map((line) => `'${line}'`).join(" ")}`;
    if (process.platform !== "linux" && command.includes("#probe-base")) {
      command = frame(["#probe-base", "#platform", "sysname=Linux", "#cpu", "cpu 500 0 500 9000 0 0 0 0",
        "#mem", "MemTotal: 1024 kB", "MemAvailable: 512 kB", "#end"]);
    }
    if (command.includes("#probe-disks")) {
      diskCalls += 1;
      if (diskCalls === 1) {
        return realExec("exec sh -c 'echo \"#probe-disks\"; echo \"#df\"; echo \"pid=$$\"; exec sleep 5'", options, (error, stream) => {
          stream?.on("data", (chunk) => { slowOutput += chunk.toString(); });
          stream?.once("close", () => { slowChannelClosed = true; });
          callback(error, stream);
        });
      }
      command = frame(["#probe-disks", "#df", "Filesystem 1024-blocks Used Available Capacity Mounted on",
        "/dev/sda1 2000 1000 1000 50% /", "#end"]);
    }
    return realExec(command, options, callback);
  };
  service.monitorStates.delete("local-ssh");
  service.config.monitorOptionalTimeoutMs = 600;
  const poll = async (match, message) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const result = await service.systemStats(request);
      assert.equal(result.ok, true, JSON.stringify(result));
      if (match(result.value)) return result.value;
      await setTimeout(60);
    }
    throw new Error(message);
  };
  const cold = await service.systemStats(request);
  assert.equal(cold.ok, true, JSON.stringify(cold));
  assert.equal(cold.value.sections.disks.state, "pending", "base does not await the stuck disk job");
  const failed = await poll((value) => value.sections.disks.reason === "probe-command-timeout" && slowChannelClosed,
    "disk timeout must close the actual SSH channel");
  assert.equal(failed.sections.base.state, "fresh");
  const pid = Number(slowOutput.match(/^pid=([1-9][0-9]+)$/m)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 1, "identify the owned fixture process");
  const gone = () => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  };
  const reapDeadline = Date.now() + 1000;
  while (!gone() && Date.now() < reapDeadline) await setTimeout(20);
  assert.ok(gone(), "the fixture must reap its process when the SSH channel closes");
  const advanced = await poll((value) => value.sampledAt !== cold.value.sampledAt && value.sections.disks.state !== "fresh",
    "base must publish new data before the optional job recovers");
  assert.equal(advanced.sections.base.state, "fresh");
  const recovered = await poll((value) => value.sections.disks.state === "fresh", "disk sampling must recover after backoff");
  assert.equal(recovered.disks[0].mount, "/");
  assert.equal(diskCalls, 2);
} finally {
  try { client.end(); } catch {}
  try { child.kill(); } catch {}
}

console.log("monitor over SSH: separate base and optional exec output, platform-aware envelope: passed");
