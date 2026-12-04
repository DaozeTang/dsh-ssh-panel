// Reproduce the host cold-directory listing on an already-open SFTP channel:
//   node scripts/bench-sftp-list.mjs
// Uses real ssh2 framing over ephemeral loopback TCP. Directory contents,
// SFTP reply delays and optional STAT service work are synthetic. No profile,
// remote host, shell, disk fixture or transport handshake is measured.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import ssh2 from "ssh2";
import { withFiles } from "../src/host/service/files.js";

const { Client, Server } = ssh2;
const require = createRequire(import.meta.url);
const FileService = withFiles(class {});
const HOST = "127.0.0.1";
const DIR = "/fixture";
const PAGE_SIZE = 100;
const SAMPLES = 3;
const MTIME = 1_700_000_000;
const STATUS = { ok: 0, eof: 1, missing: 2, failure: 4 };
const MODE = { file: 0o100644, directory: 0o040755, link: 0o120777 };
const SCENARIOS = [
  { name: "ordinary", entries: 64, links: 2, replyMs: 0 },
  { name: "large", entries: 2500, links: 0, replyMs: 30 },
  { name: "link-heavy (RTT only)", entries: 800, links: 240, replyMs: 60 },
  { name: "link-heavy (with STAT work)", entries: 800, links: 240, replyMs: 60, workers: 4, statWorkMs: 6 }
];

function fixture(scenario) {
  const targets = new Map();
  const expected = [];
  let linkNumber = 0;
  const entries = Array.from({ length: scenario.entries }, (_, index) => {
    const filename = `entry-${String(index).padStart(5, "0")}`;
    // Spread links across the listing, instead of artificially hiding all
    // target work on the first page. Include file, directory and broken links.
    const isLink = Math.floor((index + 1) * scenario.links / scenario.entries)
      > Math.floor(index * scenario.links / scenario.entries);
    const mode = isLink ? MODE.link : index % 9 === 0 ? MODE.directory : MODE.file;
    const size = 40 + index;
    if (isLink) {
      const target = [MODE.directory, MODE.file, null][linkNumber++ % 3];
      targets.set(`${DIR}/${filename}`, target);
    }
    expected.push({
      name: filename, isDirectory: mode === MODE.directory || targets.get(`${DIR}/${filename}`) === MODE.directory,
      size, mode, mtime: MTIME * 1000
    });
    return { filename, longname: filename, attrs: { mode, size, mtime: MTIME, atime: MTIME } };
  });
  const browse = expected.map((entry) => entry.mode === MODE.link
    ? { ...entry, isDirectory: false, linkTargetPending: true }
    : entry);
  return { ...scenario, entries, expected, browse, targets };
}

function attachFixture(wire, current) {
  const handles = new Map();
  const timers = new Set();
  const statQueue = [];
  let nextHandle = 0;
  let busyWorkers = 0;
  let ended = false;
  wire.on("error", () => {});
  wire.once("close", () => {
    ended = true;
    for (const timer of timers) clearTimeout(timer);
  });
  function later(ms, work) {
    if (ended) return;
    if (ms === 0) { work(); return; }
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!ended) work();
    }, ms);
    timers.add(timer);
  }
  function pumpWorkers() {
    const { setup } = current();
    while (statQueue.length > 0 && busyWorkers < setup.workers) {
      const work = statQueue.shift();
      busyWorkers++;
      later(setup.statWorkMs, () => {
        busyWorkers--;
        work();
        pumpWorkers();
      });
    }
  }
  wire.on("OPENDIR", (id, path) => {
    const { setup, stats } = current();
    stats.opens++;
    stats.openAt = performance.now();
    later(setup.replyMs, () => {
      if (path !== DIR) { wire.status(id, STATUS.missing); return; }
      const handle = Buffer.alloc(4);
      handle.writeUInt32BE(++nextHandle);
      handles.set(nextHandle, 0);
      wire.handle(id, handle);
    });
  });
  wire.on("READDIR", (id, handle) => {
    const { setup, stats } = current();
    const key = handle.readUInt32BE();
    const index = handles.get(key);
    if (index === undefined) { wire.status(id, STATUS.failure); return; }
    const page = setup.entries.slice(index, index + PAGE_SIZE);
    handles.set(key, index + page.length);
    later(setup.replyMs, () => {
      if (page.length === 0) { stats.eofs++; wire.status(id, STATUS.eof); }
      else {
        stats.pages++;
        stats.firstPageAt ??= performance.now();
        wire.name(id, page);
      }
    });
  });
  wire.on("CLOSE", (id, handle) => {
    const { setup, stats } = current();
    const found = handles.delete(handle.readUInt32BE());
    later(setup.replyMs, () => {
      stats.closes++;
      stats.closeAt = performance.now();
      wire.status(id, found ? STATUS.ok : STATUS.failure);
    });
  });
  wire.on("STAT", (id, path) => {
    const { setup, stats } = current();
    stats.statStart ??= performance.now();
    stats.stats++;
    stats.inFlight++;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    const send = () => later(setup.replyMs, () => {
      stats.inFlight--;
      stats.statEnd = performance.now();
      const mode = setup.targets.get(path);
      if (mode == null) wire.status(id, STATUS.missing);
      else wire.attrs(id, { mode });
    });
    if (setup.workers === undefined) send();
    else { statQueue.push(send); pumpWorkers(); }
  });
}

async function withLoopback(current, run) {
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const server = new Server({ hostKeys: [hostKey] }, (peer) => {
    peer.setNoDelay(true);
    peer.on("error", () => {});
    peer.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "fixture" && ctx.password === "fixture") ctx.accept();
      else ctx.reject(["password"]);
    });
    peer.on("ready", () => peer.on("session", (accept) => {
      accept().on("sftp", (acceptSftp) => attachFixture(acceptSftp(), current));
    }));
  });
  const ready = once(server, "listening");
  server.listen(0, HOST);
  await ready;
  const client = new Client();
  client.on("error", () => {});
  try {
    const connected = once(client, "ready");
    client.connect({
      host: HOST, port: server.address().port, username: "fixture", password: "fixture", readyTimeout: 3000
    });
    await connected;
    client.setNoDelay(true);
    const sftp = await new Promise((resolve, reject) => {
      client.sftp((error, wire) => error ? reject(error) : resolve(wire));
    });
    return await run(sftp);
  } finally {
    client.destroy();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function describe(samples, key) {
  const times = samples.map((s) => s[key]).sort((a, b) => a - b);
  return `${times[Math.floor(times.length / 2)].toFixed(1)} [${times[0].toFixed(1)}–${times.at(-1).toFixed(1)}]`;
}

async function main() {
  let active;
  const rows = await withLoopback(() => active, async (sftp) => {
    const service = new FileService();
    service.resolveConnection = () => ({ ok: true, connection: { sftp } });
    service.requireSftp = async () => ({ ok: true, sftp });
    service.config = { sftpOperationTimeoutMs: 5000 };
    const results = [];
    for (const scenario of SCENARIOS) {
      const setup = fixture(scenario);
      const modes = [
        { name: "eager", method: "sftpList", expected: setup.expected, stats: scenario.links, samples: [] },
        { name: "browse", method: "sftpBrowseList", expected: setup.browse, stats: 0, samples: [] }
      ];
      for (let trial = 0; trial <= SAMPLES; trial++) {
        // Alternate measurement order to reduce systematic warm-run bias.
        for (const mode of trial % 2 === 0 ? modes : modes.toReversed()) {
          const stats = { opens: 0, pages: 0, eofs: 0, closes: 0, stats: 0, inFlight: 0, peak: 0 };
          active = { setup, stats };
          const start = performance.now();
          const result = await service[mode.method]({ connectionId: "fixture", path: DIR });
          const totalMs = performance.now() - start;
          assert(result.ok, result.error?.message);
          assert.deepEqual(result.value, { path: DIR, entries: mode.expected });
          assert.deepEqual([stats.opens, stats.pages, stats.eofs, stats.closes, stats.stats, stats.inFlight],
            [1, Math.ceil(scenario.entries / PAGE_SIZE), 1, 1, mode.stats, 0]);
          if (trial > 0) mode.samples.push({
            totalMs, listMs: stats.closeAt - stats.openAt, firstMs: stats.firstPageAt - stats.openAt,
            statMs: mode.stats === 0 ? 0 : stats.statEnd - stats.statStart, peak: stats.peak
          });
        }
      }
      for (const { name, samples } of modes) results.push({
        scenario: scenario.name, mode: name, entries: scenario.entries,
        pages: Math.ceil(scenario.entries / PAGE_SIZE), links: scenario.links,
        "reply ms": scenario.replyMs,
        "STAT work": scenario.workers === undefined ? "none" : `${scenario.workers} × ${scenario.statWorkMs} ms`,
        "total ms": describe(samples, "totalMs"), "directory ms": describe(samples, "listMs"),
        "first NAME ms": describe(samples, "firstMs"), "STAT span ms": describe(samples, "statMs"),
        "peak STAT": Math.max(...samples.map((s) => s.peak))
      });
    }
    return results;
  });
  console.log(`Node ${process.version} / ssh2 ${require("ssh2/package.json").version} / ${process.platform}-${process.arch}`);
  console.log(`Real SFTP over loopback, synthetic fixtures/lag; ${SAMPLES} timed runs per case after one warmup.`);
  console.log("Wall times are median [min–max]. Directory span: OPENDIR received through CLOSE response sent.");
  console.log("First NAME: OPENDIR received through first READDIR page sent (not a measured first render).");
  console.log("STAT span: first STAT received through last reply sent; worker count models metadata contention.");
  console.table(rows);
}

// Hard stop if local transport setup/teardown itself hangs, not just an SFTP call.
const watchdog = setTimeout(() => {
  console.error("SFTP listing benchmark exceeded its 30 s budget");
  process.exit(1);
}, 30_000);
try { await main(); } finally { clearTimeout(watchdog); }
