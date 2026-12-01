/**
 * Learning a PTY's remote tty.
 *
 * The census is what keeps ssh_exec's directory inheritance exact once a
 * connection carries several terminals: the resolver targets one tty by name
 * instead of requiring "the only shell on this transport". The script runs in
 * the login shell, so this spec drives the real generated script against a
 * fake /proc (same technique as exec-cwd.mjs) and can only run on POSIX.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CENSUS_MARKER, buildCensusScript, isPtyPath, parseCensus, pickNewTty } from "../../../src/host/terminal/census.js";
import { buildCwdAwareCommand, extractExecCwd } from "../../../src/host/exec/cwd.js";

// ── parser: only well-formed census lines count ─────────────────────────────
{
  const out = [
    "Welcome to the device",
    `${CENSUS_MARKER} /dev/pts/3 1234 9988 1000`,
    `${CENSUS_MARKER} /dev/pts/4 77 12345 0`,
    // Four columns is what the probe printed before the uid column existed: a
    // connection whose host half is older still yields rows, with uid unknown.
    `${CENSUS_MARKER} /dev/pts/5 66 5555`,
    // "-" is the probe saying it could not read /proc/<pid>/status. It must not
    // collapse into 0, which would claim the shell belongs to root.
    `${CENSUS_MARKER} /dev/pts/6 55 4444 -`,
    `${CENSUS_MARKER} /dev/pts/7 44 3333 root`,
    `${CENSUS_MARKER} not-a-tty 5 6 1000`,
    `${CENSUS_MARKER} /dev/pts/9 abc 10 1000`,
    `${CENSUS_MARKER}`,
    "\u0007garbage"
  ].join("\r\n");
  assert.deepEqual(parseCensus(out), [
    { tty: "/dev/pts/3", pid: 1234, startTime: 9988, uid: 1000 },
    { tty: "/dev/pts/4", pid: 77, startTime: 12345, uid: 0 },
    { tty: "/dev/pts/5", pid: 66, startTime: 5555, uid: null },
    { tty: "/dev/pts/6", pid: 55, startTime: 4444, uid: null },
    { tty: "/dev/pts/7", pid: 44, startTime: 3333, uid: null }
  ]);
  assert.deepEqual(parseCensus(""), []);
  assert.deepEqual(parseCensus(undefined), []);
  assert.equal(isPtyPath("/dev/pts/12"), true);
  assert.equal(isPtyPath("/dev/tty1"), true);
  assert.equal(isPtyPath("/dev/ttys001"), true);
  assert.equal(isPtyPath("/dev/pts/x"), false);
  assert.equal(isPtyPath("/dev/null"), false);
}

// ── diff selection ──────────────────────────────────────────────────────────
{
  const before = [{ tty: "/dev/pts/1" }, { tty: "/dev/pts/2" }];
  assert.equal(pickNewTty(before, [...before, { tty: "/dev/pts/3" }]), "/dev/pts/3");
  assert.equal(pickNewTty(before, before), null, "no new shell means nothing to learn");
  assert.equal(pickNewTty(before, [...before, { tty: "/dev/pts/3" }, { tty: "/dev/pts/4" }]), null, "an ambiguous diff is refused");
  assert.equal(pickNewTty([], [{ tty: "/dev/pts/3" }]), "/dev/pts/3");
}

// ── the generated script against a real /proc shape ─────────────────────────
if (process.platform === "win32") {
  console.log("terminal census: script half skipped on Windows (POSIX /proc is the subject under test)");
} else {
  const root = mkdtempSync(join(tmpdir(), "dsh-census-test-"));
  const procRoot = join(root, "proc");
  mkdirSync(procRoot);
  const cwdOne = join(root, "one");
  const cwdTwo = join(root, "two");
  mkdirSync(cwdOne);
  mkdirSync(cwdTwo);

  /**
   * One interactive login shell; startTime is /proc/<pid>/stat field 22.
   * `uid` writes the /proc/<pid>/status "Uid:" line; null leaves the file
   * absent, which is how an unreadable status of another user's process looks.
   */
  function shell(pid, { tty = "/dev/pts/1", directory = cwdOne, startTime = 100, connection = "test-transport", foreground = true, uid = 1000 } = {}) {
    const dir = join(procRoot, String(pid));
    mkdirSync(join(dir, "fd"), { recursive: true });
    symlinkSync(tty, join(dir, "fd/0"));
    symlinkSync(directory, join(dir, "cwd"));
    writeFileSync(join(dir, "comm"), "bash\n");
    writeFileSync(join(dir, "environ"), `SSH_CONNECTION=${connection}\0`);
    writeFileSync(join(dir, "cmdline"), "-bash\0");
    // /proc/<pid>/stat fields after the comm section: state ppid pgrp session
    // tty_nr tpgid, then 13 more up to itrealvalue, then starttime (#20).
    writeFileSync(join(dir, "stat"), `${pid} (bash) S 1 ${pid} 100 34816 ${foreground ? pid : 101} 0 ${Array.from({ length: 12 }, () => 0).join(" ")} ${startTime} 0 0\n`);
    // /proc/<pid>/status: real, gid, and the four "Uid:" values (real,
    // effective, saved, filesystem) — the census reads the first one.
    if (uid !== null) {
      writeFileSync(join(dir, "status"), `Name:\tbash\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${uid}\t${uid}\t${uid}\t${uid}\nGroups:\t${uid}\n`);
    }
  }

  const census = () => spawnSync("/bin/sh", ["-c", buildCensusScript({ procRoot })], {
    cwd: root, env: { ...process.env, SSH_CONNECTION: "test-transport" }, encoding: "utf8"
  });
  const runCwd = (command, tty) => spawnSync("/bin/sh", ["-c", buildCwdAwareCommand(command, { procRoot, tty })], {
    cwd: root, env: { ...process.env, SSH_CONNECTION: "test-transport" }, encoding: "utf8"
  });

  try {
    // No candidate: the script stays silent instead of failing the caller.
    const empty = census();
    assert.equal(empty.status, 0);
    assert.deepEqual(parseCensus(empty.stdout), []);

    shell(101, { tty: "/dev/pts/1", directory: cwdOne, startTime: 100, uid: 1000 });
    shell(303, { tty: "/dev/pts/2", directory: cwdTwo, startTime: 200, uid: 0 });
    shell(404, { tty: "/dev/pts/3", directory: cwdTwo, startTime: 300, connection: "other-transport" });
    shell(505, { tty: "/dev/null", directory: cwdTwo, startTime: 400 });
    // No status file: /proc/<pid>/status is unreadable for another user's
    // process, so this is the normal shape of "whose shell I cannot tell".
    shell(606, { tty: "/dev/pts/4", directory: cwdTwo, startTime: 500, uid: null });

    const rows = parseCensus(census().stdout);
    assert.deepEqual(rows.map((row) => row.tty).sort(), ["/dev/pts/1", "/dev/pts/2", "/dev/pts/4"], "another transport's shell and a non-tty stdin are excluded");
    assert.deepEqual(rows.map((row) => row.startTime).sort((a, b) => a - b), [100, 200, 500], "start times come from stat, not from pid order");
    const uidByTty = new Map(rows.map((row) => [row.tty, row.uid]));
    assert.equal(uidByTty.get("/dev/pts/1"), 1000, "the fifth column is the uid owning the shell, read from /proc/<pid>/status");
    assert.equal(uidByTty.get("/dev/pts/2"), 0, "root reports 0, the one value that may never stand in for unknown");
    assert.equal(uidByTty.get("/dev/pts/4"), null, "an unreadable status file stays unknown instead of claiming root");

    // Two idle terminals on one transport: the tty filter picks the right one,
    // which is exactly the case where the pre-0.3.0 "unique shell" rule gave up.
    const unfiltered = runCwd("pwd -P");
    assert.equal(extractExecCwd(unfiltered.stdout).cwd, null, "without a tty the ambiguity is reported, not guessed");
    assert.match(unfiltered.stderr, /multiple interactive shells/);

    const first = runCwd("pwd -P", "/dev/pts/1");
    assert.equal(first.status, 0);
    // pwd -P resolves symlinks: on macOS /var is a link to /private/var.
    const realOne = realpathSync(cwdOne);
    const realTwo = realpathSync(cwdTwo);
    assert.equal(extractExecCwd(first.stdout).cwd, realOne, "the filter lands in the first terminal's directory");
    const second = runCwd("pwd -P", "/dev/pts/2");
    assert.equal(second.status, 0);
    assert.equal(extractExecCwd(second.stdout).cwd, realTwo, "and the second one in its own");

    // A tty that no longer has a shell degrades to the login directory; the
    // command still runs (never blocked for a diagnostic mismatch).
    const stale = runCwd("echo RAN", "/dev/pts/99");
    assert.equal(stale.status, 0);
    assert.match(stale.stdout, /RAN/);
    assert.equal(extractExecCwd(stale.stdout).cwd, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("terminal census: parser, tty diff, unclaimed fallback, script and tty-targeted cwd: passed");
}
