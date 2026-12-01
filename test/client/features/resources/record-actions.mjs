import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

test("saved connections retry their committed resource; removing an account preserves host trust", async (t) => {
  const temp = await mkdtemp(join(process.cwd(), "node_modules", ".ssh-record-actions-"));
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    await rm(temp, { recursive: true, force: true });
  });
  const bundle = join(temp, "controls.cjs");
  await build({
    stdin: {
      contents: [
        'export { ConnectDialog } from "../../../../src/client/features/connect/connect-dialog.jsx";',
        'export { useResourceActions } from "../../../../src/client/features/resources/use-resource-actions.js";',
        'export { ConfirmHost } from "../../../../src/client/ui/kit.jsx";'
      ].join("\n"), resolveDir: dirname(fileURLToPath(import.meta.url))
    },
    outfile: bundle, bundle: true, platform: "node", format: "cjs", external: ["react", "react-dom"], logLevel: "silent"
  });
  const { ConnectDialog, useResourceActions, ConfirmHost } = createRequire(import.meta.url)(bundle);
  const saved = [];
  const connections = [];
  const deleted = [];
  const forgotten = [];
  const api = {
    profileList: async () => ({ profiles: [] }),
    credentialList: async () => ({ credentials: [] }),
    featureSettings: async () => ({ settings: { defaultUsername: "ops" } }),
    profileSave: async (input) => {
      saved.push(input);
      return { profile: { ...input, profileId: input.createId }, credentialRefs: { password: "account-password" } };
    },
    profileConnect: async ({ profileId }) => {
      connections.push(profileId);
      if (connections.length === 1) throw new Error("server offline");
      return { connectionId: "live" };
    },
    openSession: async () => ({ sessionId: "terminal" }),
    profileDelete: async (id) => { deleted.push(id); },
    forgetHostKey: async (...args) => { forgotten.push(args); }
  };
  const credentials = { set: async () => ({ ok: true }) };
  let closed = 0;
  const button = (label) => [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
  async function fill(selector, value) {
    const input = document.querySelector(selector);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, value);
    await act(async () => input.dispatchEvent(new window.Event("input", { bubbles: true })));
  }
  await act(async () => root.render(React.createElement(ConnectDialog, {
    api, open: true, credentials, onConnected() {}, onClose() { closed++; }
  })));
  await fill('input[placeholder="prod-web-01"]', "app");
  await fill('input[placeholder="192.168.1.100"]', "host.example");
  await fill('input[type="password"]', "local test fixture");
  await act(async () => button("保存并连接").click());
  assert.match(document.body.textContent, /server offline/);
  assert.equal(button("保存并连接"), undefined, "after a successful save the normal Connect action owns retries");
  await act(async () => button("连接并打开").click());
  assert.equal(saved.length, 1);
  assert.deepEqual(connections, [saved[0].createId, saved[0].createId]);
  assert.equal(closed, 1);

  function RemoveAccount() {
    const { remove } = useResourceActions({ api, refresh() {}, setError: assert.fail });
    return React.createElement(React.Fragment, null, React.createElement(ConfirmHost),
      React.createElement("button", { onClick: () => remove({ profileId: "alice", name: "Alice", host: "shared", port: 22 }) }, "remove Alice"));
  }
  await act(async () => root.render(React.createElement(RemoveAccount)));
  await act(async () => button("remove Alice").click());
  await act(async () => button("删除").click());
  assert.deepEqual(deleted, ["alice"]);
  assert.deepEqual(forgotten, [], "forgetting the endpoint pin is a separate explicit operator action");
});
