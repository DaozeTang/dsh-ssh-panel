/** Boot a ready loopback SSH server for the offline integration tests. */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @param {string[]} [args] - extra server arguments, e.g. ["--sftp-root", root].
 * @param {{timeoutMs?: number, hostKey?: string}} [options] - startup budget and optional reusable PEM.
 * @returns {Promise<{port: number, child: import("node:child_process").ChildProcess, ready: Promise<void>}>}
 *   The caller must kill `child` in its own cleanup.
 */
export async function startTestSshd(args = [], { timeoutMs = 10000, hostKey } = {}) {
  const root = args.includes("--sftp-root") ? null : mkdtempSync(join(tmpdir(), "dsh-sshd-sandbox-"));
  // Port zero lets the child keep the socket that obtained the port, even
  // when several test files start servers at the same time.
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("./test-sshd.mjs", import.meta.url)), "0", ...args,
    ...(root ? ["--sftp-root", root] : []),
    ...(hostKey ? ["--host-key", "-"] : [])
  ], { stdio: [hostKey ? "pipe" : "ignore", "pipe", "pipe", "ipc"] });
  if (hostKey) child.stdin.end(hostKey);
  if (root) child.once("close", () => rmSync(root, { recursive: true, force: true }));

  let timer;
  try {
    const port = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("test-sshd did not start in time")), timeoutMs);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`test-sshd exited early (${code})`)));
      child.once("message", (message) => resolve(message.port));
    });
    return { port, child, ready: Promise.resolve() };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
