import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseSourceFiles } from "../../scripts/package-release.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sources = releaseSourceFiles(root);
for (const required of ["src/index.js", "test/support/test-sshd.mjs", "scripts/run-tests.mjs", "docs/product-guide.md",
  "README.en.md", "INSTALL.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES.md", "eslint.config.js", ".editorconfig",
  "preview/theme-fallback.css", "package-lock.json"]) {
  assert.ok(sources.includes(required), `the source ZIP must include ${required}`);
}

// This gate uses the release toolchain (Git, npm, zip, unzip and tar). CI runs
// it explicitly after building. Its files and npm cache all live outside the checkout.
if (process.argv.includes("--archives")) {
  const temp = mkdtempSync(join(tmpdir(), "dsh-release-packaging-"));
  try {
    const checkout = join(temp, "checkout");
    const run = (cwd, command, args) => execFileSync(command, args, {
      cwd, encoding: "utf8", env: { ...process.env, npm_config_cache: join(temp, "npm-cache") },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const hostOutputs = "lib/.host-outputs.json";
    const built = [...JSON.parse(readFileSync(join(root, hostOutputs), "utf8")), "lib/client.js"];
    for (const file of [...sources, ...built, hostOutputs]) {
      const dest = join(checkout, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, file), dest);
    }
    const trackedFixture = "test/fixtures/tracked release fixture.txt";
    writeFileSync(join(checkout, trackedFixture), "tracked\n");
    run(checkout, "git", ["init", "-q"]);
    run(checkout, "git", ["add", "--", ...sources, trackedFixture]);

    // Compare the dirty release to npm's file list for the clean package. The
    // manifest test audits that list, including the required runtime entries.
    const cleanPack = JSON.parse(run(checkout, "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"]))[0];
    const runtime = cleanPack.files.map(({ path }) => path).sort();
    const zipFiles = [...sources, trackedFixture, ...built, hostOutputs, ".release-sources.json"].sort();
    const archiveName = `${cleanPack.name}-${cleanPack.version}`;

    function verifyRelease(dir) {
      const extras = ["test/support/test-sshd-hostkey.pem", "test/manual/private.mjs", "test/fixtures/later.txt",
        "src/local.js", "scripts/local.mjs", "preview/out/capture.png", "docs/assets/local.png", "locale/local.json",
        "lib/local.js", "lib/chunks/chunk-AAAAAAAA.js", "docs/.DS_Store"];
      for (const file of extras) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), "local fixture\n");
      }
      if (dir === checkout) {
        // A forced index addition must still respect the project ignore rule.
        run(dir, "git", ["add", "--force", "--", "test/support/test-sshd-hostkey.pem"]);
      }
      run(dir, process.execPath, ["scripts/package-release.mjs"]);
      const zip = join(dir, "release", `${archiveName}.zip`);
      const tgz = join(dir, "release", cleanPack.filename);
      const members = (output, prefix) => output.trimEnd().split("\n").filter((file) => !file.endsWith("/")).map((file) => {
        assert.ok(file.startsWith(prefix), `unexpected archive entry ${file}`);
        return file.slice(prefix.length);
      }).sort();
      assert.deepEqual(members(run(dir, "unzip", ["-Z1", zip]), `${archiveName}/`), zipFiles);
      assert.deepEqual(members(run(dir, "tar", ["-tzf", tgz]), "package/"), runtime);
      return zip;
    }

    const zip = verifyRelease(checkout);
    const extracted = join(temp, "extracted");
    run(temp, "unzip", ["-q", zip, "-d", extracted]);
    verifyRelease(join(extracted, archiveName));
    console.log(`release packaging: verified ${zipFiles.length} ZIP files and ${runtime.length} tgz files from Git and the extracted source ZIP`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
