/**
 * sftpHome answers "where does the file pane open".
 *
 * SFTP has no shell expansion, so "~" is not a path the protocol understands:
 * the host resolves `realpath(".")` and the client navigates to the absolute
 * answer. The refusals matter as much as the success — a relative, empty or
 * drive-absolute answer would make the pane render a tree rooted at a path the
 * POSIX breadcrumb math cannot walk, and a refusal is what keeps the old "/"
 * start instead.
 */
import assert from "node:assert/strict";
import SshPanelService from "../../../src/index.js";

function serviceWith(realpath) {
  const service = Object.create(SshPanelService.prototype);
  service.resolveConnection = () => ({ ok: true, connection: { id: "c1" } });
  service.requireSftp = async () => ({
    ok: true,
    sftp: { realpath: (path, callback) => realpath(path, callback) }
  });
  return service;
}

// ── the server's own answer is the home ────────────────────────────────────
{
  const asked = [];
  const service = serviceWith((path, callback) => { asked.push(path); callback(null, "/home/ops"); });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, true, result.error?.message);
  assert.deepEqual(result.value, { path: "/home/ops" });
  assert.deepEqual(asked, ["."], "the home is the session's realpath('.'), not a guessed /home/<user>");
}

// ── a trailing slash is the same directory, so it is normalized away ───────
{
  const service = serviceWith((path, callback) => callback(null, "/home/ops/"));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.value.path, "/home/ops", "the pane compares this string to its crumbs");
}

// ── a server that will not answer keeps the pane at "/" ────────────────────
{
  const service = serviceWith((path, callback) => callback(new Error("Failure")));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "sftp-home-failed");
  assert.match(result.error.message, /Failure/, "the server's own reason survives");
}

// ── only an absolute POSIX path is usable by the pane's path math ──────────
for (const [answer, why] of [
  ["relative/home", "a relative path cannot be crumbed or joined"],
  ["", "an empty answer is not a directory"],
  ["C:/Users/ops", "a Windows drive path has no POSIX ancestors"]
]) {
  const service = serviceWith((path, callback) => callback(null, answer));
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false, `refused: ${why}`);
  assert.equal(result.error.code, "sftp-home-failed");
}

// ── a dead subsystem keeps its own code, so the client can downgrade to SCP
{
  const service = Object.create(SshPanelService.prototype);
  service.resolveConnection = () => ({ ok: true, connection: { id: "c1" } });
  service.requireSftp = async () => ({ ok: false, error: { code: "sftp-failed", message: "could not open SFTP subsystem" } });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "sftp-failed", "the client downgrades on exactly this code");
}

// ── a vanished connection is reported, not turned into a home ──────────────
{
  const service = Object.create(SshPanelService.prototype);
  service.resolveConnection = () => ({ ok: false, error: { code: "connection-lost", message: "gone" } });
  const result = await service.sftpHome({ connectionId: "c1" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "connection-lost");
}

console.log("sftp home: resolution, refusal and fallback codes all passed");
