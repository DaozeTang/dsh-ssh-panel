import assert from "node:assert/strict";
import { test } from "node:test";
import { SshPanelApi } from "../../../../src/client/core/api.js";

test("interrupted upload receives the committed, cancelled or unconfirmed remote result", async (t) => {
  const api = new SshPanelApi({});
  let request;
  class MockUpload {
    upload = {};
    open(_method, url) { this.url = new URL(url, "http://localhost"); request = this; }
    addEventListener(event, handler) { this[`on${event}`] = handler; }
    send() {}
    abort() { this.onabort(); this.onloadend(); }
  }
  const originalXhr = globalThis.XMLHttpRequest;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
    else delete globalThis.XMLHttpRequest;
    globalThis.fetch = originalFetch;
  });
  globalThis.XMLHttpRequest = MockUpload;
  for (const state of ["done", "cancelled", "failed", "unknown"]) {
    const controller = new AbortController();
    globalThis.fetch = async (url) => {
      const status = new URL(url, "http://localhost");
      assert.equal(status.searchParams.get("connectionId"), "connection-a");
      assert.ok(request.url.searchParams.get("uploadId"));
      assert.equal(status.searchParams.get("id"), request.url.searchParams.get("uploadId"));
      return { ok: true, json: async () => ({ state, bytes: 3, path: "/file" }) };
    };
    const pending = api.sftpUploadFile("connection-a", "/file", new Blob(["new"]), null, controller.signal);
    controller.abort();
    if (state === "done") assert.deepEqual(await pending, { bytes: 3, path: "/file" });
    if (state !== "done") await assert.rejects(pending, { code: state === "unknown" ? "upload-outcome-unknown" : `upload-${state}` });
  }
});
