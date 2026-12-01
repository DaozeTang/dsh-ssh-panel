import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const cli = fileURLToPath(new URL("../../scripts/migrate-legacy-data.mjs", import.meta.url));
const creds = ".credentials.yaml", backup = `${creds}.bak-harbor`;
const legacy = [
  "# Global note",
  "version: 1",
  "refs:",
  "  # Password note",
  "  'DSH_HARBOR_PASSWORD': &password 'p@ss: #demo' # Inline note",
  "  UNRELATED: *password",
  "  DSH_HARBOR_PRIVATE_KEY: |",
  "    test private key",
  "    DSH_HARBOR_LINE: this is literal text",
  "records:",
  "  example/record:",
  "    kind: grant",
  "    payload: { DSH_HARBOR_PAYLOAD: 9007199254740999 } # Record note",
  "DSH_HARBOR_FOREIGN: ignored",
  ""
].join("\n");

function fixture(t, credentials = legacy) {
  const home = mkdtempSync(join(tmpdir(), "ssh-panel-legacy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "storages"));
  writeFileSync(join(home, "storages/harbor_profiles.json"), JSON.stringify({ unit: { name: "harbor_profiles" }, profiles: [{ id: "old" }] }));
  writeFileSync(join(home, "storages/harbor_profilesXjson"), "unrelated");
  writeFileSync(join(home, creds), credentials, { mode: 0o600 });
  mkdirSync(join(home, "harbor-logs/nested/empty"), { recursive: true });
  writeFileSync(join(home, "harbor-logs/nested/recording"), Buffer.from([0, 255, 13, 10]));
  writeFileSync(join(home, "harbor-transfer-journal.json"), '{ "tasks": [] }\n');
  return home;
}

function snapshot(dir) {
  return readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = join(dir, entry.name), { mode, mtimeMs } = statSync(path);
    return [entry.name, mode, mtimeMs, entry.isDirectory() ? snapshot(path) : readFileSync(path)];
  });
}

function run(home, { dryRun = false, before = "" } = {}) {
  const preload = before ? ["--import", `data:text/javascript,${encodeURIComponent(before)}`] : [];
  const result = spawnSync(process.execPath, [...preload, cli, "--home", home, ...(dryRun ? ["--dry-run"] : [])], { encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, output: result.stdout + result.stderr };
}

function succeeds(result) { assert.equal(result.code, 0, result.output); }

test("preflight is read-only, then migration retains all originals and skips completed work", t => {
  const home = fixture(t), initial = snapshot(home);
  const dryRun = run(home, { dryRun: true });
  succeeds(dryRun);
  assert.match(dryRun.output, /copy 2 credential reference/);
  assert.deepEqual(snapshot(home), initial);
  succeeds(run(home));
  const storage = JSON.parse(readFileSync(join(home, "storages/ssh_panel_profiles.json")));
  assert.deepEqual(storage, { unit: { name: "ssh_panel_profiles" }, profiles: [{ id: "old" }] });
  assert.equal(JSON.parse(readFileSync(join(home, "storages/harbor_profiles.json"))).unit.name, "harbor_profiles");
  assert.deepEqual(readdirSync(join(home, "storages")).sort(), ["harbor_profiles.json", "harbor_profilesXjson", "ssh_panel_profiles.json"]);
  for (const name of ["harbor", "ssh-panel"]) {
    assert.deepEqual(readFileSync(join(home, `${name}-logs/nested/recording`)), Buffer.from([0, 255, 13, 10]));
    assert.ok(statSync(join(home, `${name}-logs/nested/empty`)).isDirectory());
    assert.equal(readFileSync(join(home, `${name}-transfer-journal.json`), "utf8"), '{ "tasks": [] }\n');
  }
  assert.equal(readFileSync(join(home, backup), "utf8"), legacy);
  if (process.platform !== "win32") {
    for (const path of [creds, backup, "ssh-panel-logs/nested/recording", "ssh-panel-transfer-journal.json", "storages/ssh_panel_profiles.json"]) {
      assert.equal(statSync(join(home, path)).mode & 0o777, 0o600);
    }
  }
  const migrated = readFileSync(join(home, creds), "utf8");
  for (const note of ["# Global note", "# Password note", "# Inline note", "# Record note"]) assert.ok(migrated.includes(note));
  const expected = parse(legacy, { intAsBigInt: true });
  expected.refs.DSH_SSH_PANEL_PASSWORD = expected.refs.DSH_HARBOR_PASSWORD;
  expected.refs.DSH_SSH_PANEL_PRIVATE_KEY = expected.refs.DSH_HARBOR_PRIVATE_KEY;
  assert.deepEqual(parse(migrated, { intAsBigInt: true }), expected);
  const complete = snapshot(home), repeated = run(home);
  succeeds(repeated);
  assert.match(repeated.output, /nothing to migrate/);
  assert.deepEqual(snapshot(home), complete);
});

test("flat legacy keys and equal old/new pairs keep the original values", t => {
  const home = fixture(t, "{DSH_HARBOR_ONE: same, DSH_SSH_PANEL_ONE: same, DSH_HARBOR_TWO: more}\n");
  succeeds(run(home));
  assert.deepEqual(parse(readFileSync(join(home, creds), "utf8")), {
    DSH_HARBOR_ONE: "same", DSH_SSH_PANEL_ONE: "same", DSH_HARBOR_TWO: "more", DSH_SSH_PANEL_TWO: "more"
  });
  const after = snapshot(home);
  succeeds(run(home));
  assert.deepEqual(snapshot(home), after);
});

test("preserves earlier backups and unrelated private staging directories", t => {
  const home = fixture(t);
  writeFileSync(join(home, backup), "previous backup");
  mkdirSync(join(home, ".ssh-panel-migrate-other"));
  writeFileSync(join(home, ".ssh-panel-migrate-other/data"), "belongs to another process");
  succeeds(run(home));
  assert.equal(readFileSync(join(home, backup), "utf8"), "previous backup");
  assert.equal(readFileSync(join(home, `${backup}-2`), "utf8"), legacy);
  assert.equal(readFileSync(join(home, ".ssh-panel-migrate-other/data"), "utf8"), "belongs to another process");
});

for (const [label, credentials, diagnostic] of [
  ["different flow refs", "version: 1\nrefs: {DSH_HARBOR_X: privateOld, DSH_SSH_PANEL_X: privateNew}\n", /conflict.*[\s\S]*DSH_HARBOR_X -> DSH_SSH_PANEL_X/i],
  ["duplicate YAML keys", "refs:\n  DSH_HARBOR_X: privateOld\n  DSH_HARBOR_X: privateNew\n", /invalid/i],
  ["malformed YAML", "refs: [privateOld: {privateNew\n", /invalid/i]
]) {
  test(`preflight rejects ${label} in both modes before the first write, with redacted diagnostics`, t => {
    const home = fixture(t, credentials), initial = snapshot(home);
    for (const dryRun of [true, false]) {
      const result = run(home, { dryRun });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, diagnostic);
      assert.doesNotMatch(result.output, /privateOld|privateNew/);
      assert.deepEqual(snapshot(home), initial);
    }
  });
}

test("existing destinations with different data are reported together before writes", t => {
  const home = fixture(t);
  writeFileSync(join(home, "storages/ssh_panel_profiles.json"), "{}");
  mkdirSync(join(home, "ssh-panel-logs/nested"), { recursive: true });
  writeFileSync(join(home, "ssh-panel-logs/nested/recording"), "existing");
  writeFileSync(join(home, "ssh-panel-transfer-journal.json"), "{}");
  const initial = snapshot(home);
  for (const dryRun of [true, false]) {
    const result = run(home, { dryRun });
    assert.equal(result.code, 1);
    for (const name of ["ssh_panel_profiles.json", "recording", "ssh-panel-transfer-journal.json"]) assert.ok(result.output.includes(name));
    assert.deepEqual(snapshot(home), initial);
  }
});

// Interrupt the actual CLI at a filesystem boundary without a test mode in the
// shipped script. A hard exit also skips finally blocks, leaving private staging.
for (const boundary of ["storage publication", "credential replacement", "log copy", "journal publication"]) {
  test(`rerun recovers after interruption during ${boundary}`, t => {
    const home = fixture(t);
    const targets = {
      "storage publication": ["linkSync", "ssh_panel_profiles.json"],
      "credential replacement": ["renameSync", creds],
      "log copy": ["copyFileSync", "recording"],
      "journal publication": ["linkSync", "ssh-panel-transfer-journal.json"]
    };
    const [method, name] = targets[boundary];
    const hook = [
      'import fs from "node:fs";',
      'import { basename } from "node:path";',
      'import { syncBuiltinESMExports } from "node:module";',
      `const original = fs.${method};`,
      `fs.${method} = function(source, target, ...args) {`,
      `  if (basename(target) === ${JSON.stringify(name)}) {`,
      '    if (basename(target) === "recording") fs.writeFileSync(target, "partial log copy");',
      "    process.exit(73);",
      "  }",
      "  return original(source, target, ...args);",
      "};",
      "syncBuiltinESMExports();"
    ].join("\n");
    assert.equal(run(home, { before: hook }).code, 73);
    if (boundary === "storage publication") assert.equal(existsSync(join(home, "storages/ssh_panel_profiles.json")), false);
    if (boundary === "credential replacement") {
      assert.equal(readFileSync(join(home, creds), "utf8"), legacy);
      assert.equal(readFileSync(join(home, backup), "utf8"), legacy);
    }
    if (boundary === "log copy") assert.equal(existsSync(join(home, "ssh-panel-logs")), false);
    assert.equal(existsSync(join(home, "ssh-panel-transfer-journal.json")), false);
    succeeds(run(home));
    assert.equal(parse(readFileSync(join(home, creds), "utf8")).refs.DSH_SSH_PANEL_PASSWORD, "p@ss: #demo");
    assert.deepEqual(readdirSync(home).filter(name => name.startsWith(backup)), [backup]);
    assert.deepEqual(readFileSync(join(home, "ssh-panel-logs/nested/recording")), Buffer.from([0, 255, 13, 10]));
    assert.equal(readFileSync(join(home, "ssh-panel-transfer-journal.json"), "utf8"), '{ "tasks": [] }\n');
  });
}
