// SFTP panel additions: the editor's byte policy (size cap, binary refusal,
// BOM handling), the favorites store, the listing filter — plus a source-level
// contract for the JSX wiring (no DOM in this suite, matching the repo style).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import {
  BINARY_PROBE_BYTES,
  MAX_EDITABLE_BYTES,
  changedLineRegions,
  decodeEditableText,
  encodeEditableText,
  filterEntries,
  looksBinary
} from "../../../../src/client/features/files/file-editor.js";
import { favoritesKey, readFavorites, toggleFavorite, writeFavorites } from "../../../../src/client/features/files/sftp-favorites.js";

const utf8 = (text) => new TextEncoder().encode(text);

assert.deepEqual(changedLineRegions("same\nold\nend", "same\nnew\nend"), {
  left: { before: "same", changed: "old", after: "end" },
  right: { before: "same", changed: "new", after: "end" }
});
assert.equal(changedLineRegions("a\nb", "a\nx\nb").right.changed, "x");
assert.equal(changedLineRegions("a\nx\nb", "a\nb").left.changed, "x");

// ── editor byte policy ──────────────────────────────────────────────────────
assert.equal(MAX_EDITABLE_BYTES, 10 * 1024 * 1024);

{
  const text = "server { listen 80; }\n";
  const decoded = decodeEditableText(utf8(text));
  assert.deepEqual(decoded, { ok: true, text, replaced: false });
  assert.deepEqual([...encodeEditableText(decoded.text)], [...utf8(text)], "text survives the round trip byte for byte");

  const bom = decodeEditableText(Uint8Array.from([0xEF, 0xBB, 0xBF, ...utf8("配置")]));
  assert.equal(bom.ok, true);
  assert.equal(bom.text, "配置", "a UTF-8 BOM is stripped, not shown as content");
  assert.equal(bom.replaced, false);

  const binary = decodeEditableText(Uint8Array.from([0x7F, 0x45, 0x4C, 0x46, 0x00, 0x01]));
  assert.equal(binary.ok, false);
  assert.match(binary.reason, /二进制/);

  const invalid = decodeEditableText(Uint8Array.from([0x41, 0xC3, 0x28, 0x42]));
  assert.equal(invalid.ok, true);
  assert.equal(invalid.replaced, true, "invalid UTF-8 is flagged so the UI can warn about a rewrite");

  const empty = decodeEditableText(new Uint8Array(0));
  assert.deepEqual(empty, { ok: true, text: "", replaced: false });

  const big = decodeEditableText(new Uint8Array(MAX_EDITABLE_BYTES + 1));
  assert.equal(big.ok, false);
  assert.match(big.reason, /编辑上限/);

  const beyondWindow = new Uint8Array(BINARY_PROBE_BYTES + 10).fill(0x41);
  beyondWindow[BINARY_PROBE_BYTES + 5] = 0;
  assert.equal(looksBinary(beyondWindow), false, "a NUL beyond the probe window is not inspected");
  assert.equal(looksBinary(Uint8Array.from([0, ...new Uint8Array(BINARY_PROBE_BYTES)])), true);
}

// ── listing filter ──────────────────────────────────────────────────────────
{
  const entries = [{ name: "nginx.conf" }, { name: "NGINX.d" }, { name: "app.log" }];
  assert.equal(filterEntries(entries, "").length, 3);
  assert.equal(filterEntries(entries, "   ").length, 3);
  assert.deepEqual(filterEntries(entries, "nginx").map((e) => e.name), ["nginx.conf", "NGINX.d"]);
  assert.deepEqual(filterEntries(entries, ".log").map((e) => e.name), ["app.log"]);
  assert.deepEqual(filterEntries(entries, "missing"), []);
}

// ── favorites store ─────────────────────────────────────────────────────────
{
  assert.equal(favoritesKey({ host: "10.0.0.1", port: 22, username: "ops" }), "dsh-ssh-panel:sftp-favorites:ops@10.0.0.1:22");
  assert.equal(favoritesKey({ host: "10.0.0.1", port: 2222 }), "dsh-ssh-panel:sftp-favorites:-@10.0.0.1:2222");
  assert.equal(favoritesKey({ port: 22 }), null, "a connection without a host has no stable key");
  assert.equal(favoritesKey(undefined), null);

  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, value); }
  };
  const key = "k";

  assert.deepEqual(readFavorites(storage, key), []);
  writeFavorites(storage, key, ["/etc/nginx", "/var/log"]);
  assert.deepEqual(readFavorites(storage, key), ["/etc/nginx", "/var/log"]);

  storage.setItem(key, "{not json");
  assert.deepEqual(readFavorites(storage, key), [], "corrupt storage reads as no favorites");
  storage.setItem(key, JSON.stringify(["/a", "/a", "relative", 42, "/b", ""]));
  assert.deepEqual(readFavorites(storage, key), ["/a", "/b"], "duplicates, non-strings and relative entries are dropped");

  const throwing = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("quota"); }
  };
  assert.deepEqual(readFavorites(throwing, key), []);
  assert.doesNotThrow(() => writeFavorites(throwing, key, ["/x"]), "a full/blocked storage must not break the panel");
  assert.doesNotThrow(() => writeFavorites(storage, null, ["/x"]));
  assert.deepEqual(readFavorites(storage, null), []);

  assert.deepEqual(toggleFavorite(["/a"], "/b"), { paths: ["/a", "/b"], added: true });
  assert.deepEqual(toggleFavorite(["/a", "/b"], "/a"), { paths: ["/b"], added: false });
  assert.deepEqual(toggleFavorite(["/a"], "  "), { paths: ["/a"], added: false });
  assert.deepEqual(toggleFavorite(["/a"], "/a"), { paths: [], added: false });
}

// ── JSX contract: the panel wires exactly these behaviours ──────────────────
{
  const files = await readFile(new URL("../../../../src/client/features/files/SshPanelFiles.jsx", import.meta.url), "utf8");
  const editorHook = await readFile(new URL("../../../../src/client/features/files/hooks/useEditor.js", import.meta.url), "utf8");
  const rowMenu = await readFile(new URL("../../../../src/client/features/files/file-row-menu.jsx", import.meta.url), "utf8");
  const toolbar = await readFile(new URL("../../../../src/client/features/files/file-toolbar.jsx", import.meta.url), "utf8");
  const listHook = await readFile(new URL("../../../../src/client/features/files/hooks/useFileList.js", import.meta.url), "utf8");
  const checks = [
    [/from "\.\/file-editor\.js"/, "the editor policy module is imported", files],
    [/from "\.\/sftp-favorites\.js"/, "the favorites module is imported", files],
    [/onDragOver=\{[\s\S]{0,120}setDragActive\(true\)/, "dragging over the list highlights the drop zone", files],
    [/onDrop=\{[\s\S]{0,260}upload\(files\)/, "dropping files uploads them through the existing path", files],
    [/useMemo\(\(\) => entries === null \? null : \[\.\.\.filterEntries\(entries, filter\)\]\.sort\(compareEntries\)/, "the filter narrows the rendered listing", files],
    [/openEditor\(target\)/, "file rows open the captured editor target", rowMenu],
    [/const copy = useCopy\(\)/, "copying goes through the kit clipboard helper (secure context + textarea fallback)", files],
    [/onCopyPath=\{copyPath\}/, "the row menu copies through the pane's handler", files],
    [/joinPath\(cwd, entry\.name\)/, "the copied path is the entry's absolute remote path", files],
    [/\{t\("复制完整路径"\)\}/, "the copy action is a translatable menu item", rowMenu],
    [/api\.sftpEditorRead\(connectionId, path\)/, "the editor requests a complete snapshot", editorHook],
    [/encodeEditableText\(editing\.text\)/, "saving writes the editor text as UTF-8 bytes", editorHook],
    [/sftpEditorSave\(connectionId, editing\.path, editing\.originalBytes, replacement\)/, "saving checks the original bytes", editorHook],
    [/toggleFavorite\(favorites, cwd\)/, "the star pins the current directory", files],
    [/writeFavorites\(globalThis\.localStorage, favoritesStorageKey, next\)/, "favorites persist per server key", files],
    [/readFavorites\(globalThis\.localStorage, favoritesStorageKey\)/, "favorites load from the connection's stable key", files],
    [/favorites\.map\(\(path\) => \(/, "pinned paths render as chips", toolbar],
    [/api\.sftpHome\?\.\(connectionId\)/, "the pane asks the host for the login home", listHook],
    [/life\.probe && error\?\.code === "sftp-failed"/, "the SCP fallback is keyed on the first listing, not on the path being /", listHook],
    [/crumbsOf\(cwd\)/, "the path bar renders the absolute path segments it is given", toolbar]
  ];
  for (const [pattern, label, source] of checks) {
    assert.match(source, pattern, `file browser: ${label}`);
  }
  assert.doesNotMatch(files, /lastSave|restoreBackup|dsh-backup|恢复备份|恢复上一个版本/,
    "SshPanelFiles.jsx: online editing never creates or offers a backup/version of the remote file");
  // Every SSH panel-drawn surface shows a path the operator and the model can act
  // on; "~" is a shell convention SFTP would never expand, so no label may be
  // smuggled in beside the absolute path.
  assert.doesNotMatch(toolbar, /homePath/, "file-toolbar.jsx: the path bar takes no home label");
  assert.doesNotMatch(listHook, /homePath/, "useFileList.js: the listing keeps no home label to pass down");

  const panel = await readFile(new URL("../../../../src/client/shell/SshPanel.jsx", import.meta.url), "utf8");
  assert.match(
    panel,
    /<SshPanelFiles\s+key=\{active\.connectionId\}/,
    "SshPanel.jsx: the file pane is remounted per connection, so listing/selection state cannot leak across servers"
  );
  assert.match(
    panel,
    /ui\.projectTarget\.path : undefined/,
    "SshPanel.jsx: with no project target the pane resolves its own start directory instead of being handed /"
  );
}

console.log("sftp files ui: editor policy, favorites store, filter and JSX wiring all passed");

// Exercise the real file input and conflict buttons with a saved remote folder.
{
  const temp = mkdtempSync(join(process.cwd(), "node_modules", ".sftp-upload-test-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  try {
    const bundle = join(temp, "files.cjs");
    await build({
      stdin: {
        contents: [
          'export { SshPanelFiles } from "../../../../src/client/features/files/SshPanelFiles.jsx";',
          'export { ConfirmHost } from "../../../../src/client/ui/kit.jsx";'
        ].join("\n"),
        resolveDir: dirname(fileURLToPath(import.meta.url))
      },
      outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react"], logLevel: "silent"
    });
    const { SshPanelFiles, ConfirmHost } = createRequire(import.meta.url)(bundle);
    const { createRoot } = await import("react-dom/client");
    const uploaded = [];
    const existingNames = ["a.txt", "b.txt", "existing-only.txt"];
    const api = {
      list: async () => ({ connections: [] }),
      sftpList: async (_id, path) => ({
        path,
        entries: path === "/"
          ? [{ name: "docs", isDirectory: true, mode: 0o040755 }]
 : existingNames.map((name) => ({ name, mode: 0o100644, size: 1, mtime: 0 }))
      }),
      sftpUploadFile: async (_id, path, _file, _progress, _signal, options) => { uploaded.push([path, options.overwrite]); }
    };
    await act(async () => {
      root = createRoot(document.getElementById("root"));
      root.render(React.createElement(SshPanelFiles, { api, connectionId: "test" }));
    });
    const input = document.querySelector("input[webkitdirectory]");
    Object.defineProperty(input, "files", { value: ["a.txt", "b.txt", "new.txt"].map((name) => ({
      name, size: 1, webkitRelativePath: `docs/${name}`
    })) });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.deepEqual(uploaded, []);
    assert.match(document.querySelector('[role="dialog"]').textContent, /\/docs\/a\.txt/);
    await act(async () => document.querySelector('[role="dialog"] input').click());
    await act(async () => [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === "保留两份").click());
    assert.deepEqual(uploaded, [["/docs/a (1).txt", false], ["/docs/b (1).txt", false], ["/docs/new.txt", false]]);
    assert.equal(document.querySelector('[role="dialog"]'), null);

    // ── the row menu copies the entry's absolute remote path ──────────────
    // The anchored menu waits one frame before focusing its first item, and
    // jsdom only provides rAF on a visual window.
    globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
    globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
    const copied = [];
    Object.defineProperty(dom.window.navigator, "clipboard", {
      value: { writeText: async (text) => { copied.push(text); } },
      configurable: true
    });
    const moreButton = (name) => [...document.querySelectorAll('[aria-label^="更多操作"]')]
      .find((button) => button.getAttribute("aria-label").endsWith(`：${name}`));
    const menuItem = (label) => [...document.querySelectorAll('[role="menuitem"]')]
      .find((button) => button.textContent === label);

    await act(async () => moreButton("docs").click());
    await act(async () => menuItem("进入此目录").click());
    assert.match(document.body.textContent, /a\.txt/, "the opened directory is listed");

    await act(async () => moreButton("a.txt").click());
    await act(async () => menuItem("复制完整路径").click());
    assert.deepEqual(copied, ["/docs/a.txt"], "the copied text is the remote absolute path, not the name alone");
    assert.equal(document.querySelector('[role="menu"]'), null, "choosing the action closes the menu");

    // A refused clipboard must land in the pane's error note with the path, so
    // the operator can still copy it by hand from the listing.
    Object.defineProperty(dom.window.navigator, "clipboard", {
      value: { writeText: async () => { throw new Error("denied"); } },
      configurable: true
    });
    dom.window.document.execCommand = () => { throw new Error("not implemented"); };
    await act(async () => moreButton("a.txt").click());
    await act(async () => menuItem("复制完整路径").click());
    assert.match(document.querySelector(".sp-error").textContent, /无法复制到剪贴板，请手动复制：\/docs\/a\.txt/);

    const editorItem = () => menuItem("在文本编辑器中打开（上限 10 MiB）");
    const openEditor = async () => {
      await act(async () => moreButton("a.txt").click());
      await act(async () => editorItem().click());
    };
    api.sftpStat = async () => { throw new Error("stat unavailable"); };
    const editorBytes = utf8("x".repeat(4 * 1024 * 1024) + "complete tail");
    const snapshot = { path: "/docs/a.txt", data: editorBytes, bytes: editorBytes.length, truncated: false };
    for (const incomplete of [{ ...snapshot, truncated: true }, { ...snapshot, bytes: editorBytes.length + 1 }]) {
      api.sftpEditorRead = async () => incomplete;
      await openEditor();
      assert.equal(document.querySelector(".sp-files__code"), null, "a prefix never becomes an editable document");
      assert.match(document.querySelector(".sp-error").textContent, /读取不完整/);
    }

    // Keep a menu open across navigation. Opening it must still read and save the named file.
    const requests = [];
    api.sftpEditorRead = async (id, path) => { requests.push([id, path]); return snapshot; };
    await act(async () => moreButton("a.txt").click());
    await act(async () => document.querySelector(".sp-crumb").click());
    await act(async () => editorItem().click());
    assert.deepEqual(requests, [["test", "/docs/a.txt"]]);
    const textarea = document.querySelector(".sp-files__code");
    assert.equal(textarea.value.length, editorBytes.length);
    assert.ok(textarea.value.endsWith("complete tail"));
    api.sftpEditorSave = async (id, path, expected, bytes) => {
      assert.equal(id, "test");
      assert.equal(path, "/docs/a.txt");
      assert.deepEqual(expected, editorBytes);
      assert.equal(new TextDecoder().decode(bytes), "my draft");
      throw new Error("Remote file changed during save");
    };
    await act(async () => {
      const { set } = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
      set.call(textarea, "my draft");
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === "保存").click());
    assert.match(document.querySelector('[role="dialog"] .sp-error').textContent, /changed during save/);
    assert.equal(textarea.value, "my draft", "the rejected save keeps the draft open");

    // Exercise the same persistent confirmation host and keyed file pane used in the workbench.
    const deletions = [];
    const listings = [];
    const folder = { name: "docs", mode: 0o040755, isDirectory: true };
    const link = { name: "shortcut", mode: 0o120777, isDirectory: true };
    const file = { name: "a.txt", mode: 0o100644, isDirectory: false };
    const objects = new Map([["/docs/a.txt", file], ["/docs", folder], ["/a.txt", file], ["/shortcut", link]]);
    let beforeList, beforeDelete;
    const deleteApi = {
      async sftpList(id, path) {
        listings.push([id, path]);
        await beforeList;
        const entries = [...objects].filter(([key]) => posix.dirname(key) === path);
        return { path, entries: entries.map(([, entry]) => entry) };
      },
      async sftpDelete(id, path, kind) {
        deletions.push([id, path, kind]);
        await beforeDelete;
        objects.delete(path);
      }
    };
    const renderServer = (connectionId, key = connectionId) => act(async () => root.render(React.createElement(
      React.Fragment, null,
      React.createElement(SshPanelFiles, { key, connectionId, api: deleteApi, initialPath: "/docs" }),
      React.createElement(ConfirmHost)
    )));
    const requestDelete = async (name) => {
      await act(async () => moreButton(name).click());
      await act(async () => menuItem("删除").click());
    };
    const answer = (label) => act(async () => [...document.querySelectorAll('[role="dialog"] button')]
      .find((button) => button.textContent === label).click());
    // Completion from an earlier incarnation of the same connection must stay
    // out of the pane, even if its id matches again when the reply arrives.
    const lateOpen = Promise.withResolvers();
    deleteApi.sftpStat = async () => ({ size: 1 });
    deleteApi.sftpEditorRead = async () => lateOpen.promise;
    await renderServer("one", "reused");
    await openEditor();
    await renderServer("two", "reused");
    await renderServer("one", "reused");
    await act(async () => lateOpen.resolve(snapshot));
    assert.equal(document.querySelector(".sp-files__code"), null, "an old read cannot open a new connection's editor");
    assert.equal(document.querySelector(".sp-error"), null);

    await renderServer("one");
    await requestDelete("a.txt");
    assert.ok(document.querySelector('[role="dialog"]').textContent.includes("/docs/a.txt"));
    await answer("取消");
    assert.deepEqual(deletions, []);

    // Commit a navigation while the old row menu is open. Both directories have a.txt.
    await act(async () => moreButton("a.txt").click());
    await act(async () => document.querySelector(".sp-crumb").click());
    await act(async () => menuItem("删除").click());
    assert.ok(document.querySelector('[role="dialog"]').textContent.includes("/docs/a.txt"));
    let finishRefresh;
    beforeList = new Promise((resolve) => { finishRefresh = resolve; });
    const beforeUnrelatedDelete = listings.length;
    await answer("删除");
    assert.deepEqual(deletions, [["one", "/docs/a.txt", "file"]]);
    assert.equal(listings.length, beforeUnrelatedDelete, "an unrelated visible directory is not refreshed");
    assert.equal(document.querySelector('[aria-label="刷新"]').disabled, false, "the unrelated directory remains usable");
    await act(async () => finishRefresh());
    assert.equal(document.querySelector('[aria-label="刷新"]').disabled, false);
    assert.ok(moreButton("a.txt"), "the same-named file in the new directory survives");

    await requestDelete("shortcut");
    await answer("删除");
    assert.deepEqual(deletions.at(-1), ["one", "/shortcut", "symlink"]);
    assert.equal(moreButton("shortcut"), undefined, "a deleted symlink disappears after refresh");
    await requestDelete("docs");
    await answer("删除");
    assert.deepEqual(deletions.at(-1), ["one", "/docs", undefined], "directories use host type detection");

    // The host persists when its source pane disappears, including when the same server reopens.
    await requestDelete("a.txt");
    await renderServer("two");
    assert.equal(document.querySelector('[role="dialog"]'), null, "switching servers dismisses the old confirmation");
    await renderServer("one");
    assert.equal(deletions.length, 3);

    // Also protect a pane reused under another connection id, after dispatch or before confirmation.
    objects.set("/docs/a.txt", file);
    await renderServer("three", "reused");
    await requestDelete("a.txt");
    await renderServer("four", "reused");
    assert.equal(document.querySelector('[role="dialog"]'), null, "changing the id also dismisses the old confirmation");
    assert.equal(deletions.length, 3);
    for (const outcome of ["failure", "success"]) {
      const id = `pending-${outcome}`;
      await renderServer(id, "reused");
      const response = Promise.withResolvers();
      beforeDelete = response.promise;
      await requestDelete("a.txt");
      await answer("删除");
      assert.deepEqual(deletions.at(-1), [id, "/docs/a.txt", "file"]);
      await renderServer(`next-${outcome}`, "reused");
      const listingCount = listings.length;
      await act(async () => {
        if (outcome === "failure") response.reject(new Error("old connection failed"));
        else response.resolve();
      });
      assert.equal(listings.length, listingCount, "a late response does not refresh the new connection");
      assert.equal(document.querySelector(".sp-error"), null, "a late error stays out of the new connection");
    }
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    rmSync(temp, { recursive: true, force: true });
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
  }
}


// ── the pane opens at the server's login home ───────────────────────────────
// The start directory is no longer a prop: SFTP has no "~", so the pane asks the
// host for realpath(".") and navigates to that absolute path. Each of the cases
// below ends somewhere different — resolved, refused, subsystem dead, explicit
// project target, older host — and all five are load-bearing.
{
  const temp = mkdtempSync(join(process.cwd(), "node_modules", ".sftp-home-test-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let mounted = null;
  const unmount = async () => {
    if (mounted === null) return;
    const current = mounted;
    mounted = null;
    await act(async () => current.root.unmount());
    current.container.remove();
  };
  try {
    const bundle = join(temp, "files.cjs");
    await build({ entryPoints: ["src/client/features/files/SshPanelFiles.jsx"], outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react"], logLevel: "silent" });
    const { SshPanelFiles } = createRequire(import.meta.url)(bundle);
    const { createRoot } = await import("react-dom/client");
    const mount = async (api, props = {}) => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const rerender = (next = {}) => act(async () => {
        root.render(React.createElement(SshPanelFiles, { api, connectionId: "test", ...props, ...next }));
      });
      mounted = { root, container };
      await rerender();
      return rerender;
    };
    const listing = (paths) => ({
      sftpList: async (_id, path) => { paths.push(path); return { path, entries: [] }; }
    });
    const crumbs = () => [...document.querySelectorAll(".sp-crumb")];

    // 1) the server answers: open the home, and show its absolute segments
    {
      const paths = [];
      await mount({ ...listing(paths), sftpHome: async () => ({ path: "/home/ops" }) });
      assert.deepEqual(paths, ["/home/ops"], "the first listing is the login home, not /");
      assert.deepEqual(crumbs().map((crumb) => crumb.textContent.trim()), ["/", "home", "ops"],
        "the home is breadcrumbed as the absolute path it is, never as ~");
      assert.equal(crumbs().at(-1).getAttribute("title"), "/home/ops", "the crumb carries the absolute path");
      await unmount();
    }

    // 2) the server will not answer: keep the old "/" start instead of nothing
    {
      const paths = [];
      const refused = Object.assign(new Error("no home"), { code: "sftp-home-failed" });
      await mount({ ...listing(paths), sftpHome: async () => { throw refused; } });
      assert.deepEqual(paths, ["/"], "a server without a home answer still opens /");
      await unmount();
    }

    // 3) the subsystem cannot open: the SCP pane, and no listing at all
    {
      const paths = [];
      const dead = Object.assign(new Error("could not open SFTP subsystem"), { code: "sftp-failed" });
      await mount({ ...listing(paths), sftpHome: async () => { throw dead; } });
      assert.deepEqual(paths, [], "a dead subsystem never lists");
      assert.match(document.body.textContent, /SCP 兼容模式/, "the pane downgrades to the SCP fallback");
      await unmount();
    }

    // 4) an explicit project target does not wait for a home lookup
    {
      const paths = [];
      let homes = 0;
      await mount({
        ...listing(paths),
        sftpHome: async () => { homes += 1; return { path: "/home/ops" }; }
      }, { initialPath: "/home/ops/app" });
      assert.deepEqual(paths, ["/home/ops/app"], "an explicit target is opened, not the home");
      assert.equal(homes, 0, "an explicit project target skips the home lookup");
      assert.deepEqual(crumbs().map((crumb) => crumb.textContent.trim()), ["/", "home", "ops", "app"],
        "the target inside the home is breadcrumbed by segment, with no ~ step");
      await unmount();
    }

    // 5) a cache hit supersedes pending navigation; refresh can fail without hiding data.
    {
      const paths = [];
      const child = { name: "child", mode: 0o040755, isDirectory: true };
      const cachedFile = { name: "cached.txt", size: 2, mtime: 0, mode: 0o100644 };
      const response = Promise.withResolvers();
      let failure;
      const render = await mount({
        sftpBrowseList: async (_id, path) => {
          paths.push(path);
          if (failure) return failure;
          if (path === "/project/child" && paths.length === 2) return response.promise;
          return { path, entries: path === "/project" ? [child, cachedFile] : [cachedFile] };
        },
        sftpStat: async () => ({ size: 2 }),
        sftpEditorRead: async (_id, path) => ({ path, bytes: 2, truncated: false, data: new Uint8Array([104, 105]) })
      }, { initialPath: "/project", connection: { connected: true, transportGeneration: "a" } });
      const button = (label) => document.querySelector(`button[aria-label="${label}"]`);
      const crumb = () => crumbs().at(-1).title;
      await act(async () => button("child").click());
      assert.equal(crumb(), "/project/child");
      assert.equal(button("cached.txt"), null, "a cold destination does not show entries from the old path");
      await act(async () => button("上级目录").click());
      assert.equal(crumb(), "/project");
      assert.ok(button("cached.txt"));
      assert.deepEqual(paths, ["/project", "/project/child"]);
      await act(async () => response.resolve({ path: "/project/child", entries: [cachedFile] }));
      assert.equal(crumb(), "/project", "an older response cannot overwrite a cache hit");
      await act(async () => button("child").click());
      assert.equal(crumb(), "/project/child");
      assert.equal(paths.length, 2, "returning to either visited directory needs no network");
      const transient = Promise.withResolvers();
      failure = transient.promise;
      await act(async () => button("刷新").click());
      assert.ok(button("cached.txt"), "manual refresh leaves the old list visible");
      await act(async () => transient.reject(new Error("temporary timeout")));
      assert.match(document.body.textContent, /正在显示上次读取的内容/);
      assert.ok(button("cached.txt"));
      failure = null;
      await act(async () => button("更多操作：cached.txt").click());
      await act(async () => [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.includes("在文本编辑器中打开")).click());
      const textarea = document.querySelector(".sp-files__code");
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(textarea, "my draft");
        textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await render({ connection: { connected: false, transportGeneration: "a" } });
      assert.equal(document.querySelector(".sp-files__code").value, "my draft");
      await render({ connection: { connected: true, transportGeneration: "b" } });
      assert.equal(document.querySelector(".sp-files__code").value, "my draft", "a reconnect preserves unsaved text");
      assert.equal(paths.at(-1), "/project/child", "a reconnect reloads the last directory, not the one-shot project path");
      await unmount();
    }

    // 6) an older host without sftpHome keeps working exactly as before
    {
      const paths = [];
      await mount(listing(paths));
      assert.deepEqual(paths, ["/"], "no sftpHome on the host means the old / start");
      await unmount();
    }
  } finally {
    await unmount().catch(() => {});
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    dom.window.close();
    rmSync(temp, { recursive: true, force: true });
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
  }
}

console.log("sftp files ui: opening, cached navigation, refresh errors and reconnect drafts passed");
