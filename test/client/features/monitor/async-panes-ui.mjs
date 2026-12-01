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
