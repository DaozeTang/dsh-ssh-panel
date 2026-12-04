// SFTP host-side tools: directory listing mapping, mkdir, delete (file vs
// directory dispatch), rename, and the error-envelope codes — all against a
// fake SFTP subsystem (callback style, mirroring ssh2's sftp object).
import assert from "node:assert/strict";
import SshPanelService from "../../src/index.js";
import { sftpListResultSchema } from "../../src/rpc/schemas/files.js";

const DIR_MODE = 0o040755;
const FILE_MODE = 0o100644;
const SYMLINK_MODE = 0o120777;

/** Fake ssh2 sftp subsystem driven by an in-memory tree. */
function fakeSftp(tree) {
  return {
    readdir(path, cb) {
      const dir = tree[path];
      if (!dir || !dir.isDirectory) { cb(new Error(`${path}: not a directory`)); return; }
      cb(null, [...dir.children]);
    },
    stat(path, cb) {
      const node = tree[path];
      if (!node) { cb(new Error(`${path}: no such file`)); return; }
      cb(null, { mode: node.statMode ?? node.mode, size: node.size ?? 0, mtime: 1700000000 });
    },
    // lstat does not follow links; the fake tree has none below the surface
    // the rename guard looks at, so it mirrors stat.
    lstat(path, cb) { this.stat(path, cb); },
    mkdir(path, cb) { if (tree[path]) { cb(new Error(`${path}: exists`)); return; } tree[path] = { isDirectory: true, mode: DIR_MODE, children: [] }; cb(null); },
    rmdir(path, cb) { if (!tree[path]) { cb(new Error(`${path}: no such file`)); return; } delete tree[path]; cb(null); },
    unlink(path, cb) { if (!tree[path]) { cb(new Error(`${path}: no such file`)); return; } delete tree[path]; cb(null); },
    rename(from, to, cb) { if (!tree[from]) { cb(new Error(`${from}: no such file`)); return; } tree[to] = tree[from]; delete tree[from]; cb(null); }
  };
}

// ── sftpList: a symlink to a directory must open as a directory. ───────────
// /var/lock is a common Linux example: it is a short symlink to /run/lock.
// Treating it as a regular file makes the UI issue createReadStream() on a
// directory, for which many SFTP servers return only the unhelpful "Failure".
{
  const tree = {
    "/var": { isDirectory: true, mode: DIR_MODE, children: [
      { filename: "lock", attrs: { mode: SYMLINK_MODE, size: 9, mtime: 1700000000 } }
    ] },
    "/var/lock": { mode: SYMLINK_MODE, statMode: DIR_MODE, size: 9 }
  };
  const service = makeService(tree);
  const result = await service.sftpList({ path: "/var" });
  assert.equal(result.ok, true);
  assert.equal(result.value.entries[0].isDirectory, true, "directory symlinks open instead of downloading as files");
}

function makeService(tree) {
  const service = Object.create(SshPanelService.prototype);
  service.config = {};
  service.connections = new Map();
  service.activeConnectionId = "c1";
  const conn = { id: "c1", sessions: new Set(), sftp: fakeSftp(tree), dead: false };
  service.connections.set("c1", conn);
  return service;
}

// ── sftpList: entry projection (type bit, size, mtime in ms) ──
{
  const tree = {
    "/srv": { isDirectory: true, mode: DIR_MODE, children: [
      { filename: "app.log", attrs: { mode: FILE_MODE, size: 1234, mtime: 1700000000 } },
      { filename: "conf.d", attrs: { mode: DIR_MODE, size: 4096, mtime: 1700000001 } }
    ] }
  };
  const service = makeService(tree);
  const result = await service.sftpList({ path: "/srv" });
  assert.equal(result.ok, true);
  assert.equal(result.value.path, "/srv");
  assert.equal(result.value.entries.length, 2);
  const [file, dir] = result.value.entries;
  assert.equal(file.name, "app.log");
  assert.equal(file.isDirectory, false);
  assert.equal(file.size, 1234);
  assert.equal(file.mtime, 1700000000000, "mtime is scaled to milliseconds");
  assert.equal(dir.isDirectory, true);

  const missing = await service.sftpList({ path: "/nope" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "sftp-list-failed");
}

// The UI may discard good cached data only on a definitive server reply.
{
  const service = makeService({});
  const { sftp } = service.connections.get("c1");
  for (const [status, message, code] of [
    [2, "whatever language the server uses", "sftp-list-not-found"],
    [3, "opaque", "sftp-list-permission-denied"],
    [4, "No such file", "sftp-list-failed"],
    [7, "Permission denied", "sftp-list-failed"],
    ["ENOENT", "No such file", "sftp-list-failed"],
    ["3", "Permission denied", "sftp-list-failed"]
  ]) {
    sftp.readdir = (_path, cb) => cb(Object.assign(new Error(message), { code: status }));
    const result = await service.sftpList({ path: "/expected" });
    assert.deepEqual(sftpListResultSchema.parse(result), {
      ok: false, error: { code, message: `/expected: ${message}` }
    });
  }
  service.config.sftpOperationTimeoutMs = 5;
  sftp.readdir = () => {};
  const timedOut = await service.sftpList({ path: "/expected" });
  assert.equal(timedOut.error.code, "sftp-list-failed");
  assert.match(timedOut.error.message, /timed out/);
}

// ── sftpMkdir ──
{
  const tree = { "/srv": { isDirectory: true, mode: DIR_MODE, children: [] } };
  const service = makeService(tree);
  const created = await service.sftpMkdir({ path: "/srv/newdir" });
  assert.equal(created.ok, true);
  assert.equal(created.value.path, "/srv/newdir");
  assert.ok(tree["/srv/newdir"], "directory created in the fake tree");

  const clash = await service.sftpMkdir({ path: "/srv/newdir" });
  assert.equal(clash.ok, false);
  assert.equal(clash.error.code, "sftp-mkdir-failed");
}

// ── sftpDelete: stat-driven dispatch between unlink and rmdir ──
{
  const tree = {
    "/tmp/a.txt": { mode: FILE_MODE, size: 3 },
    "/tmp/dir": { isDirectory: true, mode: DIR_MODE, children: [] }
  };
  const service = makeService(tree);
  const file = await service.sftpDelete({ path: "/tmp/a.txt" });
  assert.equal(file.ok, true);
  assert.equal(file.value.isDirectory, false);
  assert.ok(!tree["/tmp/a.txt"], "file removed via unlink");

  const dir = await service.sftpDelete({ path: "/tmp/dir" });
  assert.equal(dir.ok, true);
  assert.equal(dir.value.isDirectory, true);
  assert.ok(!tree["/tmp/dir"], "directory removed via rmdir");

  const missing = await service.sftpDelete({ path: "/tmp/ghost" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "sftp-delete-failed");
}

// Listed files and links can be removed even from a server that rejects LSTAT.
{
  const tree = {
    "/a file.txt": { mode: FILE_MODE },
    "/link": { mode: SYMLINK_MODE, statMode: DIR_MODE },
    "/dangling": { mode: SYMLINK_MODE },
    "/target": { mode: DIR_MODE }
  };
  const service = makeService(tree);
  const sftp = service.connections.get("c1").sftp;
  const failure = Object.assign(new Error("Failure"), { code: 4 });
  let lstatCalls = 0;
  sftp.lstat = (path, cb) => { lstatCalls++; cb(failure); };
  sftp.rmdir = () => assert.fail("deleting a listed file or link must never remove a directory");
  for (const [path, entryKind] of [["/a file.txt", "file"], ["/link", "symlink"], ["/dangling", "symlink"]]) {
    assert.deepEqual(await service.sftpDelete({ path, entryKind }), { ok: true, value: { path, isDirectory: false } });
    assert.equal(tree[path], undefined);
  }
  assert.equal(lstatCalls, 0);
  assert.ok(tree["/target"]);
  const legacy = await service.sftpDelete({ path: "/target" });
  assert.equal(legacy.error.code, "sftp-delete-failed");
  assert.equal(legacy.error.message, "读取文件属性失败，尚未发送删除请求 [LSTAT, SFTP 4] /target: Failure");
  assert.ok(tree["/target"]);
}

// A stale file hint can meet a directory. Retrying REMOVE as RMDIR would
// delete a replacement the operator never confirmed. Keep the raw SFTP status.
{
  const service = makeService({ "/changed": { mode: DIR_MODE } });
  const sftp = service.connections.get("c1").sftp;
  const failure = Object.assign(new Error("Failure"), { code: 4 });
  let unlinkCalls = 0;
  sftp.unlink = (path, cb) => { unlinkCalls++; cb(failure); };
  sftp.rmdir = () => assert.fail("must not retry REMOVE as RMDIR");
  const refused = await service.sftpDelete({ path: "/changed", entryKind: "file" });
  assert.equal(refused.error.code, "sftp-delete-failed");
  assert.equal(refused.error.message, "删除文件或符号链接失败 [REMOVE, SFTP 4] /changed: Failure");
  assert.equal(unlinkCalls, 1);

  sftp.rmdir = (path, cb) => cb(Object.assign(new Error("Permission denied"), { code: 3 }));
  const directory = await service.sftpDelete({ path: "/changed" });
  assert.match(directory.error.message, /删除目录失败.*RMDIR, SFTP 3.*Permission denied.*ACL/u);
}

// An unanswered mutation may already have completed remotely.
{
  const service = makeService({});
  service.config.sftpOperationTimeoutMs = 15;
  const sftp = service.connections.get("c1").sftp;
  for (const error of [new Error("No response from server"), Object.assign(new Error("Connection lost"), { code: 7 })]) {
    sftp.unlink = (path, cb) => cb(error);
    const lost = await service.sftpDelete({ path: "/file", entryKind: "file" });
    assert.match(lost.error.message, /无法确认删除结果.*刷新目录.*REMOVE/u);
    assert.ok(lost.error.message.includes(error.message));
  }
  sftp.unlink = () => {};
  const timedOut = await service.sftpDelete({ path: "/file", entryKind: "file" });
  assert.match(timedOut.error.message, /无法确认删除结果.*刷新目录.*REMOVE.*timed out/u);
}

// ── sftpRename ──
{
  const tree = { "/tmp/old": { mode: FILE_MODE, size: 3 } };
  const service = makeService(tree);
  const renamed = await service.sftpRename({ from: "/tmp/old", to: "/tmp/new" });
  assert.equal(renamed.ok, true);
  assert.deepEqual(renamed.value, { from: "/tmp/old", to: "/tmp/new" });
  assert.ok(tree["/tmp/new"] && !tree["/tmp/old"]);

  const missing = await service.sftpRename({ from: "/tmp/ghost", to: "/tmp/x" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "sftp-rename-failed");
  // The overwrite refusal (and its case-only rename exception) lives in
  // test/p1-regressions.mjs; keeping a second copy here only risked drift.
}

// ── connection resolution errors surface as no-connection ──
{
  const service = makeService({});
  const result = await service.sftpList({ connectionId: "unknown", path: "/" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "no-connection");
}

// ── tool layer: sftp_list registration and execute wiring ──
{
  const tree = {
    "/etc": { isDirectory: true, mode: DIR_MODE, children: [
      { filename: "hostname", attrs: { mode: FILE_MODE, size: 12, mtime: 1700000000 } }
    ] }
  };
  const service = makeService(tree);
  const registered = [];
  service.registerTools({ tools: { register: (def) => registered.push(def) }, effect: () => {} });
  const sftpList = registered.find((def) => def.name === "sftp_list");
  assert.ok(sftpList, "sftp_list tool is registered");
  const value = await sftpList.execute({ path: "/etc" });
  assert.equal(value.entries[0].name, "hostname");
}

console.log("sftp tools: list/mkdir/delete/rename dispatch + error codes: all cases passed");
