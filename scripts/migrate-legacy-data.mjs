#!/usr/bin/env node
/**
 * One-time migration for the 0.8.0 rename: copies DSH data written under the
 * old plugin name onto the names this version reads.
 *
 *   node scripts/migrate-from-harbor.mjs             # apply
 *   node scripts/migrate-from-harbor.mjs --dry-run   # report only
 *
 * What it moves:
 *   ~/.dsh/storages/<old>_*.json    -> ~/.dsh/storages/ssh_panel_*.json
 *   ~/.dsh/.credentials.yaml        DSH_HARBOR_* -> DSH_SSH_PANEL_*
 *   ~/.dsh/<old>-logs/              -> ~/.dsh/ssh-panel-logs/
 *   ~/.dsh/<old>-transfer-journal.json
 *
 * The originals are kept so the migration can be run again or undone.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OLD = "harbor";
const NEW = "ssh_panel";
const OLD_KEY = "DSH_HARBOR_";
const NEW_KEY = "DSH_SSH_PANEL_";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const homeIndex = argv.indexOf("--home");
const dshHome = homeIndex === -1 ? join(homedir(), ".dsh") : argv[homeIndex + 1];

if (!existsSync(dshHome)) {
  console.error(`DSH home not found: ${dshHome}`);
  process.exit(1);
}

const report = [];
const note = (message) => report.push(message);

// 1. Storage domains: the file name and unit.name both carry the domain name.
const storagesDir = join(dshHome, "storages");
if (existsSync(storagesDir)) {
  for (const entry of readdirSync(storagesDir)) {
    const match = new RegExp(`^${OLD}_(.+)\\.json$`).exec(entry);
    if (!match) continue;
    const targetName = `${NEW}_${match[1]}.json`;
    const source = join(storagesDir, entry);
    const target = join(storagesDir, targetName);
    if (existsSync(target)) {
      note(`skip storage ${entry}: ${targetName} already exists`);
      continue;
    }
    const document = JSON.parse(readFileSync(source, "utf8"));
    const renamed = `${NEW}_${match[1]}`;
    if (document?.unit && typeof document.unit === "object") document.unit.name = renamed;
    note(`storage ${entry} -> ${targetName}`);
    if (!dryRun) {
      writeFileSync(target, JSON.stringify(document, null, 2), { mode: 0o600 });
    }
  }
}

// 2. Credentials: key names are the only place the prefix appears.
const credentials = join(dshHome, ".credentials.yaml");
if (existsSync(credentials)) {
  const before = readFileSync(credentials, "utf8");
  const pattern = new RegExp(`^(\\s+)${OLD_KEY}`, "gm");
  const after = before.replace(pattern, `$1${NEW_KEY}`);
  if (after === before) {
    note("credentials: no keys to rename");
  } else {
    const count = before.match(pattern)?.length ?? 0;
    note(`credentials: ${count} key(s) -> ${NEW_KEY}`);
    if (!dryRun) {
      const backup = `${credentials}.bak-${Date.now()}`;
      copyFileSync(credentials, backup);
      writeFileSync(credentials, after, { mode: statSync(credentials).mode });
      note(`credentials backup: ${backup}`);
    }
  }
}

// 3. Host-side files.
const moves = [[join(dshHome, `${OLD}-logs`), join(dshHome, `${NEW.replace("_", "-")}-logs`)],
  [join(dshHome, `${OLD}-transfer-journal.json`), join(dshHome, `${NEW.replace("_", "-")}-transfer-journal.json`)]];
for (const [source, target] of moves) {
  if (!existsSync(source)) continue;
  if (existsSync(target)) {
    note(`skip ${source}: ${target} already exists`);
    continue;
  }
  note(`${source} -> ${target}`);
  if (!dryRun) {
    if (source.endsWith(".json")) {
      copyFileSync(source, target);
      chmodSync(target, 0o600);
    } else {
      renameSync(source, target);
    }
  }
}

console.log(`${dryRun ? "[dry run] " : ""}DSH home: ${dshHome}`);
if (report.length === 0) console.log("nothing to migrate");
for (const line of report) console.log(`  ${line}`);
if (!dryRun && report.some((line) => !line.startsWith("skip"))) {
  console.log("done. restart DSH, then check Settings -> SSH panel.");
}