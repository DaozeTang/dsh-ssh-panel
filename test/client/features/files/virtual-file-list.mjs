import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { fileRowKeyboardTarget, fileRowWindow, scrollTopForFileRow } from "../../../../src/client/features/files/virtual-file-rows.js";

const { createElement: el, useRef } = React;

test("fixed-height window includes partially visible rows, overscan and clamped edges", () => {
  assert.deepEqual(fileRowWindow(10_000, 28, 280, 2, 2), { start: 0, end: 18, firstVisible: 0, lastVisible: 10 });
  assert.deepEqual(fileRowWindow(10_000, 28, 280, 3_005, 2), { start: 99, end: 126, firstVisible: 107, lastVisible: 118 });
  assert.deepEqual(fileRowWindow(400, 28, 280, 100_000), { start: 391, end: 400, firstVisible: 399, lastVisible: 400 });
  assert.equal(fileRowWindow(0, 28, 280, 1).end, 0);
  assert.equal(fileRowKeyboardTarget("ArrowUp", 0, 2, 10), 0);
  assert.equal(fileRowKeyboardTarget("PageDown", 0, 500, 10), 10);
  assert.equal(fileRowKeyboardTarget("End", 11, 100, 10), 99);
  assert.equal(fileRowKeyboardTarget("Tab", 1, 100, 10), null);
  assert.equal(scrollTopForFileRow(11, 28, 280, 2, 2), 58);
  assert.equal(scrollTopForFileRow(0, 28, 280, 20, 2), 2);
  assert.equal(scrollTopForFileRow(3, 28, 280, 20, 2), 20);
});

test("FileList bounds DOM rows and keeps keyboard, selection, link and empty-state actions reachable", async () => {
  const temp = mkdtempSync(join(process.cwd(), "node_modules", ".virtual-list-test-"));
  const dom = new JSDOM(`<div id="root"></div><button id="outside">outside</button>`);
  let root;
  try {
    const bundle = join(temp, "list.cjs");
    await build({ entryPoints: ["src/client/features/files/file-list.jsx"], outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react"], logLevel: "silent" });
    const { FileList } = createRequire(import.meta.url)(bundle);
    const { window } = dom;
    const { document, HTMLElement, MouseEvent, KeyboardEvent, Event } = window;
    globalThis.window = window;
    globalThis.document = document;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const { createRoot } = await import("react-dom/client");
    const changes = [];
    const entries = Array.from({ length: 10_000 }, (_, index) => ({
      name: `entry-${index}`, isDirectory: index === 0, size: 34, mode: index === 1 ? 0o120777 : 0o100644, linkTargetPending: index === 1
    }));
    let viewportHeight = 280;
    let rowHeight = 30;
    let resize;
    window.ResizeObserver = class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() {}
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { get: () => viewportHeight });
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.matches(".sp-files__measure")) return { height: rowHeight, top: 2 };
      if (this.matches(".sp-files__rows")) return { top: 2 - this.parentElement.scrollTop };
      return { top: 0 };
    };
    const props = {
      connectionId: "test", cwd: "/directory", entries, sortedEntries: entries, listError: null,
      onGoUp: () => changes.push("up"), onOpenEntry: ({ name }) => changes.push(`open:${name}`),
      onDownload: ({ name }) => changes.push(`download:${name}`), onSelect: ({ name }) => changes.push(`select:${name}`),
      onRowMenu: (_, { name }) => changes.push(`menu:${name}`), onChooseFiles: () => changes.push("upload"),
      onClearFilter: () => changes.push("clear")
    };
    const Fixture = (overrides) => {
      const scrollRef = useRef(null);
      return el("div", { ref: scrollRef, id: "port" }, el(FileList, { ...props, scrollRef, ...overrides }));
    };
    root = createRoot(document.querySelector("#root"));
    const render = (overrides) => act(async () => root.render(el(Fixture, overrides)));
    const rows = () => [...document.querySelectorAll(".sp-files__row")];
    const primary = (index) => document.querySelector(`[data-file-primary="${index}"]`);
    const more = (index) => primary(index).parentElement.querySelector(".sp-iconbtn");
    const key = (name) => act(async () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));
    const click = (button, detail, type = "click") => act(async () => button.dispatchEvent(new MouseEvent(type, { detail, bubbles: true })));
    const scroll = (y) => act(async () => {
      const port = document.querySelector("#port");
      port.scrollTop = y;
      port.dispatchEvent(new Event("scroll"));
    });
    await render();
    assert.equal(rows().length, 18);
    assert.equal(rows()[1].style.top, "30px");
    assert.equal(rows()[1].getAttribute("aria-setsize"), "10001");
    assert.equal(primary(0).tabIndex, 0);
    assert.equal(primary(1).tabIndex, -1);
    await act(async () => primary(0).focus());
    await key("End");
    assert.equal(document.activeElement, primary(10_000));
    assert.equal(rows().at(-1).getAttribute("aria-posinset"), "10001");
    assert.ok(rows().length <= 19);
    await scroll(60_002);
    assert.equal(document.activeElement, primary(10_000));
    assert.equal(rows()[0].getAttribute("aria-posinset"), "1993");
    await key("Home");
    assert.equal(document.activeElement, primary(0));
    await key("PageDown");
    assert.equal(document.activeElement, primary(9));
    await key("ArrowUp");
    assert.equal(document.activeElement, primary(8));
    await act(async () => document.querySelector("#outside").focus());
    await scroll(0);
    assert.equal(primary(0).tabIndex, 0);
    await click(primary(2), 1);
    await click(primary(2), 2, "dblclick");
    await click(primary(3), 0);
    await click(more(3), 0);
    assert.deepEqual(changes, ["select:entry-1", "open:entry-1", "download:entry-2", "menu:entry-2"]);
    await render({ selected: entries[2] });
    await scroll(60_002);
    assert.ok(more(3).isConnected, "the selected menu anchor stays mounted outside the window");
    await scroll(0);
    await act(async () => { viewportHeight = 110; rowHeight = 32; resize(); });
    assert.equal(rows().length, 12);
    assert.equal(rows()[1].style.top, "32px");
    await render({ ready: false });
    assert.equal(primary(2).getAttribute("aria-disabled"), "true");
    assert.equal(more(2).disabled, true);
    await click(primary(2), 0);
    await click(primary(2), 2, "dblclick");
    await click(primary(2), 1);
    assert.equal(changes.length, 4);
    await click(primary(0), 0);
    assert.equal(changes.at(-1), "up");
    await render({ sortedEntries: entries.slice(0, 3) });
    assert.equal(rows().length, 4);
    assert.ok(rows().every((row) => row.firstElementChild.tabIndex === 0));
    assert.ok(rows().every((row) => !row.hasAttribute("aria-setsize")));
    await render({ sortedEntries: [] });
    assert.equal(rows().length, 1);
    assert.match(document.body.textContent, /没有匹配的文件/);
    await render({ entries: [], sortedEntries: [], ready: false });
    assert.equal(rows().length, 1);
    assert.match(document.body.textContent, /空目录/);
    assert.equal(document.querySelector(".sp-empty button").disabled, true);
    await render({ cwd: "/", entries: [], sortedEntries: [] });
    assert.equal(rows().length, 0);
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    rmSync(temp, { recursive: true, force: true });
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
