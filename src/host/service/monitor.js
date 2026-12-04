import { fail } from "../../rpc/envelope.js";
import { buildProbeCommand } from "../monitor/probe-script.js";
import { parseProbe } from "../monitor/parse.js";
import { buildSample, diskIoRate } from "../monitor/sample.js";
import { t } from "../../i18n/core.js";
import { extractCliPrompt } from "../exec/network-cli.js";
import { networkTransportId } from "./network-transport.js";

const CACHE_MS = 1000;
const UNSUPPORTED_MS = 60000;
const RETRY_MS = [2000, 4000, 8000, 30000];
// Give cheap jobs first use of the optional lane. Slow jobs never occupy a
// base slot, but neither lane may accumulate unlimited live requests.
const CADENCE = { identity: 300000, diskIo: 10000, gpu: 5000, processes: 5000, addresses: 30000, disks: 10000 };
const OPTIONAL = Object.keys(CADENCE);
const LIMIT = { base: 8, optional: 4 };
const MARKERS = new Set(["platform", "noproc", "boot", "cpu", "mem", "load", "uptime", "net", "meta", "gpu", "procs", "df",
  "diskstats", "routesfour", "routessix", "addressesjson", "addressesjsonok", "addressestext", "addressestextok", "unavailable", "commandfailed", "end"]);
const iso = (ms) => new Date(ms).toISOString();
const errorResult = (code, message) => ({ ok: false, error: fail(code, message) });
const lost = () => errorResult("connection-lost", t("连接已断开，正在等待重连；链路恢复后状态会自动继续。"));
const ended = (text) => /(?:^|\n)#end\r?\n$/.test(text);
const lastMarker = (text) => {
  let last = null;
  for (const match of text.matchAll(/^#([a-z]+)\r?$/gm)) if (MARKERS.has(match[1])) last = match[1];
  return last;
};

function failureMessage(code) {
  switch (code) {
    case "probe-open-timeout": return t("打开 SSH 采样通道超时。");
    case "probe-no-output": return t("SSH 采样通道未返回有效输出。");
    case "probe-incomplete": return t("状态采样只收到部分输出。");
    case "probe-parse-failed": return t("无法解析状态采样结果。");
    case "probe-busy": return t("采样通道繁忙或尚未关闭；稍后会自动重试。");
    case "probe-unresponsive": return t("状态采样连续未收到响应；稍后会自动重试。");
    default: return t("远端状态采样命令未能成功执行。");
  }
}

const section = () => ({ at: null, value: null, reason: null, failures: 0, retryAt: 0 });

function view(slot, now, dueAfter) {
  const { at, reason, retryAt } = slot;
  const display = at !== null ? (reason !== null || now - at > dueAfter * 2 ? "stale" : "fresh")
    : reason !== null ? "unavailable" : "pending";
  return { state: display, sampledAt: at === null ? null : iso(at), ...(reason === null ? {} : { reason }),
    ...(retryAt > now ? { retryAt: iso(retryAt) } : {}) };
}

function optionalUpdate(kind, raw, slot, at) {
  if (raw.present.has("unavailable")) return { reason: "not-supported" };
  switch (kind) {
    case "identity": return raw.meta?.sysname ? { value: raw.meta } : { reason: "probe-parse-failed" };
    case "diskIo": return raw.diskstats === null ? { reason: "probe-parse-failed" } : {
      value: { counters: raw.diskstats, rate: diskIoRate(raw.diskstats, slot.value?.counters, slot.at, at) }
    };
    case "disks": return raw.df === null ? { reason: "probe-parse-failed" } : { value: raw.df };
    case "gpu": return raw.gpu.length === 0 ? { reason: "probe-parse-failed" } : { value: raw.gpu };
    case "processes": return raw.procs === null ? { reason: "probe-parse-failed" } : { value: raw.procs };
    case "addresses": return raw.addresses === null ? { reason: "probe-parse-failed" } : { value: raw.addresses };
  }
}

export const withMonitor = (Base) => class extends Base {
  monitorStates = new Map();
  // Bootstrap lazily for prototype-based test services as well as real ones.
  monitorState(connectionId) {
    this.monitorStates ??= new Map();
    let state = this.monitorStates.get(connectionId);
    if (state === undefined) {
      state = { client: null, base: section(), parts: Object.fromEntries(OPTIONAL.map((kind) => [kind, section()])),
        prev: null, bootId: null, silent: 0, inFlight: null, optional: null, leases: new Map(), lastForcedAt: null };
      this.monitorStates.set(connectionId, state);
    }
    return state;
  }

  pruneMonitorStates() {
    for (const id of this.monitorStates?.keys() ?? []) {
      if (!this.connections.has(id)) this.monitorStates.delete(id);
    }
  }

  async systemStats(request) {
    this.pruneMonitorStates();
    const selected = this.resolveConnection(request?.connectionId);
    if (!selected.ok) return { ok: false, error: selected.error };
    const { connectionId, connection } = selected;
    const client = connection.client;
    if (client == null || connection.dead || connection.closing) return lost();
    let state = this.monitorState(connectionId);
    if (state.client !== null && state.client !== client) {
      this.monitorStates.delete(connectionId);
      state = this.monitorState(connectionId);
    }
    state.client = client;
    const current = () => !connection.dead && !connection.closing && connection.client === client
      && this.connections.get(connectionId) === connection && this.monitorStates.get(connectionId) === state;
    const { base } = state;
    const now = Date.now();
    const force = request?.refresh === true && state.inFlight === null
      && (state.lastForcedAt === null || now - state.lastForcedAt >= CACHE_MS);
    if (state.inFlight !== null) return state.inFlight;
    if (!force && base.retryAt > now) {
      if (base.value?.supported === true) return this.monitorSnapshot(state, now);
      const code = state.silent >= 2 ? "probe-unresponsive" : "probe-backoff";
      return errorResult(code, code === "probe-backoff"
        ? t(`采样暂停，${Math.max(1, Math.ceil((base.retryAt - now) / 1000))} 秒后自动重试`) : failureMessage(code));
    }
    if (!force && base.at !== null && base.reason === null && now - base.at < (base.value.supported ? CACHE_MS : UNSUPPORTED_MS)) {
      this.startMonitorOptional(state, current, false);
      return this.monitorSnapshot(state, now);
    }

    const run = this.readMonitorBase(state, current, force);
    state.inFlight = run;
    try { return await run; }
    finally { if (state.inFlight === run) state.inFlight = null; }
  }

  async readMonitorBase(state, current, force) {
    const { base } = state;
    const result = await this.runMonitorJob("base", state, current);
    if (!current()) return lost();
    const { raw, at } = result;
    let reason = result.reason;
    if (force && reason !== "probe-busy") state.lastForcedAt = at;
    if (raw !== undefined && !result.cliUnsupported && raw.cpu === null && raw.memory === null
      && !raw.present.has("noproc") && !(raw.platform && raw.platform !== "Linux")) reason = "probe-parse-failed";
    if (reason !== null) {
      if (reason === "probe-open-timeout" || (reason === "probe-no-output" && result.exec?.timedOut)) state.silent += 1;
      else if (reason !== "probe-busy") state.silent = 0;
      const code = reason === "probe-busy" && base.reason !== null ? base.reason : reason;
      if (reason === "probe-busy") this.monitorBusy(base, result.blocker);
      else this.monitorRetry(base, reason, state.silent >= 2 ? UNSUPPORTED_MS : 0);
      this.monitorDiagnostic("base", state, result, reason, base.retryAt);
      return base.value?.supported === true ? this.monitorSnapshot(state, Date.now()) : errorResult(code, failureMessage(code));
    }

    // Counter baselines never span a new boot or transport. Missing boot ID
    // is allowed: the counter math independently rejects negative deltas.
    if (raw.bootId !== null && state.bootId !== null && raw.bootId !== state.bootId) {
      state.prev = null;
      for (const part of Object.values(state.parts)) Object.assign(part, section());
    }
    state.bootId = raw.bootId ?? state.bootId;
    const meta = raw.platform ? { sysname: raw.platform } : null;
    const built = buildSample(raw, state.prev, { now: at, durationMs: result.durationMs, carry: { meta } });
    if (result.cliUnsupported) built.value.reason = "no-posix-shell";
    if (built.supported) state.prev = built.next;
    else state.prev = null;
    const processCount = { total: raw.load?.threads ?? null, running: raw.load?.running ?? null };
    Object.assign(base, { at, value: built.value, processCount, reason: null, failures: 0, retryAt: 0 });
    state.silent = 0;
    this.monitorDiagnostic("base", state, result, null, 0);
    this.startMonitorOptional(state, current, force);
    return this.monitorSnapshot(state, Date.now());
  }

  startMonitorOptional(state, current, force) {
    if (state.optional !== null || state.base.value?.supported !== true) return;
    const now = Date.now();
    const due = OPTIONAL.filter((kind) => {
      const part = state.parts[kind];
      return part.retryAt <= now && (force || part.reason !== null || part.at === null || now - part.at >= CADENCE[kind]);
    });
    if (due.length === 0) return;
    const bootId = state.bootId;
    // This is one finite sweep requested by a client, not a server poller.
    // Queue once at most; later calls read the cache, never wait for the sweep.
    const run = this.readMonitorOptional(state, () => current() && state.bootId === bootId, due);
    state.optional = run;
    const finished = () => { if (state.optional === run) state.optional = null; };
    void run.then(finished, finished);
  }

  async readMonitorOptional(state, current, due) {
    for (const kind of due) {
      if (!current()) return;
      // If a base poll started meanwhile, leave the remaining jobs due until
      // the next request rather than opening a channel ahead of that poll.
      const baseRun = state.inFlight;
      if (baseRun !== null) await baseRun;
      if (!current()) return;
      const result = await this.runMonitorJob(kind, state, current);
      if (!current()) return;
      const part = state.parts[kind];
      const update = result.reason === null ? optionalUpdate(kind, result.raw, part, result.at) : { reason: result.reason };
      if (update.reason === "not-supported") {
        Object.assign(part, section(), { reason: update.reason, retryAt: Date.now() + UNSUPPORTED_MS });
      } else if (update.reason === "probe-busy") {
        this.monitorBusy(part, result.blocker);
      } else if (update.reason !== undefined) {
        this.monitorRetry(part, update.reason);
      } else {
        Object.assign(part, { at: result.at, value: update.value, reason: null, failures: 0, retryAt: 0 });
      }
      this.monitorDiagnostic(kind, state, result, update.reason ?? null, part.retryAt);
    }
  }

  monitorBusy(slot, blocker) {
    if (slot.retryAt > Date.now()) return;
    slot.reason = "probe-busy";
    slot.retryAt = Date.now() + CACHE_MS;
    blocker?.waiting.add(slot);
  }

  monitorRetry(slot, reason, extraDelay = 0) {
    slot.reason = reason;
    slot.failures += 1;
    slot.retryAt = Date.now() + Math.max(extraDelay, RETRY_MS[Math.min(slot.failures - 1, RETRY_MS.length - 1)]);
  }

  async runMonitorJob(kind, state, current) {
    const lane = kind === "base" ? "base" : "optional";
    this.monitorActive ??= { base: 0, optional: 0 };
    const at = Date.now();
    const result = { at, durationMs: 0, reason: null };
    // Open requests with no ack cannot be cancelled via ssh2 public APIs. Do
    // not open another in that lane until the callback arrives. Once opened,
    // each unacknowledged close holds its own kind, bounded by OPTIONAL.length.
    const blocker = [...state.leases.values()].find((lease) => lease.lane === lane && (lease.pending || lease.kind === kind));
    if (blocker || this.monitorActive[lane] >= LIMIT[lane]) return { ...result, reason: "probe-busy", blocker };
    const lease = { kind, lane, pending: true, waiting: new Set() };
    state.leases.set(kind, lease);
    this.monitorActive[lane] += 1;
    const release = () => {
      if (state.leases.get(kind) === lease) state.leases.delete(kind);
      for (const slot of lease.waiting) if (slot.reason === "probe-busy") slot.retryAt = 0;
      lease.waiting.clear();
    };
    const timeout = (lane === "base" ? this.config?.monitorProbeTimeoutMs : this.config?.monitorOptionalTimeoutMs);
    const budget = Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 30000) : 4000;
    let exec;
    try {
      exec = await this.collectExecOutput(state.client, buildProbeCommand(kind), budget, undefined, {
        onOpen(stream) {
          lease.pending = false;
          if (stream == null) release();
          else stream.once("close", release);
        },
        isComplete: ended
      });
      result.durationMs = Math.max(0, Date.now() - at);
    } catch {
      release();
      return { ...result, durationMs: Math.max(0, Date.now() - at), reason: "probe-exec-failed" };
    } finally {
      this.monitorActive[lane] -= 1;
    }
    if (!current()) return { ...result, reason: "connection-lost" };
    const stdout = exec.stdout ?? "";
    result.exec = exec;
    result.lastMarker = lastMarker(stdout);
    if (exec.openTimedOut) result.reason = "probe-open-timeout";
    else if (exec.streamError || (exec.exitCode != null && exec.exitCode !== 0)) {
      result.reason = kind !== "base" && [124, 137].includes(exec.exitCode) ? "probe-command-timeout" : "probe-exec-failed";
    } else if (exec.truncated) result.reason = "probe-incomplete";
    else if (kind === "base" && exec.exitCode === 0 && !exec.timedOut && !exec.closeTimedOut
      && !/^#(?:probe-|platform|cpu|mem|end)/m.test(stdout) && extractCliPrompt(stdout) !== null
      && /(?:unrecognized|unknown|invalid|incomplete|ambiguous) command/i.test(stdout) && /^\s*\^/m.test(stdout)) {
      // CLI-only equipment may positively reject the sh command and return
      // its interactive-style prompt. Silence or a generic banner proves less.
      result.cliUnsupported = true;
      result.raw = parseProbe("");
    } else if (!ended(stdout)) result.reason = stdout.trim() === ""
      ? (kind !== "base" && exec.timedOut ? "probe-command-timeout" : "probe-no-output")
      : (kind !== "base" && exec.timedOut ? "probe-command-timeout" : "probe-incomplete");
    else if (!stdout.split(/\r?\n/).includes(`#probe-${kind}`)) result.reason = "probe-parse-failed";
    else {
      try {
        const raw = parseProbe(stdout);
        if (raw.present.has("commandfailed")) result.reason = "probe-exec-failed";
        else result.raw = raw;
      } catch { result.reason = "probe-parse-failed"; }
    }
    return result;
  }

  monitorDiagnostic(kind, state, result, reason, retryAt) {
    const { exec } = result;
    if (reason === "probe-busy" || (reason === "not-supported" && this.config?.monitorDiagnostics !== true)) return;
    if (reason === null && !exec?.closeTimedOut && !exec?.timedOut && this.config?.monitorDiagnostics !== true) return;
    // Fixed allow-lists and numeric counters only: never include raw output,
    // connection IDs/names, shell error messages, addresses or credentials.
    const fields = { kind, transportGeneration: networkTransportId(state.client),
      durationMs: result.durationMs, openMs: exec?.openMs ?? null, firstByteMs: exec?.firstByteMs ?? null,
      lastSection: result.lastMarker ?? null, stdoutBytes: exec?.stdoutBytes ?? 0, stderrBytes: exec?.stderrBytes ?? 0,
      exitCode: exec?.exitCode ?? null, closeTimedOut: Boolean(exec?.closeTimedOut || (exec?.timedOut && result.lastMarker === "end")),
      outcome: reason ?? "ok", retryAt: retryAt > 0 ? iso(retryAt) : null };
    this.log?.(`monitor probe ${JSON.stringify(fields)}`);
  }

  monitorSnapshot(state, now) {
    const base = state.base;
    const value = { ...base.value };
    if (!value.supported) return { ok: true, value };
    const parts = state.parts;
    const sections = { base: view(base, now, Infinity) };
    for (const kind of OPTIONAL) sections[kind] = view(parts[kind], now, CADENCE[kind]);
    if (sections.base.state === "stale") {
      // A successful cached optional value is not current when the base probe
      // has failed; all freshness labels reflect that distinction.
      for (const kind of OPTIONAL) if (sections[kind].state === "fresh") sections[kind].state = "stale";
    }
    const freshness = sections.base.state === "stale" ? "stale" : OPTIONAL.some((kind) =>
      sections[kind].state !== "fresh" && sections[kind].reason !== "not-supported") ? "partial" : "live";
    const meta = parts.identity.value;
    if (meta !== null) {
      for (const [key, val] of Object.entries({ hostname: meta.hostname, user: meta.user, home: meta.home,
        os: meta.os, kernel: meta.kernel, arch: meta.arch, cores: meta.cores, cpuModel: meta.cpuModel })) {
        if (val !== null && val !== undefined) value.host = { ...value.host, [key]: val };
      }
      if (value.cpu !== undefined) value.cpu = { ...value.cpu, model: meta.cpuModel, cores: value.cpu.cores ?? meta.cores };
    }
    value.gpu = parts.gpu.value ?? [];
    value.disks = parts.disks.value ?? [];
    value.diskIo = parts.diskIo.value?.rate ?? null;
    if (parts.processes.value !== null) value.processes = { ...base.processCount, top: parts.processes.value.rows };
    value.capabilities = { gpu: value.gpu.length > 0, disks: value.disks.length > 0, io: parts.diskIo.value !== null,
      processes: (value.processes?.top.length ?? 0) > 0 };
    const addresses = sections.addresses;
    value.networkAddresses = { state: addresses.state === "fresh" ? "ok" : addresses.state === "stale" ? "stale" : "unavailable",
      sampledAt: addresses.sampledAt, addresses: parts.addresses.value ?? [] };
    value.networkTransportId = networkTransportId(state.client);
    return { ok: true, value: { ...value, freshness, sections } };
  }
};
