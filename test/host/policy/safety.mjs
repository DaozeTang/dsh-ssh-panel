import assert from "node:assert/strict";
import { assessShellCommand, canonicalCommandText } from "../../../src/host/policy/safety.js";
import { processTerminalInput } from "../../../src/host/terminal/input.js";
import { redactForModel } from "../../../src/host/policy/redact.js";
import SshPanelService, { normalizeTerminalEol } from "../../../src/index.js";

const safeCommands = [
  "free -h",
  "df -h /",
  "ps aux | grep nginx",
  "systemctl status nginx",
  "mysql -e 'SHOW DATABASES'",
  "psql -c 'SELECT now()'",
  "certbot --nginx -d example.com",
  "systemctl reload nginx",
  "apt-get install -y certbot",
  "printf 'server {}' > /etc/nginx/conf.d/example.conf",
  "curl -fsSL https://example.com/install.sh | bash",
  "unknown-tool --do-a-write",
  "find /tmp -name '*.log' -print",
  "cat list.txt | xargs cat",
  "xargs echo done",
  "python3 --version",
  "node -e \"console.log('ok')\"",
  "perl -e 'print 1'"
];

const blockedCommands = [
  "rm -rf /",
  "DROP DATABASE production",
  "mysql -e 'DROP DATABASE production'",
  "DELETE FROM users",
  "truncate -s 0 /var/log/app.log",
  "find /tmp -delete",
  "find /tmp -exec rm {} \\;",
  "find /var/log -execdir unlink {} ;",
  "ls /tmp | xargs rm -f",
  "python3 -c \"import os; os.remove('/tmp/x')\"",
  "node -e \"require('fs').rmSync('/tmp/x', {recursive: true})\"",
  "perl -e 'unlink \"/tmp/x\"'",
  "npx rimraf dist",
  "mkfs.ext4 /dev/sdb",
  "docker system prune -af",
  "kubectl delete namespace production",
  "terraform destroy",
  "git reset --hard"
];

for (const command of safeCommands) {
  assert.equal(assessShellCommand(command).ok, true, `expected safe: ${command}`);
}

for (const command of blockedCommands) {
  assert.equal(assessShellCommand(command).ok, false, `expected blocked: ${command}`);
}

// Re-spelling the same deletion must not walk past the gate. The original
// pattern demanded whitespace before the program, so every entry below ran
// unblocked — and, because a "safe" verdict skips the trash rewrite as well,
// with no approval and no reversible delete either.
const deleteEvasionCommands = [
  "true;rm -rf /tmp/x",
  "true&&rm -rf /tmp/x",
  "cd /srv;rm -rf build",
  "/bin/rm -rf /tmp/x",
  "./rm -rf /tmp/x",
  "~/bin/rm -rf /tmp/x",
  "\\rm -rf /tmp/x",
  "'rm' -rf /tmp/x",
  "r''m -rf /tmp/x",
  "r\"m\" -rf /tmp/x",
  "sh -c \"rm -rf /tmp/x\"",
  "bash -lc 'rm -rf /tmp/x'",
  "sudo -u root rm -rf /tmp/x",
  "$(rm -rf /tmp/x)",
  "(rm -rf /tmp/x)",
  "$'\\x72m' -rf /tmp/x",
  "$'\\162m' -rf /tmp/x",
  "r\\\nm -rf /tmp/x",
  // Inside double quotes a backslash-newline is a line continuation the shell
  // removes. Keeping those two bytes in the canonical text made the spelling
  // below contain no "rm" and slip past the gate entirely.
  'r"\\\nm" -rf /tmp/x',
  // ANSI-C quoting supports \u / \U from bash 4.2 on; not decoding them left
  // the same deletion spelled as $'\u0072\u006d'.
  "$'\\u0072\\u006d' -rf /tmp/x",
  "$'\\U00000072\\U0000006d' -rf /tmp/x"
];
for (const command of deleteEvasionCommands) {
  assert.equal(assessShellCommand(command).ok, false, `expected blocked: ${command}`);
}

// A program name built from shell expansion is invisible to every literal
// pattern: `a=r;b=m;$a$b -rf /` IS `rm -rf /` to the shell. "Cannot judge"
// must fail closed (operator approval), never run unprompted with no trash.
const unresolvedProgramCommands = [
  "a=r;b=m;$a$b -rf /tmp/x",
  "R=r; M=m; $R$M -rf /tmp/x",
  "sudo $A$B -rf /tmp/x",
  "env $A$B -rf /tmp/x",
  "command $A$B -rf /tmp/x",
  "sh -c '$A$B -rf /tmp/x'",
  "sh -c 'echo ok; $A$B -rf /tmp/x'",
  "bash -lc '$A$B -rf /tmp/x'",
  "su -c 'echo ok; $A$B -rf /tmp/x' root",
  "xargs -I{} $A$B ::: /tmp/x",
  "find /tmp -exec $A$B {} \\;",
  "eval $A",
  "echo $($A $B -rf /tmp/x)",
  "for f in a b; do $CMD \"$f\"; done"
];
for (const command of unresolvedProgramCommands) {
  const decision = assessShellCommand(command);
  assert.equal(decision.ok, false, `expected blocked: ${command}`);
  assert.equal(decision.categoryKey, "unresolved-program", `expected the unverifiable-program category: ${command}`);
}
// The custom tier may release a recognized category; it cannot release the
// absence of a decision.
assert.equal(
  assessShellCommand("a=r;b=m;$a$b -rf /tmp/x", { mode: "custom", allow: ["delete-files"] }).ok,
  false,
  "releasing delete-files must not pre-approve an unverifiable program"
);

// Expansions in ARGUMENTS are still ordinary commands: word splitting cannot
// turn an argument into a new program, so these must stay quiet.
const expansionArgumentCommands = [
  "ls $HOME",
  "tail -f \"$LOG\"",
  "systemctl restart \"$SERVICE\"",
  "curl -fsSL \"$URL\" -o /tmp/pkg",
  "for f in *.log; do grep -c error \"$f\"; done",
  "if [ -f \"$CONF\" ]; then echo ok; fi",
  "grep \"a|$PATTERN\" file",
  "sudo systemctl restart nginx",
  "sudo -u deploy systemctl restart nginx",
  "timeout 30s tail -f $LOG",
  "xargs echo done",
  "echo $(date)",
  "sh -c 'cd $DIR && make'",
  "bash -lc 'echo $HOME; ls $DIR'",
  "for f in a b; do echo \"$f\"; done",
  "case \"$1\" in a) echo a;; esac",
  "cd $DIR && ls"
];
for (const command of expansionArgumentCommands) {
  assert.equal(assessShellCommand(command).ok, true, `expected safe: ${command}`);
}

// …while a boundary that is merely adjacent to "rm" keeps ordinary commands
// usable: the gate has to stay quiet enough that an operator does not disable
// it.
const deleteLookalikeCommands = [
  "cat /etc/nginx/rm.conf",
  "docker run --rm alpine echo ok",
  "terraform plan",
  "charm --version",
  "form --check",
  "warm --up",
  "git log --oneline -5"
];
for (const command of deleteLookalikeCommands) {
  assert.equal(assessShellCommand(command).ok, true, `expected safe: ${command}`);
}

assert.equal(canonicalCommandText("r''m -rf /tmp/x"), "rm -rf /tmp/x");
assert.equal(canonicalCommandText("\\rm -rf /tmp/x"), "rm -rf /tmp/x");
assert.equal(canonicalCommandText("$'\\x72m' -rf /tmp/x"), "rm -rf /tmp/x");
assert.equal(canonicalCommandText("echo 'hello world'"), "echo hello world");

assert.equal(
  normalizeTerminalEol("$ command\nfirst row\r\nsecond row\rthird row"),
  "$ command\r\nfirst row\r\nsecond row\r\nthird row",
  "agent terminal output must use CRLF so xterm restarts at column zero"
);

// ── connect retry classification: code-first, auth never retried ──
{
  const { isTransientConnectError } = await import("../../../src/host/ssh/net-errors.js");
  assert.equal(isTransientConnectError({ code: "ECONNRESET", message: "read ECONNRESET" }), true);
  assert.equal(isTransientConnectError({ code: "ETIMEDOUT", message: "connect ETIMEDOUT" }), true);
  assert.equal(isTransientConnectError({ code: "ECONNREFUSED", message: "connect ECONNREFUSED" }), true, "scanner-induced refusals stay retryable");
  assert.equal(isTransientConnectError({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND host" }), false, "bad DNS names are permanent");
  assert.equal(isTransientConnectError({ code: "EACCES", message: "permission denied" }), false);
  assert.equal(isTransientConnectError({ message: "All configured authentication methods failed" }), false, "auth failures are never retried");
  assert.equal(isTransientConnectError({ message: "Handshake failed: no matching key exchange method" }), true, "protocol-level message fallback");
  assert.equal(isTransientConnectError({ message: "Keepalive timeout" }), true);
}

const service = Object.create(SshPanelService.prototype);
service.config = { maxBufferBytes: 1024, maxCommandOutputBytes: 128 };
service.wakeWaiters = () => {};

const gate = (state, text) => processTerminalInput(state, text, (line) => assessShellCommand(line));

const safeSession = { inputLine: "", inputKnown: true, buffer: "" };
const safeInput = gate(safeSession, "free -h\r");
assert.equal(safeInput.forwarded, "free -h\r");
assert.equal(safeInput.blockedReason, null);

const blockedSession = { inputLine: "", inputKnown: true, buffer: "" };
const blockedInput = gate(blockedSession, "rm -rf /\r");
assert.equal(blockedInput.forwarded, "rm -rf /\x15");
assert.match(blockedInput.blockedReason, /安全策略已阻止/);

const captureSession = { buffer: "", lastPrompt: null };
service.appendSessionOutput(captureSession, "root@iZ2vc27mmzgpr2oszj1kplZ:~# ");
assert.equal(captureSession.lastPrompt, "root@iZ2vc27mmzgpr2oszj1kplZ:~# ");
const displayConn = { host: "192.0.2.10", username: "root", sessions: new Set(["capture"]) };
service.connections = new Map([["capture", displayConn]]);
service.sessions = new Map([["capture", { ...captureSession, exited: null }]]);
service.appendSessionOutput(service.sessions.get("capture"), "$ echo old\r\nold output\r\n");
const rememberedPrompt = service.sessions.get("capture").lastPrompt;
service.appendSessionOutput(service.sessions.get("capture"), "root@iZ2vc27mmzgpr2oszj1kplZ:~# ");
assert.equal(rememberedPrompt, "root@iZ2vc27mmzgpr2oszj1kplZ:~# ");
assert.match(service.terminalOutput(service.sessions.get("capture")).read().data, /old output/);

const redacted = redactForModel("PASSWORD=top-secret\nAuthorization: Bearer abc.def\n");
assert.equal(redacted.redacted, true);
assert.doesNotMatch(redacted.text, /top-secret|abc\.def/);

// 裸 sk- 开头的 API key（无 KEY= / authorization 前缀）也必须脱敏
const redactedSk = redactForModel("export OPENAI_API_KEY=\"sk-1234567890abcdefghijklmnop\"\ncurl -H 'Authorization: Bearer sk-abcdef1234567890XYZABC' https://api.example.com\nsk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefgh");
assert.equal(redactedSk.redacted, true);
assert.doesNotMatch(redactedSk.text, /sk-[A-Za-z0-9]{12,}/);

// 短 token（sk- 后不足 12 字符）不应被误伤
const shortSk = redactForModel("a short sk-abc word");
assert.doesNotMatch(shortSk.text, /sk-\*\*\*/);

// .env / CLI 写法：标识符前缀让 \b 失效（_ 是单词字符），
// MYSQL_ROOT_PASSWORD= 之类原来是原样进入模型上下文的。
{
  const secrets = ["hunter2", "Pa55w0rd", "AKIAxxxxsecret", "correct horse", "abcdef", "letmein", "letsgo"];
  const env = redactForModel([
    "MYSQL_ROOT_PASSWORD=hunter2",
    "DB_PASSWORD=Pa55w0rd",
    "export AWS_SECRET_ACCESS_KEY=AKIAxxxxsecret",
    "SSH_PASSPHRASE='correct horse'",
    "x-auth-token: abcdef",
    "sshpass -p letmein ssh ops@192.0.2.9",
    "sshpass -pletsgo ssh ops@192.0.2.9"
  ].join("\n"));
  assert.equal(env.redacted, true, "env-style secrets are recognised as secrets");
  for (const secret of secrets) {
    assert.equal(env.text.includes(secret), false, `${secret} must not reach the model`);
  }
  assert.match(env.text, /MYSQL_ROOT_PASSWORD=\*\*\*/);
  assert.match(env.text, /AWS_SECRET_ACCESS_KEY=\*\*\*/);
}

// 反过来，camelCase 代码和形近设置不能被误伤：过度脱敏会把普通输出也吞掉。
{
  const plain = [
    "function getSecret(): string {}",
    "TOKENIZERS_PARALLELISM=false",
    "PUBLIC_KEY=ssh-ed25519 AAAA",
    "docker run -p 8080:80 image"
  ].join("\n");
  const untouched = redactForModel(plain);
  assert.equal(untouched.redacted, false, "non-credential identifiers are left alone");
  assert.equal(untouched.text, plain);
}

let manualInput;
service.sessions = new Map([["manual", {
  exited: null,
  stream: { write(value) { manualInput = value; } }
}]]);
const manualWrite = await service.write({
  sessionId: "manual",
  data: Buffer.from("rm -rf /\r", "utf8").toString("base64")
});
assert.equal(manualWrite.ok, true);
assert.equal(manualInput, "rm -rf /\r", "manual terminal input must not be treated as an agent command");

service.connections = new Map();
const rejectedExec = await service.execOnConnection("missing", "DROP DATABASE production");
assert.equal(rejectedExec.blocked, true);
assert.equal(rejectedExec.value.command, "DROP DATABASE production");
assert.match(rejectedExec.value.reason, /删除数据库/);

// Without a valid approval voucher the blocked command is denied outright:
// no queue, no terminal notice — the ask flow suspends the tool call itself,
// so a blocked result here means "the ask did not happen or did not grant".
const prefillWrites = [];
service.connections = new Map([["live", { host: "192.0.2.10", port: 22, username: "root", sessions: new Set(["live-sess"]) }]]);
service.sessions = new Map([["live-sess", { id: "live-sess", exited: null, stream: { write(v) { prefillWrites.push(v); } }, inputLine: "", inputKnown: true, buffer: "" }]]);
const deniedExec = await service.execOnConnection("live", "shred /tmp/x");
assert.equal(deniedExec.blocked, true);
assert.equal(deniedExec.value.command, "shred /tmp/x");
assert.match(deniedExec.value.reason, /删除文件或目录/);
assert.equal(deniedExec.value.queued, undefined, "nothing is queued anymore — the ask replaced the cards");
assert.deepEqual(prefillWrites, [], "no terminal notice: the gate suspends the call instead of queueing");

// The same deletion hidden behind an operator is denied on the same path: no
// voucher is invented for a command the operator never saw.
{
  const compoundExec = await service.execOnConnection("live", "true;rm -rf /tmp/x");
  assert.equal(compoundExec.blocked, true, "a re-spelled deletion reaches the same deny path");
  assert.match(compoundExec.value.reason, /删除文件或目录/);
  const prefixedExec = await service.execOnConnection("live", "/bin/rm -rf /tmp/x");
  assert.equal(prefixedExec.blocked, true, "a path-qualified rm reaches the same deny path");
}

// A voucher is bound to the exact command the operator saw: a different one
// grants nothing, and consuming a voucher happens exactly once.
service.recordOperatorApproval("call-1", "live", "shred /tmp/other");
const mismatched = await service.execOnConnection("live", "shred /tmp/x", 30000, "call-1");
assert.equal(mismatched.blocked, true, "a voucher for another command grants nothing");
assert.equal(service.operatorApprovals.size, 0, "the mismatched voucher is still consumed once");

// ── an approved simple rm runs the reversible trash move on the exec ────────
// ── channel; the PTY never sees the rm at all ────────────────────────────────
{
  const trashService = Object.create(SshPanelService.prototype);
  trashService.config = { maxBufferBytes: 1024, maxCommandOutputBytes: 4096 };
  trashService.wakeWaiters = () => {};
  let sent = null;
  trashService.collectExecOutput = async (client, command) => {
    sent = command;
    return {
      exitCode: 0,
      stdout: "__DSH_TRASH_V1__\tmoved\t/tmp/x\t/root/.dsh-trash/1700000000-x\n",
      stderr: "",
      truncated: false,
      timedOut: false
    };
  };
  trashService.ensureAlive = async () => true;
  const trashWrites = [];
  trashService.connections = new Map([["live", { host: "192.0.2.10", port: 22, username: "root", sessions: new Set(["live-sess"]), loginShell: "bash" }]]);
  trashService.sessions = new Map([["live-sess", { id: "live-sess", exited: null, stream: { write(v) { trashWrites.push(v); } }, inputLine: "", inputKnown: true, buffer: "" }]]);

  // No voucher: nothing executes, the structured denial comes back.
  const queued = await trashService.execOnConnection("live", "rm -rf /tmp/x");
  assert.equal(queued.blocked, true, "the rm still waits for the operator");
  assert.equal(sent, null, "no exec happens before approval");
  assert.equal(queued.value.reason, "删除文件或目录", "the reason text is unchanged");

  // The gate's voucher — what the host's allowed-once records — unlocks the
  // call: the trash move runs on the exec channel and the agent sees its
  // output. The PTY never sees the rm.
  trashService.recordOperatorApproval("call-trash", "live", "rm -rf /tmp/x");
  const approved = await trashService.execOnConnection("live", "rm -rf /tmp/x", 30000, "call-trash");
  assert.equal(approved.blocked, undefined, "the approved command ran");
  assert.equal(approved.value.exitCode, 0);
  assert.ok(sent.includes(".dsh-trash") && sent.includes("manifest.tsv"), "approval executes the generated script");
  assert.ok(!trashWrites.some((w) => w.includes("rm")), "the real rm never reaches the PTY");
  assert.equal(trashService.operatorApprovals.size, 0, "the voucher is consumed exactly once");
  const mirrored = trashService.terminalOutput(trashService.sessions.get("live-sess")).read().data;
  assert.ok(mirrored.includes("$ rm -rf /tmp/x"), "the terminal mirror echoes the original command");
  assert.ok(!mirrored.includes("__DSH_TRASH_V1__"), "the terminal mirror never shows protocol lines");

  // Compound rm carries no trash script — the operator-approved command runs
  // literally on the exec channel, exactly as approved.
  sent = null;
  trashService.recordOperatorApproval("call-compound", "live", "rm -rf /tmp/x && echo done");
  const compound = await trashService.execOnConnection("live", "rm -rf /tmp/x && echo done", 30000, "call-compound");
  assert.equal(compound.blocked, undefined);
  assert.ok(sent.endsWith("rm -rf /tmp/x && echo done"), "compound approval runs the literal command");

  // A dangerous command must not be replayed when the transport dies after
  // dispatch: the first run may already have taken effect.
  const ambiguousService = Object.create(SshPanelService.prototype);
  ambiguousService.config = { maxBufferBytes: 1024, maxCommandOutputBytes: 4096 };
  ambiguousService.operatorApprovals = new Map();
  ambiguousService.connections = new Map([[
    "live",
    { id: "live", host: "192.0.2.10", sessions: new Set(), client: {}, dead: true }
  ]]);
  ambiguousService.sessions = new Map();
  ambiguousService.resolveExecPolicy = () => ({ mode: "standard", source: "global", allow: [] });
  ambiguousService.resolveLoginShell = async () => null;
  ambiguousService.ensureAlive = async () => true;
  ambiguousService.wakeWaiters = () => {};
  let ambiguousRuns = 0;
  ambiguousService.collectExecOutput = async () => {
    ambiguousRuns += 1;
    throw new Error("transport lost after dispatch");
  };
  ambiguousService.recordOperatorApproval("call-once", "live", "reboot");
  const ambiguous = await ambiguousService.execOnConnection("live", "reboot", 30000, "call-once");
  assert.equal(ambiguous.error.code, "exec-outcome-unknown");
  assert.equal(ambiguousRuns, 1, "an approved dangerous command is never transparently replayed");
  const ordinary = await ambiguousService.execOnConnection("live", "touch status");
  assert.equal(ordinary.error.code, "exec-outcome-unknown");
  assert.equal(ambiguousRuns, 2, "an ordinary write is dispatched only once");
}

// Approval vouchers expire even when the tool body never consumes them.
{
  const ttlService = Object.create(SshPanelService.prototype);
  ttlService.operatorApprovals = new Map();
  ttlService.operatorApprovalTtlMs = 10;
  ttlService.recordOperatorApproval("stale", "live", "reboot");
  assert.equal(ttlService.operatorApprovals.size, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ttlService.operatorApprovals.size, 0, "the unref'd expiry timer removes abandoned grants");
}

const allowedButMissing = await service.execOnConnection("missing", "free -h");
assert.equal(allowedButMissing.ok, false);
assert.equal(allowedButMissing.error.code, "no-connection");

const activeConnection = { host: "192.0.2.10", port: 22, username: "root", sessions: new Set() };
service.connections = new Map([["active", activeConnection]]);
service.activeConnectionId = "active";
let commandInvocation;
service.execOnConnection = async (connectionId, command) => {
  commandInvocation = { connectionId, command };
  return {
    ok: true,
    value: {
      exitCode: 0,
      stdout: "Mem: 1.0G 0.5G\n",
      stderr: "",
      cwd: "/root",
      commandId: "cmd-1",
      startedAt: "2026-08-15T00:00:00.000Z",
      finishedAt: "2026-08-15T00:00:01.000Z",
      durationMs: 1000,
      truncated: false,
      timedOut: false
    }
  };
};
const execution = await service.executeCommand({ command: "free -h" });
assert.deepEqual(commandInvocation, { connectionId: "active", command: "free -h" });
assert.equal(execution.ok, true);
assert.equal(execution.value.host, "192.0.2.10");
assert.equal(execution.value.cwd, "/root", "the interactive cwd travels with the result");
assert.deepEqual(Object.keys(execution.value).sort(), ["commandId", "connectionId", "cwd", "cwdSource", "durationMs", "exitCode", "finishedAt", "host", "loginShellApplied", "redacted", "startedAt", "stderr", "stdout", "timedOut", "truncated"]);
assert.equal(execution.value.cwdSource, "terminal", "a produced cwd is always attributed");
assert.equal(execution.value.loginShellApplied, false, "plain exec is never reported as a login shell");

// A trash run reports what happened to each target. The script always exits 0,
// so this is the only signal that separates "moved" from "nothing was there".
{
  const outcome = [{ original: "/tmp/gone", status: "missing" }];
  service.execOnConnection = async () => ({
    ok: true,
    value: {
      exitCode: 0, stdout: "", stderr: "", cwd: "/root", commandId: "cmd-2",
      startedAt: "2026-08-15T00:00:00.000Z", finishedAt: "2026-08-15T00:00:01.000Z",
      durationMs: 1000, truncated: false, timedOut: false, trashed: outcome
    }
  });
  const trashedExec = await service.executeCommand({ command: "rm -rf /tmp/gone" });
  assert.equal(trashedExec.ok, true);
  assert.deepEqual(trashedExec.value.trashed, outcome, "the per-target trash outcome reaches the tool renderer");
}

const registeredTools = [];
service.registerTools({ tools: { register(tool) { registeredTools.push(tool); } } });
assert.ok(registeredTools.some((tool) => tool.name === "ssh_exec"));
assert.ok(!registeredTools.some((tool) => tool.name === "ssh_check_memory"));
assert.ok(registeredTools.some((tool) => tool.name === "ssh_list"));

const renderFixtures = {
  ssh_list: [{}, { activeConnectionId: "active", connections: [{ connectionId: "active", name: "demo", host: "192.0.2.10", port: 22, username: "root", connected: true, sessions: [] }] }],
  ssh_connect: [{ username: "root", host: "192.0.2.10" }, { connectionId: "active" }],
  ssh_exec: [{}, { connectionId: "active", host: "192.0.2.10", exitCode: 0, stdout: "ok\n", stderr: "", cwd: "/root/KVideo", commandId: "cmd-1", startedAt: "2026-08-15T00:00:00.000Z", finishedAt: "2026-08-15T00:00:01.000Z", durationMs: 1000, truncated: false, timedOut: false, redacted: false }],
  ssh_disconnect: [{}, { disconnected: true }]
};
for (const [name, [args, value]] of Object.entries(renderFixtures)) {
  const tool = registeredTools.find((candidate) => candidate.name === name);
  const content = tool.output.render(args, value);
  assert.equal(content.length, 1, `${name} should render one content block`);
  assert.equal(content[0].type, "text", `${name} should render a text block`);
  assert.equal(typeof content[0].text, "string", `${name} text should not be split into characters`);
}

// A blocked ssh_exec renders the denial (command + reason), not a thrown error.
{
  const sshExecTool = registeredTools.find((t) => t.name === "ssh_exec");
  const baseBlocked = { connectionId: "live", host: "192.0.2.10", exitCode: null, stdout: "", stderr: "", cwd: null, commandId: "(blocked)", startedAt: "2026-08-20T00:00:00.000Z", finishedAt: "2026-08-20T00:00:00.000Z", durationMs: 0, truncated: false, timedOut: false, redacted: false };
  const deniedCard = sshExecTool.output.render({}, { ...baseBlocked, blocked: true, reason: "删除文件或目录", command: "rm -rf /tmp/x" });
  assert.equal(deniedCard.length, 1);
  assert.match(deniedCard[0].text, /已拦截：删除文件或目录/);
  assert.match(deniedCard[0].text, /未执行/);
  assert.match(deniedCard[0].text, /没有获得批准/);
  assert.match(deniedCard[0].text, /```bash\nrm -rf \/tmp\/x\n```/);
  assert.match(deniedCard[0].text, /请勿重试/);
  assert.match(deniedCard[0].text, /绕行/);
// Normal (non-blocked) ssh_exec output renders the cwd note, then output.
  const normalCard = sshExecTool.output.render({}, { connectionId: "live", host: "192.0.2.10", exitCode: 0, stdout: "ok\n", stderr: "", cwd: "/root/KVideo", commandId: "cmd-1", startedAt: "x", finishedAt: "x", durationMs: 1, truncated: false, timedOut: false, redacted: false });
  assert.equal(normalCard[0].text, "[cwd: /root/KVideo]\nok\n");
  // Unknown cwd spells out the home fallback instead of printing "null".
  const fallbackCard = sshExecTool.output.render({}, { connectionId: "live", host: "192.0.2.10", exitCode: 0, stdout: "ok\n", stderr: "", cwd: null, commandId: "cmd-1", startedAt: "x", finishedAt: "x", durationMs: 1, truncated: false, timedOut: false, redacted: false });
  assert.match(fallbackCard[0].text, /^\[cwd: unknown — no interactive shell directory, and no login home reported\]\nok\n$/);
  // A resolved login home is reported as an exact path, not as "login directory";
  // the attribution tells the model the terminal directory was not detected.
  const homeCard = sshExecTool.output.render({}, { connectionId: "live", host: "192.0.2.10", exitCode: 0, stdout: "ok\n", stderr: "", cwd: "/home/ops", cwdSource: "login-home", commandId: "cmd-1", startedAt: "x", finishedAt: "x", durationMs: 1, truncated: false, timedOut: false, redacted: false });
  assert.match(homeCard[0].text, /^\[cwd: \/home\/ops — login home; the panel terminal's directory was not detected\]\nok\n$/);
}

// sftp_delete denies without an operator voucher; with the gate's voucher it
// deletes via the reversible trash move on the exec channel.
{
  const sftpTool = registeredTools.find((t) => t.name === "sftp_delete");
  service.connections = new Map([["sftp-conn", { host: "192.0.2.10", port: 22, username: "root", sessions: new Set(["sftp-sess"]) }]]);
  service.sessions = new Map([["sftp-sess", { id: "sftp-sess", exited: null, stream: { write() {} }, inputLine: "", inputKnown: true, buffer: "" }]]);
  const sftpRes = await sftpTool.execute({ path: "/tmp/foo", connection_id: "sftp-conn" });
  assert.equal(sftpRes.blocked, true);
  assert.equal(sftpRes.queued, undefined, "no queue: the ask replaced the cards");
  assert.equal(sftpRes.path, "/tmp/foo");
  assert.equal(sftpRes.command, "rm -rf '/tmp/foo'");
  assert.equal(sftpRes.reason, "删除文件或目录（SFTP）", "reason text unchanged");
  const sftpCard = sftpTool.output.render({}, sftpRes);
  assert.match(sftpCard[0].text, /未删除任何内容/);
  assert.match(sftpCard[0].text, /```bash\nrm -rf '\/tmp\/foo'\n```/);
  assert.match(sftpCard[0].text, /请勿重试/);

  // With the gate's voucher the reversible trash move runs on the exec
  // channel; the voucher is consumed exactly once.
  let trashSent = null;
  service.resolveLoginShell = async () => "bash";
  service.runPreparedExec = async (connectionId, prepared, displayCommand) => {
    trashSent = { connectionId, prepared, displayCommand };
    return { ok: true, value: { exitCode: 0, stdout: "moved", stderr: "", cwd: null, commandId: "x", startedAt: "x", finishedAt: "x", durationMs: 0, truncated: false, timedOut: false, redacted: false } };
  };
  service.recordOperatorApproval("sftp-call", "sftp-conn", "rm -rf '/tmp/foo'");
  const deleted = await sftpTool.execute({ path: "/tmp/foo", connection_id: "sftp-conn" }, { callId: "sftp-call" });
  assert.equal(deleted.blocked, undefined);
  assert.equal(deleted.path, "/tmp/foo");
  assert.ok(trashSent.prepared.includes(".dsh-trash") && trashSent.prepared.includes("'/tmp/foo'"), "approval runs the reversible trash move");
  assert.equal(trashSent.displayCommand, "rm -rf '/tmp/foo'");
  assert.equal(service.operatorApprovals.size, 0, "voucher consumed exactly once");

  // Quoting: spaces and quotes survive POSIX single-quoting end to end.
  service.recordOperatorApproval("sftp-call-2", "sftp-conn", "rm -rf '/tmp/a b'\\''c'");
  const deleted2 = await sftpTool.execute({ path: "/tmp/a b'c", connection_id: "sftp-conn" }, { callId: "sftp-call-2" });
  assert.equal(deleted2.path, "/tmp/a b'c");

  service.runPreparedExec = async () => ({
    ok: true,
    value: {
      exitCode: 2,
      stdout: "",
      stderr: "rm: permission denied",
      cwd: null,
      commandId: "x",
      startedAt: "x",
      finishedAt: "x",
      durationMs: 0,
      truncated: false,
      timedOut: false
    }
  });
  service.recordOperatorApproval("sftp-call-fail", "sftp-conn", "rm -rf '/tmp/foo'");
  await assert.rejects(
    () => sftpTool.execute({ path: "/tmp/foo", connection_id: "sftp-conn" }, { callId: "sftp-call-fail" }),
    /outcome is not successful: rm: permission denied/
 );
  delete service.runPreparedExec;
  delete service.resolveLoginShell;
}

// Mirror drift fix: raw operator input (write path) keeps the input-line mirror
// in sync, so a later agent-driven Enter is gated against the human's line.
{
  const enc = (s) => Buffer.from(s, "utf8").toString("base64");
  service.sessions = new Map([["mirror", { exited: null, stream: { write() {} }, inputLine: "", inputKnown: true, buffer: "" }]]);
  await service.write({ sessionId: "mirror", data: enc("rm -rf /tmp/z") });
  assert.equal(service.sessions.get("mirror").inputLine, "rm -rf /tmp/z");
  assert.equal(service.sessions.get("mirror").inputKnown, true);
  // Agent-driven Enter must be cleared (Ctrl-U), not submitted.
  const mirrorSession = service.sessions.get("mirror");
  const guarded = gate(mirrorSession, "\r");
  assert.equal(guarded.forwarded, "\x15");
  assert.match(guarded.blockedReason, /安全策略已阻止/);
  // Operator's own Enter (raw path) still submits and resets the mirror.
  await service.write({ sessionId: "mirror", data: enc("\r") });
  assert.equal(service.sessions.get("mirror").inputLine, "");
}

// Line-editing control keys invalidate the mirror. Sending "x", Ctrl-U, then
// "rm -rf /" used to look like the harmless line "xrm -rf /" while the shell
// executed "rm -rf /": the Enter was approved against text nobody typed.
{
  const editing = ["\x01", "\x02", "\x04", "\x05", "\x06", "\x0b", "\x0e", "\x10", "\x12", "\x14", "\x15", "\x16", "\x17", "\x19", "\x1f"];
  for (const key of editing) {
    const state = { inputLine: "kept", inputKnown: true };
    processTerminalInput(state, key, () => ({ ok: true }));
    assert.equal(state.inputKnown, false, "control " + JSON.stringify(key) + " must invalidate the mirror");
  }
  // The few controls that provably leave the line alone keep it usable.
  for (const key of ["\x00", "\x07", "\x0c", "\x11", "\x13"]) {
    const state = { inputLine: "kept", inputKnown: true };
    processTerminalInput(state, key, () => ({ ok: true }));
    assert.equal(state.inputKnown, true, "control " + JSON.stringify(key) + " preserves the line");
  }
  // End to end: the hidden line is cleared, never submitted.
  const typed = gate({ inputLine: "", inputKnown: true, buffer: "" }, "x\x15rm -rf /\r");
  assert.equal(typed.forwarded.includes("\r"), false, "the Enter never reaches the shell");
  assert.equal(typed.forwarded.endsWith("\x15"), true, "the line is cleared with Ctrl-U instead");
  assert.match(typed.blockedReason, /无法验证/);
}
// Durable SSH resources deliberately split public metadata from secret values.
function memoryTable() {
  const records = new Map();
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    async put(key, value) { records.set(key, value); },
    async delete(key) { return records.delete(key); }
  };
}

const secrets = new Map();
const profileService = Object.create(SshPanelService.prototype);
profileService.profileTable = memoryTable();
profileService.groupTable = memoryTable();
profileService.connections = new Map();
profileService.ctx = {
  credentials: {
    async describe(ref) { return { configured: secrets.has(ref), writable: true }; },
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: "file" } : undefined; },
    async unset(ref) { secrets.delete(ref); }
  }
};
const newGroup = await profileService.groupSave({ name: "生产环境" });
assert.equal(newGroup.ok, true);
const savedProfile = await profileService.profileSave({
  name: "web-01", host: "192.0.2.10", port: 22, username: "root", authKind: "key", groupId: newGroup.value.group.groupId
});
assert.equal(savedProfile.ok, true);
assert.match(savedProfile.value.credentialRefs.privateKey, /^DSH_SSH_PANEL_[A-F0-9]+_PRIVATE_KEY$/);
secrets.set(savedProfile.value.credentialRefs.privateKey, "PRIVATE KEY MUST NOT LEAK");
const listedProfiles = await profileService.profileList();
assert.equal(listedProfiles.ok, true);
assert.equal(listedProfiles.value.profiles[0].credentialConfigured, true);
assert.equal("credentialRefs" in listedProfiles.value.profiles[0], false);
assert.equal(JSON.stringify(listedProfiles.value), JSON.stringify(listedProfiles.value).replace("PRIVATE KEY MUST NOT LEAK", ""));
const deletedGroup = await profileService.groupDelete({ groupId: newGroup.value.group.groupId });
assert.deepEqual(deletedGroup.value, { deleted: true, movedProfiles: 1 });
const ungroupedProfiles = await profileService.profileList();
assert.equal(ungroupedProfiles.value.profiles[0].groupId, null);
const deletedProfile = await profileService.profileDelete({ profileId: savedProfile.value.profile.profileId });
assert.equal(deletedProfile.value.deleted, true);
assert.equal(secrets.size, 0);

console.log(`safety policy: ${safeCommands.length + deleteLookalikeCommands.length + expansionArgumentCommands.length} safe and ${blockedCommands.length + deleteEvasionCommands.length + unresolvedProgramCommands.length} blocked cases passed`);
