import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const { act, createElement: h } = React;
const dir = mkdtempSync(join(tmpdir(), "ssh-pane-async-"));
const dom = new JSDOM("<div id=root></div>", { pretendToBeVisual: true });
const saved = new Map();
function globalValue(key, value) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

function deferred(queue, ...args) {
  const request = Promise.withResolvers();
  queue.push({ ...request, args });
  return request.promise;
}

test("delayed monitor and log requests stay with their originating pane and selection", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Node", "getComputedStyle"]) {
    globalValue(key, key === "window" ? dom.window : dom.window[key]);
  }
  globalValue("requestAnimationFrame", dom.window.requestAnimationFrame.bind(dom.window));
  globalValue("cancelAnimationFrame", dom.window.cancelAnimationFrame.bind(dom.window));
  globalValue("IS_REACT_ACT_ENVIRONMENT", true);
  globalValue("localStorage", { getItem: () => null });
  const bundle = join(dir, "panes.cjs");
  buildSync({
    stdin: { contents: [
      "export { MonitorPane } from '../../../../src/client/features/monitor/monitor-pane.jsx';",
      "export { LogsPane } from '../../../../src/client/features/logs/logs-pane.jsx';",
      "export { ConfirmHost, ToastHost } from '../../../../src/client/ui/kit.jsx';"
    ].join("\n"), resolveDir: import.meta.dirname },
    outfile: bundle, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    loader: { ".css": "text" }, external: [require.resolve("react"), require.resolve("react-dom")],
    alias: { react: require.resolve("react"), "react-dom": require.resolve("react-dom") }
  });
  const { MonitorPane, LogsPane, ToastHost, ConfirmHost } = require(bundle);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(document.getElementById("root"));
  const button = (label) => document.querySelector(`[aria-label="${label}"]`);
  const click = (element) => act(async () => element.click());
  const settle = (request, value) => act(async () => request.resolve(value));
  const fail = (request, error) => act(async () => request.reject(new Error(error)));
  const text = () => document.body.textContent;

  await t.test("monitor isolates automatic, manual, hidden and paused requests and copied feedback", async () => {
    const samples = [], copies = [];
    const api = { systemStats: (...args) => deferred(samples, ...args) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (value) => deferred(copies, value) } });
    const render = (id, active = true) => act(async () => root.render(h(React.Fragment, null,
      h(MonitorPane, { api, active, connection: { connectionId: id, host: id, username: "user", port: 22 } }), h(ToastHost))));
    const snapshot = (hostname) => ({ supported: true, sampledAt: Date.now(), sampleMs: 8, host: { hostname } });
    await render("alpha");
    await render("beta");
    assert.deepEqual(samples.map((item) => item.args[0]), ["alpha", "beta"]);
    await fail(samples[0], "alpha failure");
    assert.equal(button("刷新").disabled, true);
    assert.doesNotMatch(text(), /alpha failure/);
    await settle(samples[1], snapshot("B snapshot"));
    await click(button("复制快照"));
    assert.match(copies[0].args[0], /B snapshot/);
    await click(button("刷新"));
    assert.deepEqual(samples[2].args, ["beta", true]);
    await render("gamma");
    assert.equal(button("复制快照").disabled, true);
    await settle(copies[0]);
    await settle(samples[2], snapshot("late B"));
    assert.equal(button("刷新").disabled, true);
    assert.doesNotMatch(text(), /late B|B snapshot|快照已复制/);
    await click(button("暂停采样"));
    assert.equal(button("刷新").disabled, false);
    await fail(samples[3], "paused failure");
    assert.doesNotMatch(text(), /paused failure|正在采样/);
    await click(button("刷新"));
    await settle(samples[4], snapshot("paused G"));
    assert.match(text(), /paused G/);
    await click(button("继续采样"));
    await render("gamma", false);
    await render("gamma");
    await settle(samples[5], snapshot("hidden G"));
    assert.equal(button("刷新").disabled, true);
    assert.doesNotMatch(text(), /hidden G/);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    await fail(samples[6], "hidden document failure");
    assert.equal(button("刷新").disabled, false);
    assert.doesNotMatch(text(), /hidden document failure/);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    await settle(samples[7], snapshot("current G"));
    assert.match(text(), /current G/);
  });

  await t.test("partial and stale results label missing readings and never duplicate trends", async () => {
    const samples = [], copies = [];
    const api = { systemStats: (...args) => deferred(samples, ...args) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (value) => deferred(copies, value) } });
    const connection = { connectionId: "degraded", host: "server", username: "user", port: 22 };
    const render = () => act(async () => root.render(h(MonitorPane, { api, connection })));
    const trend = (label) => document.querySelector(`svg[aria-label="${label}"] polyline`)?.getAttribute("points").split(" ");
    const summary = () => document.querySelector(".sp-monitor__freshness");
    const at = "2026-11-18T08:15:20.000Z";
    const retryAt = "2026-11-18T08:15:24.000Z";
    const address = "10.20.30.40";
    const stamp = (state, sampledAt = null, reason) => ({ state, sampledAt, reason });
    const makeSample = (freshness, sections, sampledAt = at) => ({
      supported: true, freshness, sections, sampledAt, sampleMs: 8,
      cpu: { usagePercent: 41.6, load: null },
      network: [{ name: "lan0", rxBytesPerSec: 1024, txBytesPerSec: null }],
      gpu: [], disks: [], diskIo: null, processes: null,
      networkAddresses: { state: "unavailable", addresses: [], sampledAt: null }
    });
    await render();
    await settle(samples[0], makeSample("partial", {
      base: stamp("fresh", at), identity: stamp("pending"), gpu: stamp("pending"),
      disks: stamp("unavailable", null, "probe-exec-failed"), diskIo: stamp("pending"),
      processes: stamp("unavailable", null, "probe-command-timeout"), addresses: stamp("pending")
    }));
    assert.equal(summary().dataset.freshness, "partial");
    assert.match(summary().textContent, /部分指标未更新.*上次确认/);
    assert.equal(summary().querySelector("time").dateTime, at);
    assert.match(text(), /41[.]6%/);
    assert.match(text(), /GPU等待采集/);
    assert.match(text(), /主机信息: 等待采集/);
    assert.match(text(), /挂载点: 暂时无法采集远端采样命令失败/);
    assert.match(text(), /磁盘读写: 等待采集/);
    assert.match(text(), /网卡地址: 等待采集/);
    assert.match(text(), /进程暂时无法采集远端采样命令超时/);
    assert.doesNotMatch(text(), /没有可读取的挂载点|ps 读不到|暂时无法读取网卡 IP 地址|\b0%|↑ 0/);
    assert.equal(trend("CPU 占用趋势").length, 1);
    assert.equal(trend("接收速率趋势").length, 1);

    await click(button("暂停采样"));
    await click(button("刷新"));
    assert.deepEqual(samples[1].args, ["degraded", true]);
    const live = makeSample("live", { base: stamp("fresh", at),
      gpu: { ...stamp("unavailable", null, "not-supported"), retryAt },
      processes: { ...stamp("unavailable", null, "not-supported"), retryAt },
      diskIo: stamp("fresh", at)
    });
    live.networkAddresses = { state: "ok", sampledAt: at,
      addresses: [{ address, family: 4, interface: "lan0", prefixLength: 24, kind: "private" }] };
    await settle(samples[1], live);
    assert.equal(summary(), null);
    assert.doesNotMatch(text(), /GPU|可重试时间/, "known unsupported sections do not show retry eligibility");
    assert.match(text(), /磁盘读写: 等待下一次采样计算速率。/);
    assert.equal(trend("CPU 占用趋势").length, 1, "optional update reuses the exact base timestamp");
    assert.equal(trend("接收速率趋势").length, 1);
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.equal(samples.length, 2, "optional work and visibility do not create a follow-up fetch while paused");

    await click(button("刷新"));
    const stale = { ...live, freshness: "stale", sections: {
      base: { ...stamp("stale", at, "probe-open-timeout"), retryAt },
      gpu: { ...stamp("stale", at, "probe-busy"), retryAt },
      addresses: { ...stamp("stale", at, "probe-busy"), retryAt }
    }, networkAddresses: { ...live.networkAddresses, state: "stale" } };
    await settle(samples[2], stale);
    assert.equal(summary().dataset.freshness, "stale");
    assert.match(summary().textContent, /正在显示上次快照.*打开 SSH 采样通道超时/);
    assert.deepEqual([...summary().querySelectorAll("time")].map((time) => time.dateTime), [at, retryAt]);
    assert.match(text(), /GPU未更新/);
    const optionalRetry = [...document.querySelectorAll(".sp-monitor__section-note time")].filter((time) => time.dateTime === retryAt);
    assert.equal(optionalRetry.length, 2, "GPU and address failures show their retry eligibility");
    assert.ok(optionalRetry.every((time) => time.parentElement.textContent.startsWith("可重试时间")));
    assert.match(text(), /内存未更新/, "base section failure still labels an absent memory card");
    assert.match(text(), /41[.]6%/);
    assert.equal(trend("CPU 占用趋势").length, 1);
    assert.equal(trend("接收速率趋势").length, 1);
    await click(button("复制快照"));
    await settle(copies[0]);
    assert.match(copies[0].args[0], /正在显示上次快照\n上次确认/);
    assert.doesNotMatch(copies[0].args[0], /10[.]20[.]30[.]40|网卡地址/);

    await click(button("继续采样"));
    const next = "2026-11-18T08:15:29.000Z";
    await settle(samples[3], makeSample("live", { base: stamp("fresh", next) }, next));
    assert.equal(trend("CPU 占用趋势").length, 2);
    assert.equal(trend("接收速率趋势").length, 2);
  });

  await t.test("network addresses render independently and egress detects only after consent", async () => {
    const samples = [], egress = [], copies = [];
    const api = {
      systemStats: (...args) => deferred(samples, ...args),
      detectPublicEgress: (...args) => deferred(egress, ...args)
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value) => copies.push(value) } });
    const render = (id, connected = true, active = true, client = api) => act(async () => root.render(h(React.Fragment, null,
      h(MonitorPane, { api: client, active, connection: { connectionId: id, connected, host: id, username: "user", port: 22 } }), h(ToastHost))));
    const byText = (label) => [...document.querySelectorAll("button")].find((node) => node.textContent === label);
    const addressArea = () => document.querySelector(".sp-monitor__addresses");
    const now = () => new Date().toISOString();
    const basic = () => ({ supported: true, sampledAt: now(), sampleMs: 6, network: [] });
    const entry = (address, family, iface, prefixLength, kind) => ({ address, family, interface: iface, prefixLength, kind });
    const rows = [
      entry("192.168.1.24", 4, "eth0", 24, "private"),
      entry("203.0.113.25", 4, "eth0", 25, "public"),
      entry("fd7a:115c:a1e0:0:1234:abcd:9876:1234", 6, "tailscale0", 128, "tailscale")
    ];
    const sample = (networkTransportId, addresses = rows, state = "ok") => ({
      ...basic(), networkTransportId, networkAddresses: { state, sampledAt: now(), addresses }
    });
    const result = (address, networkTransportId, checkedAt = now()) => ({ address, family: 4, networkTransportId, checkedAt });
    const open = async () => click(byText("重新检测") ?? byText("检测公网出口"));
    const confirm = async () => click(byText("确认检测"));

    await render("network-alpha");
    await settle(samples.at(-1), sample("alpha-client-1"));
    assert.equal(egress.length, 0);
    const live = addressArea().querySelector("[role=status]");
    assert.equal(live.textContent, "");
    assert.match(addressArea().querySelector("dl").textContent, /内网 IP192.168.1.24eth0.*公网网卡 IP203.0.113.25网卡地址/);
    assert.match(text(), /没有网络接口数据/);
    const details = addressArea().querySelector("details");
    assert.equal(details.open, false);
    await click(details.querySelector("summary"));
    assert.equal(details.open, true);
    assert.match(details.textContent, /tailscale0.*[/]128.*IPv6 · Tailscale/);
    await click(button(`复制 IP ${rows[2].address}`));
    assert.deepEqual(copies, [rows[2].address], "copy only the IP, without CIDR or interface name");
    await click(button("复制快照"));
    assert.doesNotMatch(copies[1], /192.168.1.24|203.0.113.25/);

    await open();
    assert.match(addressArea().textContent, /api64.ipify.org.*看到这次请求的公网出口 IP/);
    assert.equal(egress.length, 0, "opening the disclosure must not send a request");
    await click(byText("取消"));
    assert.equal(egress.length, 0);
    await open();
    await confirm();
    assert.deepEqual(egress[0].args, ["network-alpha", "alpha-client-1"]);
    assert.match(live.textContent, /正在检测公网出口/);
    await settle(egress[0], result("198.51.100.30", "alpha-client-1"));
    assert.equal(addressArea().querySelector("[role=status]"), live);
    assert.match(live.textContent, /公网出口检测完成.*198.51.100.30/);
    assert.match(addressArea().textContent, /公网网卡 IP203.0.113.25.*公网出口 IP198.51.100.30.*检测于/);
    await click(button("刷新"));
    const staleInventory = sample("alpha-client-1", rows, "stale");
    await settle(samples.at(-1), staleInventory);
    assert.match(addressArea().textContent, /网卡地址未更新 · 上次采集/);
    const staleTime = addressArea().querySelector("time");
    assert.equal(staleTime.dateTime, staleInventory.networkAddresses.sampledAt);
    assert.equal(staleTime.textContent, new Date(staleTime.dateTime).toLocaleString("zh-CN",
      { dateStyle: "short", timeStyle: "medium" }), "stale inventory shows the date even for today");
    assert.equal(egress.length, 1, "refresh does not test egress");

    await open();
    await confirm();
    await act(async () => egress[1].reject(Object.assign(new Error("irrelevant raw error"), { code: "egress-timeout" })));
    assert.match(addressArea().textContent, /198[.]51[.]100[.]30.*公网出口检测超时/);
    assert.doesNotMatch(addressArea().textContent, /irrelevant raw error/);
    await open();
    await confirm();
    await settle(egress[2], result("198.51.100.30", "alpha-client-1", new Date(Date.now() - 301_000).toISOString()));
    assert.match(addressArea().textContent, /198.51.100.30.*上次检测/);

    await open();
    await render("network-alpha", false);
    assert.equal(byText("确认检测"), undefined, "disconnect retires a pending confirmation");
    assert.equal(byText("重新检测"), undefined);
    await render("network-alpha");
    assert.equal(byText("重新检测"), undefined, "same ID reconnect requires a fresh sample");
    await settle(samples.at(-1), sample("alpha-client-2"));
    assert.equal(byText("确认检测"), undefined);
    assert.equal(egress.length, 3);
    await open();
    await confirm();
    assert.deepEqual(egress[3].args, ["network-alpha", "alpha-client-2"]);
    await click(button("刷新"));
    await settle(samples.at(-1), sample("alpha-client-3"));
    await settle(egress[3], result("198.51.100.31", "alpha-client-2"));
    assert.doesNotMatch(addressArea().textContent, /198.51.100.31/);
    await open();
    await confirm();
    await render("network-beta");
    await settle(samples.at(-1), sample("beta-client", [], "unavailable"));
    await settle(egress[4], result("198.51.100.32", "alpha-client-3"));
    assert.match(addressArea().textContent, /暂时无法读取网卡 IP 地址/);
    assert.doesNotMatch(addressArea().textContent, /198.51.100.(30|32)|192.168.1.24/);

    await open();
    await confirm();
    await fail(egress[5], "HTTP 404");
    assert.match(addressArea().textContent, /当前宿主不支持公网出口检测/);
    assert.equal(byText("检测公网出口"), undefined);
    await render("network-legacy");
    await settle(samples.at(-1), { ...basic(), network: [{ name: "lan0", rxBytesPerSec: 1024, txBytesPerSec: 256 }] });
    assert.equal(addressArea(), null, "old hosts omit inventory and the transport token");
    assert.match(text(), /lan0.*↓.*↑/);
  });

  await t.test("log switching, closing and deletion retire obsolete reads, searches and busy states", async () => {
    const rows = ["alpha", "beta"].map((id) => ({ sessionId: id, name: id, bytes: 20, startedAt: 0 }));
    const reads = [], searches = [], deletes = [];
    const api = {
      sessionLogList: async () => ({ enabled: true, logs: [...rows] }),
      sessionLogRead: (...args) => deferred(reads, ...args),
      sessionLogSearch: (...args) => deferred(searches, ...args),
      sessionLogDelete: (id) => deferred(deletes, id).then(() => rows.splice(rows.findIndex((log) => log.sessionId === id), 1))
    };
    await act(async () => root.render(h(React.Fragment, null, h(LogsPane, { api }), h(ConfirmHost))));
    const row = (id) => [...document.querySelectorAll(".sp-row")].find((node) => node.querySelector(".sp-row__title").textContent === id);
    const page = (data, eof = true) => ({ data, size: 20, startOffset: 0, nextOffset: 10, eof });
    const query = async (value) => {
      const input = document.querySelector("input[placeholder]");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      await act(async () => { setter.call(input, value); input.dispatchEvent(new window.Event("input", { bubbles: true })); });
    };
    await click(row("alpha"));
    await click(row("beta"));
    await fail(reads[0], "stale alpha read");
    assert.equal(button("搜索").disabled, true);
    await settle(reads[1], page("body B"));
    assert.match(text(), /body B/);
    assert.doesNotMatch(text(), /stale alpha read/);
    await query("old");
    await click(button("搜索"));
    await query("new");
    await click(button("搜索"));
    assert.deepEqual(searches.map((request) => request.args.slice(0, 2)), [["beta", "old"], ["beta", "new"]]);
    await settle(searches[0], { hits: [{ line: "older result", offset: 0 }] });
    assert.equal(button("搜索").disabled, true);
    assert.doesNotMatch(text(), /older result/);
    await settle(searches[1], { hits: [{ line: "newer result", offset: 1 }] });
    assert.match(text(), /newer result/);
    await click(button("搜索"));
    await click(row("alpha"));
    assert.doesNotMatch(text(), /body B|newer result/);
    await fail(searches[2], "B search failure");
    assert.equal(button("搜索").disabled, true);
    assert.doesNotMatch(text(), /B search failure/);
    await settle(reads[2], page("body A", false));
    await click([...document.querySelectorAll("button")].find((node) => node.textContent === "继续加载"));
    assert.deepEqual(reads[3].args.slice(0, 2), ["alpha", 10]);
    await click(button("关闭日志"));
    await settle(reads[3], page("late append"));
    assert.equal(button("关闭日志"), null);
    assert.doesNotMatch(text(), /late append/);
    await click(row("alpha"));
    await click(row("alpha").querySelector("button[aria-label]"));
    const confirm = () => [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent === "删除");
    await click(confirm());
    assert.deepEqual(deletes[0].args, ["alpha"]);
    await click(row("beta"));
    await settle(deletes[0]);
    assert.equal(row("alpha"), undefined);
    assert.equal(button("搜索").disabled, true);
    await settle(reads[4], page("deleted recording"));
    await settle(reads[5], page("surviving B"));
    assert.match(text(), /surviving B/);
    assert.doesNotMatch(text(), /deleted recording/);
    await click(button("下载为文本"));
    await click(button("关闭日志"));
    await settle(reads[6], page("cancelled download", false));
    assert.equal(reads.length, 7, "a closed download must not fetch its next chunk");
    await click(row("beta"));
    await click(row("beta").querySelector("button[aria-label]"));
    await click(confirm());
    await settle(deletes[1]);
    await settle(reads[7], page("late deleted B"));
    assert.equal(button("关闭日志"), null);
    assert.doesNotMatch(text(), /late deleted B/);
  });
});
