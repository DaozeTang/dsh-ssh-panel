/**
 * The remote identity probe: the script's invariants, and what one run means.
 *
 * Two classes of defect are worth locking down here. The script rides inside
 * `sh -c '...'` through the user's login shell, so a single quote in it would
 * break the wire format on exactly the exotic hosts the probe exists for. And
 * the parser is the only thing standing between a chatty device and a false
 * identity: a missing end marker, a non-numeric uid or a relative home must
 * degrade honestly instead of inventing a user or a directory.
 */
import assert from "node:assert/strict";
import {
  IDENTITY_END,
  IDENTITY_MARKER,
  buildIdentityCommand,
  buildIdentityScript,
  buildLoginPathCommand,
  identityDetail,
  identityMismatchWarning,
  identitySummary,
  parseIdentityOutput
} from "../../../src/host/exec/identity.js";

const script = buildIdentityScript();
const lines = script.split("\n");

// ── the wire format ────────────────────────────────────────────────────────
assert.equal(script.includes(String.fromCharCode(39)), false,
  "no single quote may appear: the whole script is wrapped in sh -c '...'");
assert.match(lines[0], /__DSH_SSH_PANEL_ID_V1__/, "the marker opens the run");
assert.match(lines.at(-1), /__DSH_SSH_PANEL_ID_END__/, "the end marker closes it");
assert.match(buildIdentityCommand(), /^sh -c '/, "the command is shell-family agnostic");
assert.equal(buildLoginPathCommand("/bin/bash"), "'/bin/bash' -lc 'printf %s \"$PATH\"'",
  "the login PATH is asked of the login shell, with the inner script kept literal");

/** One canned run, with overrides applied on top. */
function run(overrides = {}, { end = true } = {}) {
  const fields = {
    user: "tangdz", uid: "1023", gid: "1025", groups: "tangdz postgraduate",
    home: "/home/tangdz", shell: "/bin/bash", start: "/home/tangdz",
    host: "lenovol20", sysname: "Linux", kernel: "5.15.0-185-generic", arch: "x86_64",
    os: 'PRETTY_NAME="Ubuntu 22.04.5 LTS"', macos: "",
    path: "/usr/local/sbin:/usr/bin:/bin", docker: "no", cgroup: "0::/init.scope ",
    ...overrides
  };
  const body = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
  return [IDENTITY_MARKER, ...body, ...(end ? [IDENTITY_END] : [])].join("\n");
}

// ── a healthy Linux host ───────────────────────────────────────────────────
{
  const identity = parseIdentityOutput(run(), { requestedUser: "tangdz" });
  assert.equal(identity.probe, "ok");
  assert.equal(identity.user, "tangdz");
  assert.equal(identity.uid, 1023);
  assert.deepEqual(identity.groups, ["tangdz", "postgraduate"]);
  assert.equal(identity.home, "/home/tangdz");
  assert.equal(identity.startDir, "/home/tangdz");
  assert.equal(identity.loginShell, "bash");
  assert.equal(identity.os, "Ubuntu 22.04.5 LTS", "os-release quoting is stripped, not shown raw");
  assert.equal(identity.os.includes("PRETTY_NAME"), false);
  assert.equal(identity.container, null);
  assert.equal(identity.privilege, null);
  assert.equal(identity.loginMismatch, false);
}

// ── os-release quoting variants ────────────────────────────────────────────
for (const [raw, expected] of [
  ['PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"', "Debian GNU/Linux 12 (bookworm)"],
  ["PRETTY_NAME='Alpine Linux v3.20'", "Alpine Linux v3.20"],
  ["PRETTY_NAME=Arch Linux", "Arch Linux"],
  ["", null]
]) {
  const identity = parseIdentityOutput(run({ os: raw }));
  assert.equal(identity.os, expected === null ? "Linux" : expected, `os line ${JSON.stringify(raw)}`);
}

// ── macOS has no os-release: the version answers instead ───────────────────
{
  const identity = parseIdentityOutput(run({ os: "", macos: "14.2.1", sysname: "Darwin", kernel: "23.2.0", arch: "arm64" }));
  assert.equal(identity.os, "macOS 14.2.1");
  assert.equal(identity.hostname, "lenovol20");
}

// ── a device that never answered is not an identity ────────────────────────
assert.equal(parseIdentityOutput(""), null);
assert.equal(parseIdentityOutput("Error: unrecognized command\n<switch>"), null,
  "a network-CLI device that echoes garbage must not become an identity");

// ── a truncated run keeps what arrived, and says it is partial ─────────────
{
  const identity = parseIdentityOutput(run({}, { end: false }));
  assert.equal(identity.probe, "partial");
  assert.equal(identity.user, "tangdz", "fields before the cut are still true");
}

// ── unusable fields degrade to null instead of inventing a value ───────────
{
  const identity = parseIdentityOutput(run({ uid: "not-a-number", gid: "", home: "C:\\Users\\ops", start: "relative/dir", shell: "" }));
  assert.equal(identity.uid, null);
  assert.equal(identity.gid, null);
  assert.equal(identity.home, null, "a Windows drive path is not a POSIX home");
  assert.equal(identity.startDir, null);
  assert.equal(identity.shell, null);
  assert.equal(identity.loginShell, null, "an empty $SHELL must not claim a shell family");
}

// ── groups are capped: a machine with hundreds of them costs no context ────
{
  const many = Array.from({ length: 40 }, (_, index) => `g${index}`).join(" ");
  const identity = parseIdentityOutput(run({ groups: many }));
  assert.equal(identity.groups.length, 17, "16 groups plus the ellipsis marker");
  assert.equal(identity.groups.at(-1), "...");
}

// ── a container is named, because paths inside it are not the host's ───────
assert.equal(parseIdentityOutput(run({ docker: "yes" })).container, "docker");
assert.equal(parseIdentityOutput(run({ cgroup: "1:name=systemd:/kubepods/besteffort/pod1 " })).container, "kubepods");
assert.equal(parseIdentityOutput(run({ cgroup: "12:devices:/docker/abc " })).container, "docker");

// ── root is a fact, and it is not a mismatch ───────────────────────────────
{
  const root = parseIdentityOutput(run({ user: "root", uid: "0", home: "/root", start: "/root" }), { requestedUser: "root" });
  assert.equal(root.privilege, "root");
  assert.equal(root.loginMismatch, false);
  assert.equal(identityMismatchWarning(root, "root"), null);
}

// ── ForceCommand / bastion: the server granted another account ─────────────
{
  const granted = parseIdentityOutput(run({ user: "deploy", uid: "0" }), { requestedUser: "tangdz" });
  assert.equal(granted.loginMismatch, true, "the account behind ssh_exec is not the one we asked for");
  const warning = identityMismatchWarning(granted, "tangdz");
  assert.match(warning, /deploy/);
  assert.match(warning, /tangdz/);
  assert.match(warning, /runs as deploy/, "the warning names the account commands actually run as");
}

// ── summaries ──────────────────────────────────────────────────────────────
{
  const identity = parseIdentityOutput(run());
  assert.equal(identitySummary(identity), "tangdz, home /home/tangdz, Ubuntu 22.04.5 LTS");
  assert.match(identityDetail(identity), /tangdz \(uid 1023, gid 1025\)/);
  assert.match(identityDetail(identity), /home \/home\/tangdz/);
  assert.match(identityDetail(identity), /Ubuntu 22\.04\.5 LTS/);
  assert.equal(identitySummary(null), "");
  assert.equal(identityDetail(undefined), "");
  assert.equal(identitySummary({ probe: "unsupported" }), "",
    "a device that cannot answer says nothing rather than 'undefined'");
}

console.log("identity: ok");