import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_LIST = ".release-sources.json";
const HOST_OUTPUTS = "lib/.host-outputs.json";

// The ZIP contains the source tree for building and testing the plugin. CI and
// repository administration files stay in Git. The tgz uses package.json files.
const SOURCE_ENTRIES = [
  "src", "scripts", "test", "locale", "docs", "preview", "package.json", "package-lock.json",
  "eslint.config.js", ".editorconfig", ".gitignore", "cordis.patch.yml", "icon.svg", "README.md",
  "README.en.md", "INSTALL.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md"
];

export function releaseSourceFiles(root) {
  let files;
  if (!existsSync(join(root, ".git")) && existsSync(join(root, SOURCE_LIST))) {
    // A source ZIP has no Git index. Reuse the list shipped in it so files
    // created after extraction stay local even when they are under src/ or test/.
    files = JSON.parse(readFileSync(join(root, SOURCE_LIST), "utf8"));
  } else {
    const list = (...flags) => execFileSync("git", ["ls-files", "-z", "--cached", ...flags, "--", ...SOURCE_ENTRIES],
      { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    const ignored = new Set(list("--ignored", "--exclude-per-directory=.gitignore"));
    files = list().filter((file) => !ignored.has(file));
  }
  for (const file of files) {
    if (file.includes("\\") || file.split("/").some((part) => !part || part === "." || part === "..") ||
        !SOURCE_ENTRIES.includes(file.split("/")[0])) {
      throw new Error(`invalid release source path: ${file}`);
    }
  }
  for (const entry of SOURCE_ENTRIES) {
    if (!files.some((file) => file === entry || file.startsWith(`${entry}/`))) {
      throw new Error(`missing release source: ${entry}`);
    }
  }
  return files.sort();
}

function builtFiles(root) {
  const outputs = JSON.parse(readFileSync(join(root, HOST_OUTPUTS), "utf8"));
  const entries = ["lib/index.js", "lib/remote.js", "lib/typert.js", "lib/terminal-backend.js"];
  for (const entry of entries) {
    if (!outputs.includes(entry)) throw new Error(`missing host build output: ${entry}`);
  }
  for (const file of outputs) {
    if (!entries.includes(file) && !/^lib\/chunks\/[\w-]+\.js$/.test(file)) throw new Error(`invalid host build output: ${file}`);
  }
  return [...outputs, "lib/client.js", HOST_OUTPUTS];
}

function packageRelease(root = DEFAULT_ROOT) {
  root = realpathSync(root);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const sources = releaseSourceFiles(root);
  const files = [...sources, ...builtFiles(root)];
  const release = join(root, "release");
  const archiveRoot = `${pkg.name}-${pkg.version}`;
  const stage = join(release, archiveRoot);

  rmSync(release, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    for (const file of files) {
      const source = join(root, file);
      if (realpathSync(source) !== source || !statSync(source).isFile()) throw new Error(`expected a regular release file: ${file}`);
      const dest = join(stage, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
    }
    writeFileSync(join(stage, SOURCE_LIST), JSON.stringify(sources, null, 2) + "\n");

    // npm evaluates its files globs only against the staged files. prepare
    // would rebuild the exact bundles that the release is intended to carry.
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", release], { cwd: stage, stdio: "inherit" });
    execFileSync("zip", ["-q", "-r", "-X", join(release, `${archiveRoot}.zip`), archiveRoot], { cwd: release, stdio: "inherit" });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`release assets created in ${release}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  packageRelease();
}
