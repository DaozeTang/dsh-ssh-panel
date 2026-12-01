/** Bounded whole-file reads and optimistic saves for the remote text editor. */
import { once } from "node:events";
import { MAX_EDITABLE_BYTES } from "../../shared/editor-limit.js";
import { writeRemoteFileAtomic } from "./sftp-write.js";

// REALPATH and streams are read-only. A timed-out read may still get a late
// SFTP reply, including the CLOSE acknowledgement to a destroyed stream.
async function withReadDeadline(operation, { signal, timeoutMs = 30000 }) {
  let timer, onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Editor read cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    timer = setTimeout(() => reject(new Error(`Remote read did not finish within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function readEditorFile(sftp, path, options = {}) {
  options.signal?.throwIfAborted();
  // ssh2 treats end as inclusive. The extra byte distinguishes exact-limit
  // files from oversized ones and bounds the remote transfer itself.
  const stream = sftp.createReadStream(path, { end: MAX_EDITABLE_BYTES });
  const chunks = [];
  let size = 0;
  const read = async () => {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_EDITABLE_BYTES) throw new Error("Remote file exceeds the editor size limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  };
  try {
    return await withReadDeadline(read(), options);
  } finally {
    stream.destroy();
    chunks.length = 0;
  }
}

// Different connections, accounts and hostnames can reach the same directory.
// Serialize just the final check and rename by canonical path within this
// plugin host. Equal paths on independent servers wait briefly, then each
// checks its own bytes. Case folding also covers case-insensitive exports.
const activeCommits = new Map();

async function reserveCommit(target, { signal, timeoutMs = 30000 }) {
  const key = target.normalize("NFC").toLowerCase();
  if (activeCommits.has(key)) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const waitSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    while (activeCommits.has(key)) await once(activeCommits.get(key), "release", { signal: waitSignal });
  }
  const turn = new EventTarget();
  activeCommits.set(key, turn);
  return () => {
    activeCommits.delete(key);
    turn.dispatchEvent(new Event("release"));
  };
}

function editorConflict(message) {
  return Object.assign(new Error(message), { code: "editor-save-conflict" });
}

/** Stage complete replacement bytes, then compare again immediately before rename. */
export async function saveEditorFile(sftp, path, expected, replacement, options = {}) {
  if (expected.length > MAX_EDITABLE_BYTES || replacement.length > MAX_EDITABLE_BYTES) throw new Error("File exceeds the editor size limit");
  const current = await readEditorFile(sftp, path, options);
  if (!current.equals(expected)) throw editorConflict("Remote file changed since it was opened; reload before saving");

  let release;
  try {
    await writeRemoteFileAtomic(sftp, path, replacement, {
      ...options,
      beforeCommit: async (target) => {
        const canonical = await withReadDeadline(new Promise((resolve, reject) => {
          sftp.realpath(target, (error, result) => error ? reject(error) : resolve(result));
        }), options);
        if (typeof canonical !== "string" || !canonical) throw new Error(`Cannot resolve remote file: ${target}`);
        release = await reserveCommit(canonical, options);
        const latest = await readEditorFile(sftp, target, options);
        if (!latest.equals(expected)) throw editorConflict("Remote file changed during save; reload before saving");
      }
    });
    return { bytes: replacement.length };
  } finally {
    release?.();
  }
}
