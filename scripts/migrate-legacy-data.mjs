#!/usr/bin/env node
/** Copy the 0.7 Harbor data into the 0.8 SSH panel layout while DSH is stopped. */
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { isMap, parseDocument } from "yaml";

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function json(bytes, path) {
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error(`Invalid JSON in ${path}`); }
}

// Stage beside the target, on its filesystem. A hard link publishes a complete
// new file exclusively. Only the credentials document replaces an existing file.
function publish(target, stage, { rename = false } = {}) {
  const dir = mkdtempSync(join(dirname(target), ".ssh-panel-migrate-"));
  try {
    const staged = join(dir, "data");
    stage(staged);
    if (rename) renameSync(staged, target);
    else linkSync(staged, target);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writePrivate(path, bytes) {
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx", flush: true });
}

// Session recordings can be much larger than storage and credential documents.
function digest(path) {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256"), block = Buffer.allocUnsafe(64 * 1024);
    let bytes;
    while ((bytes = readSync(fd, block)) > 0) hash.update(block.subarray(0, bytes));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

function planJsonCopy(source, target, document, bytes, steps, conflicts) {
  const existing = stat(target);
  if (existing) {
    if (!existing.isFile() || !isDeepStrictEqual(document, json(readFileSync(target), target))) conflicts.push(target);
    return;
  }
  steps.push({
    name: `${basename(source)} -> ${basename(target)}`,
    apply: () => publish(target, path => writePrivate(path, bytes))
  });
}

function planStorage(home, steps, conflicts) {
  const dir = join(home, "storages"), info = stat(dir);
  if (!info) return;
  if (!info.isDirectory()) throw new Error(`Expected directory at ${dir}`);
  for (const name of readdirSync(dir)) {
    const match = /^harbor_(.+)[.]json$/.exec(name);
    if (!match) continue;
    const domain = `ssh_panel_${match[1]}`;
    const source = join(dir, name), target = join(dir, `${domain}.json`);
    if (!stat(source)?.isFile()) throw new Error(`Expected regular file at ${source}`);
    const document = json(readFileSync(source), source);
    if (document?.unit && typeof document.unit === "object") document.unit.name = domain;
    planJsonCopy(source, target, document, JSON.stringify(document, null, 2), steps, conflicts);
  }
}

function credentialChanges(before) {
  // YAML errors can quote the offending secret, as can serialization errors.
  // Only validated reference names leave this function in diagnostics.
  try {
    const options = { prettyErrors: false, intAsBigInt: true };
    const document = parseDocument(before.toString("utf8"), options);
    if (document.errors.length || document.warnings.length) throw new Error();
    const root = document.contents;
    if (root === null) return;
    if (!isMap(root)) throw new Error();
    const contents = document.toJS({ mapAsMap: true });
    if (contents.has("version") && contents.get("version") !== 1n) throw new Error();
    const sectioned = contents.has("version") || contents.get("refs") instanceof Map || contents.get("records") instanceof Map;
    const entries = sectioned ? contents.get("refs") : contents;
    if (entries == null) return;
    const refs = sectioned ? root.get("refs", true) : root;
    if (!(entries instanceof Map) || !isMap(refs)) throw new Error();
    const expected = new Map(entries), conflicts = [];
    for (const [key, value] of entries) {
      if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || !value.length) throw new Error();
      if (!key.startsWith("DSH_HARBOR_")) continue;
      const target = key.replace(/^DSH_HARBOR_/, "DSH_SSH_PANEL_");
      if (entries.has(target)) {
        if (entries.get(target) !== value) conflicts.push(`credential ${key} -> ${target}`);
      } else {
        refs.set(target, value);
        expected.set(target, value);
      }
    }
    if (conflicts.length) return { conflicts };
    const added = expected.size - entries.size;
    if (!added) return;
    const after = document.toString({ lineWidth: 0 });
    const roundTrip = parseDocument(after, options);
    if (sectioned) contents.set("refs", expected);
    if (roundTrip.errors.length || !isDeepStrictEqual(roundTrip.toJS({ mapAsMap: true }), sectioned ? contents : expected)) throw new Error();
    return { after, added };
  } catch { throw new Error("Invalid or unsupported .credentials.yaml document (values omitted)"); }
}

function planCredentials(home, steps, conflicts) {
  const path = join(home, ".credentials.yaml"), info = stat(path);
  if (!info) return;
  if (!info.isFile()) throw new Error(`Expected regular file at ${path}`);
  const before = readFileSync(path), changes = credentialChanges(before);
  if (!changes) return;
  if (changes.conflicts) { conflicts.push(...changes.conflicts); return; }

  // Reuse the byte-for-byte backup left by an interruption before replacement.
  // Keep any different prior backup, including one from an older migration.
  let backup = `${path}.bak-harbor`, index = 1;
  let previous;
  while ((previous = stat(backup))) {
    if (previous.isFile() && readFileSync(backup).equals(before)) break;
    backup = `${path}.bak-harbor-${++index}`;
  }
  if (!previous) steps.push({
    name: `back up credentials to ${basename(backup)}`,
    apply: () => publish(backup, staged => writePrivate(staged, before))
  });
  steps.push({
    name: `copy ${changes.added} credential reference(s) in .credentials.yaml`,
    apply: () => publish(path, staged => {
      writePrivate(staged, changes.after);
      if (!readFileSync(path).equals(before)) throw new Error("Credentials changed since preflight. Run migration again.");
    }, { rename: true })
  });
}

function planLogs(home, steps, conflicts) {
  const source = join(home, "harbor-logs"), target = join(home, "ssh-panel-logs");
  const old = stat(source), existing = stat(target);
  if (!old) return;
  if (!old.isDirectory()) throw new Error(`Expected directory at ${source}`);
  if (existing && !existing.isDirectory()) { conflicts.push(target); return; }
  const directories = [], files = [];
  function walk(relative) {
    for (const entry of readdirSync(join(source, relative), { withFileTypes: true })) {
      const name = join(relative, entry.name), dest = join(target, name);
      const destStat = existing && stat(dest);
      if (entry.isDirectory()) {
        directories.push(name);
        if (existing && !destStat?.isDirectory()) conflicts.push(dest);
        else walk(name);
      } else if (entry.isFile()) {
        files.push(name);
        if (existing && (!destStat?.isFile() || digest(join(source, name)) !== digest(dest))) conflicts.push(dest);
      } else {
        throw new Error(`Expected regular log file or directory at ${join(source, name)}`);
      }
    }
  }
  walk("");
  if (!existing) steps.push({
    name: "harbor-logs -> ssh-panel-logs",
    apply: () => publish(target, staged => {
      mkdirSync(staged, { mode: 0o700 });
      for (const name of directories) mkdirSync(join(staged, name), { mode: 0o700 });
      for (const name of files) {
        const dest = join(staged, name);
        copyFileSync(join(source, name), dest);
        chmodSync(dest, 0o600);
      }
      if (stat(target)) throw new Error(`Destination appeared since preflight: ${target}`);
    }, { rename: true })
  });
}

function planJournal(home, steps, conflicts) {
  const source = join(home, "harbor-transfer-journal.json"), target = join(home, "ssh-panel-transfer-journal.json");
  const info = stat(source);
  if (!info) return;
  if (!info.isFile()) throw new Error(`Expected regular file at ${source}`);
  const bytes = readFileSync(source);
  planJsonCopy(source, target, json(bytes, source), bytes, steps, conflicts);
}

function main() {
  const { values } = parseArgs({ options: { home: { type: "string" }, "dry-run": { type: "boolean" } } });
  const home = values.home ?? join(homedir(), ".dsh");
  if (!statSync(home, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`DSH home not found: ${home}`);
  const steps = [], conflicts = [];
  planStorage(home, steps, conflicts);
  planCredentials(home, steps, conflicts);
  planLogs(home, steps, conflicts);
  planJournal(home, steps, conflicts);
  if (conflicts.length) throw new Error(`Migration conflict. No changes made. Resolve these destinations and retry:\n${conflicts.join("\n")}`);
  console.log(`${values["dry-run"] ? "[dry run] " : ""}DSH home: ${home}`);
  if (!steps.length) console.log("nothing to migrate");
  for (const step of steps) {
    console.log(`  ${step.name}`);
    if (!values["dry-run"]) step.apply();
  }
  if (!values["dry-run"] && steps.length) console.log("done. restart DSH, then check Settings -> SSH panel.");
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
