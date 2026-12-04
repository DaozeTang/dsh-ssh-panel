
/**
 * The status tab: one read-only snapshot of the machine, refreshed while the
 * tab is visible.
 *
 * Two rules shape the whole surface:
 * - never invent a number. While the first interval is still open the pane
 *   prints an em dash, and a host that cannot be sampled says why instead of
 *   rendering an empty dashboard;
 * - the SSH connection is a shared, billed resource. Polling stops when the
 *   tab is hidden, the window is hidden, or the operator pauses, and the host
 *   coalesces duplicate requests from two panes anyway.
 */
import * as React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Badge, Button, Card, EmptyState, ErrorNote, IconButton, Notice, ProgressBar, SegmentedControl, useCopy, toast
} from "../../ui/kit.jsx";
import { installSurfaceStyles } from "../../ui/styles.js";
import { t } from "../../../i18n/core.js";
import CSS from "./monitor.css";
import { formatBytePair, formatBytes, formatClock, formatPercent, formatRate, formatUptime, usageTone } from "./metrics-format.js";
import { CoreBars, Sparkline, Stat } from "./monitor-charts.jsx";
import { hostMethodMissing } from "./errors.js";
import { NetworkAddresses } from "./network-addresses.jsx";
import { SampleNotice, SectionNote } from "./sample-notes.jsx";
import { confirmedAt, freshnessText, probeReasonText, sectionStatusText, snapshotClock } from "./sample-freshness.js";
import { isMineTerminal } from "../../state/session-terminals.js";

installSurfaceStyles("monitor", CSS);

const INTERVALS = [2000, 5000, 10000];
const INTERVAL_ITEMS = [
  { value: 2000, label: "2s" },
  { value: 5000, label: "5s" },
  { value: 10000, label: "10s" }
];
const INTERVAL_KEY = "dsh-ssh-panel.monitor.v1";
const HISTORY_POINTS = 60;
const DASH = "—";
/** A host that lacks the endpoint is retried on a slow beat, not twice a second. */
const HOST_MISMATCH_RETRY_MS = 30000;

/** Sampling interval, remembered per browser like the terminal appearance. */
function readInterval() {
  try {
    const raw = globalThis.localStorage?.getItem(INTERVAL_KEY);
    if (raw === null || raw === undefined) return INTERVALS[0];
    const stored = JSON.parse(raw)?.intervalMs;
    return INTERVALS.includes(stored) ? stored : INTERVALS[0];
  } catch {
    return INTERVALS[0];
  }
}

function writeInterval(intervalMs) {
  try {
    globalThis.localStorage?.setItem(INTERVAL_KEY, JSON.stringify({ intervalMs }));
  } catch {}
}

/** Append to a bounded trend window. */
function pushPoint(list, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  list.push(value);
  while (list.length > HISTORY_POINTS) list.shift();
}

/** The wording for a host that answered but cannot be sampled. */
function unsupportedText(sample) {
  if (sample.reason === "no-posix-shell") {
    return t("这台设备没有可用的 POSIX shell（exec 通道），读不到系统状态。网络设备（VRP / Comware 这类）属于此列。");
  }
  if (sample.reason === "no-procfs") {
    return t(`这台设备不是 Linux 主机（${sample.platformName ?? "unknown"}），状态采集暂不支持。`);
  }
  return t("这台设备上读不到 /proc 数据，状态采集暂不支持。");
}

function warningText(code) {
  if (code === "incomplete-output") return t("远端输出不完整，部分指标可能缺失。");
  if (code === "truncated-output") return t("采样输出被截断，指标可能缺失。");
  return null;
}

/**
 * The browser half is newer than the host half: the endpoint exists in this
 * bundle but not in the running host process. Only a DSH restart (or a host
 * half reload) can fix it, so the pane says so instead of repeating 404s.
 */
function hostMismatchText() {
  return t("宿主端没有加载状态采样接口（HTTP 404）。插件更新后需要重启 DSH 才能加载新的宿主端代码；重启后点「重试」。");
}

/** The plain-text snapshot the copy button puts on the clipboard. */
function snapshotText(sample, connection, freshness) {
  if (sample === null || sample === undefined) return "";
  const host = sample.host ?? {};
  const lines = [];
  const status = freshnessText(freshness);
  if (status !== null) lines.push(status);
  const confirmed = snapshotClock(confirmedAt(sample));
  if (confirmed !== null && status !== null) lines.push(t("上次确认") + " " + confirmed);
  // The clipboard snapshot intentionally excludes all address inventory/status.
  for (const [key, label] of [["identity", t("主机信息")], ["gpu", t("GPU")], ["processes", t("进程")],
    ["disks", t("磁盘")], ["diskIo", t("磁盘读写")]]) {
    const section = sample.sections?.[key];
    const state = sectionStatusText(section);
    if (state !== null) lines.push(label + ": " + state);
  }
  const head = [host.hostname ?? connection?.name ?? connection?.host, host.os, host.kernel, host.arch]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(" · ");
  if (head !== "") lines.push(head);
  if (sample.cpu !== undefined) {
    const cores = typeof sample.cpu.cores === "number" ? " (" + sample.cpu.cores + ")" : "";
    const load = Array.isArray(sample.cpu.load)
      ? "load " + sample.cpu.load.map((value) => value.toFixed(2)).join(" / ")
      : "";
    lines.push(t("CPU") + " " + formatPercent(sample.cpu.usagePercent, 1) + cores + " " + load);
  }
  (sample.gpu ?? []).forEach((gpu) => {
    const parts = [gpu.name, formatPercent(gpu.utilizationPercent), formatBytePair(gpu.memoryUsedBytes, gpu.memoryTotalBytes)];
    if (gpu.temperatureC !== null) parts.push(gpu.temperatureC + "°C");
    if (gpu.powerW !== null) parts.push(gpu.powerW + " W");
    lines.push(t("GPU") + " " + parts.join(" · "));
  });
  if (sample.memory !== undefined) {
    const memory = sample.memory;
    const used = Math.max(0, memory.totalBytes - memory.availableBytes);
    const swapUsed = Math.max(0, memory.swapTotalBytes - memory.swapFreeBytes);
    lines.push(t("内存") + " " + formatBytePair(used, memory.totalBytes)
      + (memory.swapTotalBytes > 0 ? " · swap " + formatBytePair(swapUsed, memory.swapTotalBytes) : ""));
  }
  if ((sample.disks ?? []).length > 0) {
    lines.push(t("磁盘") + " " + sample.disks.map((disk) => t("挂载于") + " " + disk.mount + " " + formatPercent(disk.usePercent)
      + " (" + formatBytePair(disk.usedBytes, disk.totalBytes) + ")").join(" · "));
  }
  if (sample.diskIo !== null && sample.diskIo !== undefined) {
    lines.push(t("磁盘读写") + " " + formatRate(sample.diskIo.readBytesPerSec) + " / " + formatRate(sample.diskIo.writeBytesPerSec));
  } else if (sample.diskIo === null && sample.sections?.diskIo?.state === "fresh") {
    lines.push(t("磁盘读写") + ": " + t("等待下一次采样计算速率。"));
  }
  if ((sample.network ?? []).length > 0) {
    lines.push(t("网络") + " " + sample.network.map((iface) => iface.name + " ↓" + formatRate(iface.rxBytesPerSec)
      + " ↑" + formatRate(iface.txBytesPerSec)).join(" · "));
  }
  if (sample.processes !== null && sample.processes !== undefined && sample.processes.top.length > 0) {
    lines.push(t("进程") + " " + sample.processes.top.map((proc) => proc.name + " " + formatPercent(proc.cpuPercent)).join(" · "));
  }
  if (status === null) lines.push(t("采样") + " " + formatClock(sample.sampledAt) + " · " + sample.sampleMs + " ms");
  return lines.join("\n");
}

export function MonitorPane(props) {
  const [paused, setPaused] = useState(false);
  const historyRef = useRef(new Map());
  const egressCache = useRef(new Map());
  return <ConnectionMonitor key={props.connection?.connectionId ?? ""} {...props}
    paused={paused} setPaused={setPaused} historyRef={historyRef} egressCache={egressCache} />;
}

function ConnectionMonitor({ api, connection, sessionId, active = true, onOpenTerminal, paused, setPaused, historyRef, egressCache }) {
  const [sample, setSample] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [hostMismatch, setHostMismatch] = useState(false);
  const [networkVerified, setNetworkVerified] = useState(false);
  const [intervalMs, setIntervalMs] = useState(readInterval);
  const epoch = useRef(0);
  const inFlightRef = useRef(false);
  const copy = useCopy();
  const connectionId = connection?.connectionId ?? null;
  const connected = connection?.connected !== false;

  useLayoutEffect(() => {
    // A visible transport loss invalidates the old token even if this
    // connection ID survives the reconnect. A fresh status sample restores it.
    setNetworkVerified(false);
  }, [connected]);

  useLayoutEffect(() => {
    setBusy(false);
    return () => {
      epoch.current++;
      inFlightRef.current = false;
    };
  }, [api, active, paused, connected]);

  const remember = useCallback((id, value) => {
    if (id === null || value?.supported !== true || value.freshness === "stale"
      || (value.sections?.base && value.sections.base.state !== "fresh")) return;
    const sampledAt = confirmedAt(value);
    if (sampledAt == null) return;
    const store = historyRef.current;
    let entry = store.get(id);
    if (entry === undefined) {
      entry = { cpu: [], rx: [], sampledAt: null };
      store.set(id, entry);
    }
    // Optional sections can arrive on a later response without a new base sample.
    if (entry.sampledAt === sampledAt) return;
    entry.sampledAt = sampledAt;
    if (typeof value.cpu?.usagePercent === "number") pushPoint(entry.cpu, value.cpu.usagePercent);
    if (Array.isArray(value.network)) {
      // Warm-up samples have no rate yet; pushing a 0 there would draw a dip
      // the host never observed.
      const rates = value.network.map((iface) => iface.rxBytesPerSec).filter((rate) => typeof rate === "number");
      if (rates.length > 0) pushPoint(entry.rx, rates.reduce((sum, rate) => sum + rate, 0));
    }
  }, [historyRef]);

  const refresh = useCallback(async (force = false) => {
    if (!active || connectionId === null || (paused && !force) || inFlightRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const request = epoch.current;
    inFlightRef.current = true;
    setBusy(true);
    try {
      const value = await api.systemStats(connectionId, force);
      if (request !== epoch.current) return;
      remember(connectionId, value);
      setSample(value);
      if (value.freshness !== "stale" && (!value.sections?.base || value.sections.base.state === "fresh")) {
        setNetworkVerified(connected);
      }
      setError(null);
      setHostMismatch(false);
    } catch (cause) {
      if (request !== epoch.current) return;
      if (cause?.code === "connection-lost" || hostMethodMissing(cause)) setNetworkVerified(false);
      if (hostMethodMissing(cause)) {
        setHostMismatch(true);
        setError({ code: "host-method-missing", message: hostMismatchText() });
      } else {
        setError({ code: cause?.code ?? "monitor-failed", message: cause?.message ?? String(cause) });
      }
    } finally {
      if (request === epoch.current) {
        inFlightRef.current = false;
        setBusy(false);
      }
    }
  }, [api, connectionId, active, paused, connected, remember]);

  useEffect(() => {
    if (!active || connectionId === null) return undefined;
    const tick = () => { void refresh(); };
    if (!paused && !hostMismatch) tick();
    const timer = paused ? undefined : setInterval(tick, hostMismatch ? HOST_MISMATCH_RETRY_MS : intervalMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
      else {
        epoch.current++;
        inFlightRef.current = false;
        setBusy(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [connectionId, active, paused, intervalMs, hostMismatch, refresh]);

  const changeInterval = useCallback((next) => {
    if (!INTERVALS.includes(next)) return;
    setIntervalMs(next);
    writeInterval(next);
  }, []);

  const sections = sample?.sections;
  const freshness = sample?.supported === true
    ? (!connected || error !== null || sections?.base?.state === "stale" ? "stale" : sample.freshness)
    : undefined;
  const copySnapshot = useCallback(async () => {
    const text = snapshotText(sample, connection, freshness);
    if (text === "") return;
    const request = epoch.current;
    const ok = await copy(text);
    if (request !== epoch.current) return;
    if (ok) toast(t("快照已复制"));
    else toast(t("复制失败，请手动选择文本。"), { tone: "error" });
  }, [sample, connection, freshness, copy]);

  const history = connectionId === null ? undefined : historyRef.current.get(connectionId);
  const cpu = sample?.cpu;
  const memory = sample?.memory;
  const gpus = Array.isArray(sample?.gpu) ? sample.gpu : [];
  const disks = Array.isArray(sample?.disks) ? sample.disks : [];
  const interfaces = Array.isArray(sample?.network) ? sample.network : [];
  const processes = sample?.processes ?? null;
  const backoff = error?.code === "probe-backoff";
  const waiting = busy && sample === null && error === null;
  const hostName = sample?.host?.hostname ?? connection?.name ?? connection?.host ?? DASH;
  // WHO answers, next to WHERE: "tangdz@web-prod-03" plus that account's home.
  // Two SSH accounts on one host are otherwise identical here, and the home
  // path is what tells an operator where their files land. A host that cannot
  // report the account (older probe, no passwd entry) simply has no line.
  const remoteUser = typeof sample?.host?.user === "string" && sample.host.user !== "" ? sample.host.user : null;
  const remoteHome = typeof sample?.host?.home === "string" && sample.host.home !== "" ? sample.host.home : null;
  // The home alone would name no account, so it only rides along with the user.
  const remoteLogin = remoteUser === null
    ? ""
    : [hostName === DASH ? remoteUser : remoteUser + "@" + hostName, remoteHome]
      .filter((part) => part !== null)
      .join(" · ");
  const identity = [sample?.host?.os, sample?.host?.kernel, sample?.host?.arch]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(" · ");
  // One ownership rule for the whole panel: the pane resolver, the close-tab
  // action and this counter must agree on whose terminal is whose.
  const terminalCount = (connection?.terminals ?? []).filter((terminal) => isMineTerminal(terminal, sessionId)).length;
  const warnings = (sample?.warnings ?? []).map(warningText).filter((text) => text !== null);
  const baseSection = freshness === "stale" && sections?.base?.state !== "stale"
    ? { state: "stale" } : sections?.base;
  const baseStatus = sectionStatusText(baseSection);
  const addressInventory = sample?.networkAddresses;
  const addressSection = sections?.addresses;
  // The legacy inventory shape represents pending as unavailable. In upgraded
  // responses render only the canonical state, without hiding opt-in egress.
  const showInventory = addressSection?.state !== "pending" || addressInventory?.state !== "unavailable";
  // With inventory, keep the established wording and present the cause nearby.
  const addressStatusShown = (addressSection?.state === "stale" && addressInventory?.state === "stale")
    || (addressSection?.state === "unavailable" && addressInventory?.state === "unavailable");

  let status = "";
  if (paused) status = t("已暂停");
  else if (backoff) status = error.message;
  else if (sample !== null && freshness !== "stale" && freshness !== "partial") {
    status = t("采样") + " " + formatClock(sample.sampledAt) + " · " + sample.sampleMs + " ms";
  } else if (error !== null) status = error.message;

  return (
    <div className="sp-monitor sp-scroll" data-dsh-ssh-panel-monitor="true">
      <header className="sp-monitor__head">
        <div className="sp-monitor__identity">
          <div className="sp-monitor__host sp-truncate" title={hostName}>{hostName}</div>
          {remoteLogin !== "" && <div className="sp-monitor__sub sp-truncate" title={remoteLogin}>{remoteLogin}</div>}
          {identity !== "" && <div className="sp-monitor__sub sp-truncate" title={identity}>{identity}</div>}
          <SectionNote section={sections?.identity} label={t("主机信息")} />
          {typeof sample?.host?.uptimeSeconds === "number" && (
            <div className="sp-monitor__sub">{t("在线")} {formatUptime(sample.host.uptimeSeconds)}</div>
          )}
        </div>
        <div className="sp-monitor__actions">
          {paused && <Badge tone="warn">{t("已暂停")}</Badge>}
          <IconButton icon="refresh-outline" label={t("刷新")} size="sm" aria-busy={busy} disabled={connectionId === null || busy} onClick={() => { void refresh(true); }} />
          <IconButton
            icon={paused ? "play-outline" : "pause-outline"}
            label={paused ? t("继续采样") : t("暂停采样")}
            size="sm"
            active={paused}
            onClick={() => setPaused((value) => !value)}
          />
        </div>
      </header>

      {error !== null && !backoff && (
        <ErrorNote action={<Button variant="ghost" size="sm" onClick={() => { void refresh(true); }}>{t("重试")}</Button>}>
          {error.message}
        </ErrorNote>
      )}

      {sample?.supported === true && (
        <SampleNotice sample={sample} freshness={freshness} reason={error === null ? probeReasonText(sections?.base?.reason) : null} />
      )}

      {waiting && (
        <div className="sp-liststate"><span className="sp-spinner" aria-hidden="true" />{t("正在采样…")}</div>
      )}

      {sample !== null && sample.supported !== true && (
        <EmptyState
          icon="gauge-outline"
          title={t("这台设备暂不支持状态采集")}
          text={unsupportedText(sample)}
          action={typeof onOpenTerminal === "function"
            ? <Button variant="secondary" size="sm" onClick={onOpenTerminal}>{t("切到终端查看")}</Button>
            : undefined}
        />
      )}

      {warnings.map((text) => <Notice key={text}>{text}</Notice>)}

      {sample !== null && sample.supported === true && (
        <div className="sp-monitor__cards">
          {(cpu !== undefined || baseStatus !== null) && (
            <Card
              className="sp-monitor__card"
              title={t("CPU")}
              action={cpu !== undefined ? (
                <span className="sp-monitor__metricrow">
                  <span className="sp-monitor__spark-sm">
                    <Sparkline values={history?.cpu ?? []} max={100} height={16} className="sp-spark--sm" label={t("CPU 占用趋势")} />
                  </span>
                  <span className="sp-monitor__metric sp-mono">{formatPercent(cpu.usagePercent, 1)}</span>
                </span>
              ) : undefined}
            >
              <SectionNote section={baseSection} showDetails={false} />
              {cpu !== undefined && <>
                <div className="sp-monitor__row">
                  <span className="sp-quiet">{t("负载")}</span>
                  <span className="sp-mono">
                    {Array.isArray(cpu.load) ? cpu.load.map((value) => value.toFixed(2)).join(" / ") : DASH}
                  </span>
                  <span className="sp-spacer" />
                  <span className="sp-mono">{typeof cpu.cores === "number" ? cpu.cores : DASH} {t("核")}</span>
                </div>
                <CoreBars values={cpu.perCore ?? []} />
                {cpu.model !== null && cpu.model !== undefined && (
                  <div className="sp-quiet sp-truncate" title={cpu.model}>{cpu.model}</div>
                )}
                {sample.warmingUp === true && (
                  <div className="sp-quiet">{t("采样间隔尚未完成，占用率与速率稍后出现。")}</div>
                )}
              </>}
            </Card>
          )}

          {(gpus.length > 0 || (sectionStatusText(sections?.gpu) !== null && sections.gpu.reason !== "not-supported")) && (
            <Card
              className="sp-monitor__card"
              title={t("GPU")}
              action={gpus.length > 1 ? <Badge tone="neutral">{gpus.length}</Badge> : undefined}
            >
              <SectionNote section={sections?.gpu} />
              {gpus.map((gpu) => {
                const ratio = gpu.memoryTotalBytes !== null && gpu.memoryUsedBytes !== null && gpu.memoryTotalBytes > 0
                  ? (gpu.memoryUsedBytes / gpu.memoryTotalBytes) * 100
                  : null;
                return (
                  <div className="sp-monitor__gpu" key={gpu.index}>
                    <div className="sp-monitor__row">
                      <span className="sp-truncate" title={gpu.name}>{gpu.name}</span>
                      <span className="sp-spacer" />
                      <span className="sp-mono">{formatPercent(gpu.utilizationPercent)}</span>
                    </div>
                    {ratio !== null && (
                      <ProgressBar value={gpu.memoryUsedBytes} max={gpu.memoryTotalBytes} tone={usageTone(ratio)} label={t("显存")} />
                    )}
                    <div className="sp-monitor__row sp-quiet">
                      <span className="sp-mono">{formatBytePair(gpu.memoryUsedBytes, gpu.memoryTotalBytes)}</span>
                      <span className="sp-spacer" />
                      {gpu.temperatureC !== null && <span className="sp-mono">{gpu.temperatureC}°C</span>}
                      {gpu.powerW !== null && <span className="sp-mono">{gpu.powerW} W</span>}
                    </div>
                  </div>
                );
              })}
            </Card>
          )}

          {memory === undefined && baseStatus !== null && (
            <Card className="sp-monitor__card" title={t("内存")}>
              <SectionNote section={baseSection} showDetails={false} />
            </Card>
          )}
          {memory !== undefined && (
            <Card
              className="sp-monitor__card"
              title={t("内存")}
              action={
                <span className="sp-monitor__metric sp-mono">
                  {formatPercent(memory.totalBytes > 0 ? ((memory.totalBytes - memory.availableBytes) / memory.totalBytes) * 100 : null)}
                </span>
              }
            >
              <SectionNote section={baseSection} showDetails={false} />
              <ProgressBar
                value={Math.max(0, memory.totalBytes - memory.availableBytes)}
                max={memory.totalBytes}
                tone={usageTone(memory.totalBytes > 0 ? ((memory.totalBytes - memory.availableBytes) / memory.totalBytes) * 100 : null)}
                label={t("内存")}
              />
              <div className="sp-monitor__row">
                <span className="sp-quiet">{t("已用")}</span>
                <span className="sp-mono">{formatBytePair(memory.totalBytes - memory.availableBytes, memory.totalBytes)}</span>
                <span className="sp-spacer" />
                <span className="sp-quiet">{t("缓存")}</span>
                <span className="sp-mono">{formatBytes(memory.cachedBytes)}</span>
              </div>
              <div className="sp-monitor__row">
                <span className="sp-quiet">Swap</span>
                <span className="sp-mono">
                  {memory.swapTotalBytes > 0
                    ? formatBytePair(memory.swapTotalBytes - memory.swapFreeBytes, memory.swapTotalBytes)
                    : t("未启用")}
                </span>
              </div>
            </Card>
          )}

          <Card className="sp-monitor__card" title={t("磁盘")}>
            <SectionNote section={sections?.disks} label={t("挂载点")} />
            {disks.length === 0 && sectionStatusText(sections?.disks) === null && <div className="sp-quiet">{t("没有可读取的挂载点。")}</div>}
            {disks.map((disk) => (
              <div className="sp-monitor__disk" key={disk.mount}>
                <div className="sp-monitor__row">
                  <span className="sp-mono sp-truncate" title={disk.device + " · " + disk.mount}>{disk.mount}</span>
                  <span className="sp-spacer" />
                  <span className="sp-quiet sp-mono">{formatBytePair(disk.usedBytes, disk.totalBytes)}</span>
                  <span className="sp-mono">{formatPercent(disk.usePercent)}</span>
                </div>
                <ProgressBar
                  value={disk.usedBytes}
                  max={disk.totalBytes}
                  tone={usageTone(disk.usePercent)}
                  label={disk.mount + " " + formatPercent(disk.usePercent)}
                />
              </div>
            ))}
            <SectionNote section={sections?.diskIo} label={t("磁盘读写")} />
            {sections?.diskIo?.state === "fresh" && sample.diskIo === null && (
              <div className="sp-quiet">{t("磁盘读写")}: {t("等待下一次采样计算速率。")}</div>
            )}
            {sample.diskIo !== null && sample.diskIo !== undefined && (
              <div className="sp-monitor__row sp-quiet">
                <span>{t("读写")}</span>
                <span className="sp-mono">{t("读")} {formatRate(sample.diskIo.readBytesPerSec)}</span>
                <span className="sp-mono">{t("写")} {formatRate(sample.diskIo.writeBytesPerSec)}</span>
              </div>
            )}
          </Card>

          <Card className="sp-monitor__card" title={t("网络")}>
            <SectionNote section={baseSection} showDetails={false} />
            <NetworkAddresses api={api} active={active} connectionId={connectionId} egressCache={egressCache}
              transportId={connected && networkVerified ? (sample.networkTransportId ?? null) : null}
              inventory={showInventory ? addressInventory : undefined} stale={!connected || !networkVerified || error !== null
                || addressSection?.state === "stale"} />
            {addressStatusShown
              ? <SectionNote section={addressSection} reasonOnly />
              : <SectionNote section={addressSection} label={t("网卡地址")} />}
            {interfaces.length === 0 && baseStatus === null && <div className="sp-quiet">{t("没有网络接口数据。")}</div>}
            {interfaces.map((iface) => (
              <div className="sp-monitor__row" key={iface.name}>
                <span className="sp-mono sp-truncate">{iface.name}</span>
                <span className="sp-spacer" />
                <span className="sp-mono">↓ {formatRate(iface.rxBytesPerSec)}</span>
                <span className="sp-quiet sp-mono">↑ {formatRate(iface.txBytesPerSec)}</span>
              </div>
            ))}
            <Sparkline values={history?.rx ?? []} label={t("接收速率趋势")} />
          </Card>

          <Card className="sp-monitor__card" title={t("进程")} action={processes?.top.length > 0 ? <span className="sp-quiet">{t("按 CPU 排序")}</span> : undefined}>
            <SectionNote section={sections?.processes} />
            {processes === null || processes.top.length === 0 ? (
              sectionStatusText(sections?.processes) === null && <div className="sp-quiet">{t("这台设备的 ps 读不到进程占用。")}</div>
            ) : (
              processes.top.map((proc) => (
                <div className="sp-monitor__row" key={proc.pid}>
                  <span className="sp-truncate" title={proc.name + " · " + proc.pid}>{proc.name}</span>
                  <span className="sp-spacer" />
                  <span className="sp-quiet sp-mono sp-monitor__num">{proc.pid}</span>
                  <span className="sp-mono sp-monitor__num">{formatPercent(proc.cpuPercent)}</span>
                  <span className="sp-quiet sp-mono sp-monitor__num">{formatPercent(proc.memPercent)}</span>
                </div>
              ))
            )}
            {processes !== null && processes.total !== null && (
              <div className="sp-monitor__row sp-quiet">
                <span>{t("线程")} {processes.total}</span>
                <span className="sp-spacer" />
                <span>{t("运行中")} {processes.running ?? DASH}</span>
              </div>
            )}
            {processes?.top.length > 0 && <div className="sp-quiet">{t("进程 CPU 占比是生命周期平均（ps），不是瞬时值。")}</div>}
          </Card>

          <Card className="sp-monitor__card" title={t("连接")}>
            <Stat label={t("服务器")} value={connection?.name ?? connection?.host ?? DASH} />
            <Stat
              label={t("地址")}
              mono
              value={connection === undefined || connection === null
                ? DASH
                : connection.username + "@" + connection.host + ":" + connection.port}
            />
            <Stat label={t("本对话终端")} value={String(terminalCount)} />
            <Stat label={t("采样往返")} mono value={sample.sampleMs + " ms"} />
          </Card>
        </div>
      )}

      <footer className="sp-monitor__foot">
        {status !== "" && <>
          <span className="sp-monitor__dot" data-tone={paused || error !== null ? "warn" : "ok"} aria-hidden="true" />
          <span className="sp-quiet sp-truncate">{status}</span>
        </>}
        <span className="sp-spacer" />
        <SegmentedControl
          className="sp-monitor__interval"
          value={intervalMs}
          onChange={changeInterval}
          items={INTERVAL_ITEMS}
          label={t("采样间隔")}
        />
        <IconButton icon="copy-outline" label={t("复制快照")} size="sm" disabled={sample === null || sample.supported !== true} onClick={() => { void copySnapshot(); }} />
      </footer>
    </div>
  );
}
