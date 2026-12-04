import assert from "node:assert/strict";
import { test } from "node:test";
import SshPanelService from "../../../src/index.js";

const FILE = 0o100644;
const DIRECTORY = 0o040755;
const LINK = 0o120777;
const MTIME = 1_700_000_000;

function serviceFor(sftp) {
  const service = Object.create(SshPanelService.prototype);
  const connection = { id: "c1", sftp };
  service.resolveConnection = (id) => {
    assert.equal(id, connection.id);
    return { ok: true, connection };
  };
  service.requireSftp = async (selected) => {
    assert.equal(selected, connection);
    return { ok: true, sftp };
  };
  return service;
}

test("browser listing reports raw links without STAT while eager listing resolves their target type", async () => {
  const files = [["link-dir", LINK], ["plain", FILE], ["folder", DIRECTORY], ["link-broken", LINK], ["link-file", LINK]];
  const rows = files.map(([name, mode], index) => ({ name, mode, mtime: MTIME * 1000, size: 10 + index }));
  const targets = new Map([["/data/link-dir", DIRECTORY], ["/data/link-file", FILE]]);
  const directoryReads = [];
  const targetReads = [];
  const service = serviceFor({
    readdir(path, callback) {
      directoryReads.push(path);
      callback(null, rows.map(({ name, mode, size }) => ({ filename: name, attrs: { mode, size, mtime: MTIME } })));
    },
    stat(path, callback) {
      targetReads.push(path);
      if (!targets.has(path)) callback(Object.assign(new Error("missing"), { code: 2 }));
      else callback(null, { mode: targets.get(path), size: 999, mtime: 123 });
    }
  });
  const request = { connectionId: "c1", path: "/data/" };
  const browse = await service.sftpBrowseList(request);
  assert.deepEqual(targetReads, []);
  assert.deepEqual(browse, {
    ok: true, value: { path: request.path, entries: rows.map((row) => ({
      ...row, isDirectory: row.mode === DIRECTORY, ...(row.mode === LINK ? { linkTargetPending: true } : {})
    })) }
  });

  const eager = await service.sftpList(request);
  assert.deepEqual(directoryReads, [request.path, request.path]);
  assert.deepEqual(targetReads, ["/data/link-dir", "/data/link-broken", "/data/link-file"]);
  assert.deepEqual(eager, {
    ok: true, value: { path: request.path, entries: rows.map((row) => ({
      ...row, isDirectory: row.mode === DIRECTORY || row.name === "link-dir"
    })) }
  });
});

test("both listings classify the same server statuses, preserving the default path and transient fallback", async () => {
  for (const [status, code] of [
    [2, "sftp-list-not-found"], [3, "sftp-list-permission-denied"],
    [4, "sftp-list-failed"], [undefined, "sftp-list-failed"]
  ]) {
    const service = serviceFor({
      readdir(path, callback) {
        assert.equal(path, ".");
        callback(Object.assign(new Error("fixture reply"), { code: status }));
      }
    });
    for (const method of ["sftpBrowseList", "sftpList"]) {
      const result = await service[method]({ connectionId: "c1" });
      assert.deepEqual(result, { ok: false, error: { code, message: ".: fixture reply" } });
    }
  }
});

test("browser listing passes through connection and SFTP subsystem errors", async () => {
  const service = serviceFor(undefined);
  const request = { connectionId: "c1", path: "/data" };
  const unavailable = { ok: false, error: { code: "sftp-failed", message: "subsystem refused" } };
  service.requireSftp = async () => unavailable;
  assert.equal(await service.sftpBrowseList(request), unavailable);

  const disconnected = { ok: false, error: { code: "no-connection", message: "no active connection" } };
  service.resolveConnection = () => disconnected;
  service.requireSftp = () => assert.fail("cannot open SFTP without an active connection");
  assert.equal(await service.sftpBrowseList(request), disconnected);
});
