/**
 * SFTP/SCP file operations and single-file transfer primitives.
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { joinRemotePath, splitRemotePath } from "../files/sftp-dir.js";
import { scpCommand, scpDownload, scpUpload } from "../files/scp.js";
import { readEditorFile, saveEditorFile } from "../files/sftp-editor-save.js";
import { writeRemoteFileAtomic } from "../files/sftp-write.js";
import { fail } from "../../rpc/envelope.js";
import { t } from "../../i18n/core.js";
import { MAX_FILE_READ_BYTES, MAX_COMMAND_OUTPUT_BYTES } from "./constants.js";
import { decodeBase64Bytes, tailCapped } from "./text.js";

/**
 * Release one SCP channel. `end()` sends EOF so the remote `scp -t` exits;
 * `close()` is the fallback for a channel that already errored out. Both are
 * best-effort — a dead transport must not turn cleanup into a thrown error.
 */
function closeScpChannel(stream) {
  if (stream === undefined || stream === null) return;
  try {
    if (stream.destroyed === true) return;
    if (typeof stream.end === "function") stream.end();
    else if (typeof stream.close === "function") stream.close();
  } catch {}
}

/** Keep the remote status and distinguish a refused mutation from a missing reply. */
function deleteError(path, operation, error) {
  const status = Number.isInteger(error.code) ? error.code : undefined;
  const label = status === undefined ? operation : `${operation}, SFTP ${status}`;
  let summary;
  if (operation === "LSTAT") {
    summary = t("读取文件属性失败，尚未发送删除请求");
  } else if (status === undefined || status === 6 || status === 7) {
    // ssh2 returns a plain Error if the channel closes with requests in flight.
    // SFTP 6 and 7 mean no connection and connection lost, respectively.
    summary = t("无法确认删除结果，请先刷新目录再重试");
  } else {
    summary = operation === "RMDIR" ? t("删除目录失败") : t("删除文件或符号链接失败");
  }
  const permissionHint = status === 3 && operation !== "LSTAT"
    ? ` ${t("请检查父目录的写入、执行权限及 ACL。")}` : "";
  return fail("sftp-delete-failed", `${summary} [${label}] ${path}: ${error.message}${permissionHint}`);
}

/** Only explicit server replies are authoritative; never infer from messages. */
function sftpListError(path, error) {
  const code = error?.code === 2 ? "sftp-list-not-found"
    : error?.code === 3 ? "sftp-list-permission-denied" : "sftp-list-failed";
  return fail(code, `${path}: ${error?.message ?? String(error)}`);
}

export const withFiles = (Base) => class extends Base {
  // ── SFTP (file management) ─────────────────────────────────────────────────

  /**
   * Lazily open (or reuse) the sftp subsystem of a connection.
   *
   * Single flight: the panel lists a directory while an upload starts, two
   * panes poll, a batch fans out — every caller used to see `sftp === null` and
   * open its OWN subsystem channel, and only the last one landed in
   * `connection.sftp`. The others stayed open with no owner and no way to close
   * them, eating into sshd's MaxSessions until the next transport loss. Whoever
   * arrives first opens the channel; everybody else shares it and its failure.
   */
  async requireSftp(connection) {
    if (connection.sftp != null && !connection.dead && !connection.closing) {
      return { ok: true, sftp: connection.sftp };
    }
    const pending = connection.sftpPending;
    if (pending != null) return pending;
    const opening = Promise.resolve().then(() => this.openSftp(connection, opening));
    connection.sftpPending = opening;
    try {
      return await opening;
    } finally {
      if (connection.sftpPending === opening) connection.sftpPending = null;
    }
  }

  /** Open the SFTP subsystem once (see requireSftp for the sharing contract). */
  async openSftp(connection, opening, retried = false) {
    // A loss clears this slot. The old opener must not race with or overwrite
    // a replacement, even if the transport is already live again.
    const ownsOpening = () => connection.sftpPending === opening;
    const alive = await this.ensureAlive(connection);
    if (!alive || connection.dead || connection.closing || !ownsOpening()) {
      return { ok: false, error: fail("connection-lost", `connection "${connection.id}" is down and could not be re-established`) };
    }
    const client = connection.client;
    const isCurrent = () => !connection.dead && !connection.closing && connection.client === client && ownsOpening();
    try {
      const sftp = await new Promise((resolve, reject) => {
        client.sftp((error, wrapper) => {
          if (error) { reject(error); return; }
          // ssh2 removes its startup listeners before handing us the wrapper.
          // Take over in this callback: it may close before the await resumes.
          const drop = () => {
            if (connection.sftp !== wrapper) return;
            connection.sftp = null;
            connection.sftpHome = undefined;
          };
          wrapper.once?.("close", drop);
          wrapper.once?.("end", drop);
          wrapper.on?.("error", drop);
          if (isCurrent()) connection.sftp = wrapper;
          else { try { wrapper.end?.(); } catch {} }
          resolve(wrapper);
        });
      });
      if (!isCurrent()) {
        return { ok: false, error: fail("connection-lost", `connection "${connection.id}" went down while opening its SFTP subsystem`) };
      }
      if (connection.sftp !== sftp) {
        return { ok: false, error: fail("sftp-failed", "SFTP subsystem closed before it could be used") };
      }
      return { ok: true, sftp };
    } catch (error) {
      if (!retried && connection.dead && (await this.ensureAlive(connection))) {
        // In the real loss path the old slot was cleared. Share any new
        // opener instead of opening a second channel on the same client.
        return ownsOpening() ? this.openSftp(connection, opening, true) : this.requireSftp(connection);
      }
      if (!isCurrent()) {
        return { ok: false, error: fail("connection-lost", `connection "${connection.id}" went down while opening its SFTP subsystem`) };
      }
      return { ok: false, error: fail("sftp-failed", `could not open SFTP subsystem: ${error.message}`) };
    }
  }

  /**
   * `realpath(".")` — the server's own answer for the login home directory.
   *
   * SFTP speaks absolute paths only and has no shell expansion, so "~" is not a
   * path the protocol understands: `readdir("~")` fails outright, and
   * `readdir(".")` succeeds but answers with the literal `"."`, which no
   * caller can join, crumb or compare. The session's working directory is the
   * login home (sshd chdirs there before starting the subsystem), so resolving
   * `"."` is the only trustworthy source — it also stays correct behind a
   * ChrootDirectory, where `$HOME` would name a path outside the chroot.
   *
   * Returns the raw server answer; callers validate it (POSIX vs drive paths).
   */
  async sftpHomePath(sftp) {
    return this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.realpath(".", cb)));
  }

  /** Resolve the POSIX home once for both the file pane and agent paths. */
  async resolveSftpHome(connection) {
    const prepared = await this.requireSftp(connection);
    if (!prepared.ok) return prepared;
    const { sftp } = prepared;
    const client = connection.client;
    const isCurrent = () => !connection.dead && !connection.closing
      && connection.client === client && connection.sftp === sftp;
    const unavailable = () => ({ ok: false, error: fail("connection-lost", `connection "${connection.id}" lost its SFTP subsystem while resolving the login home`) });
    if (!isCurrent()) return unavailable();

    const cached = connection.sftpHome;
    if (cached?.sftp === sftp && cached.client === client) {
      if (cached.path !== undefined) return { ok: true, value: { path: cached.path } };
      return cached.pending;
    }

    const home = { sftp, client };
    const lookup = async () => {
      try {
        if (!isCurrent()) return unavailable();
        const path = await this.sftpHomePath(prepared);
        if (!isCurrent()) return unavailable();
        // The pane can only navigate absolute POSIX paths. A refusal
        // leaves it free to fall back to "/" rather than guess a home.
        if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) {
          throw new Error(typeof path === "string" && path !== ""
            ? `home directory is not an absolute POSIX path: ${path}`
            : "the server did not report a home directory");
        }
        home.path = path.replace(/\/+$/, "") || "/";
        return { ok: true, value: { path: home.path } };
      } catch (error) {
        if (!isCurrent()) return unavailable();
        return { ok: false, error: fail("sftp-home-failed", `could not resolve the login home directory: ${error.message}`) };
      } finally {
        // The wrapper may have been replaced while REALPATH was pending.
        // Never clear the replacement’s entry, and retry failures next time.
        home.pending = undefined;
        if (home.path === undefined && connection.sftpHome === home) connection.sftpHome = undefined;
      }
    };
    home.pending = Promise.resolve().then(lookup);
    connection.sftpHome = home;
    return home.pending;
  }

  /** The agent’s tilde expansion preserves its existing string/null contract. */
  async remoteHomeFor(connection) {
    const result = await this.resolveSftpHome(connection);
    return result.ok ? result.value.path : null;
  }

  /** Resolve the directory the file pane opens at. */
  async sftpHome(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.resolveSftpHome(selected.connection);
  }

  /** Complete listing for tools, remote search and transfers, including link target type. */
  async sftpList(request) {
    return this.listSftpDirectory(request, true);
  }

  /** Browser-only listing: make the full directory usable without waiting for link targets. */
  async sftpBrowseList(request) {
    return this.listSftpDirectory(request, false);
  }

  async listSftpDirectory(request, followLinks) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    const remotePath = request.path || ".";
    let entries;
    try {
      entries = await this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.readdir(remotePath, cb)));
    } catch (error) {
      return { ok: false, error: sftpListError(remotePath, error) };
    }
    try {
      const items = entries.map((entry) => ({
        name: entry.filename,
        isDirectory: (entry.attrs.mode & 0o170000) === 0o040000,
        size: entry.attrs.size,
        mtime: entry.attrs.mtime * 1000,
        mode: entry.attrs.mode
      }));
      if (followLinks) {
        const pending = [];
        for (const item of items) {
          if ((item.mode & 0o170000) !== 0o120000) continue;
          const entryPath = remotePath === "/" ? `/${item.name}` : `${remotePath.replace(/\/+$/, "")}/${item.name}`;
          // Follow links for existing callers. Only the target type replaces
          // listing metadata; a broken/inaccessible link keeps its raw type.
          pending.push(this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.stat(entryPath, cb))).then((attrs) => {
            item.isDirectory = (attrs.mode & 0o170000) === 0o040000;
          }).catch(() => {}));
        }
        await Promise.all(pending);
      } else {
        for (const item of items) {
          if ((item.mode & 0o170000) === 0o120000) item.linkTargetPending = true;
        }
      }
      return { ok: true, value: { path: remotePath, entries: items } };
    } catch (error) {
      return { ok: false, error: fail("sftp-list-failed", `${remotePath}: ${error.message}`) };
    }
  }

  /** Stat one remote path. */
  async sftpStat(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const attrs = await this.sftpDeadline(new Promise((resolve, reject) => {
        sftp.sftp.stat(request.path, (error, a) => {
          if (error) reject(error);
          else resolve(a);
        });
      }));
      return {
        ok: true,
        value: {
          path: request.path,
          isDirectory: (attrs.mode & 0o170000) === 0o040000,
          size: attrs.size,
          mtime: attrs.mtime * 1000,
          mode: attrs.mode
        }
      };
    } catch (error) {
      return { ok: false, error: fail("sftp-stat-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Read a remote file as base64 (bounded; large files spill a hint). */
  async sftpReadFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    // The RPC schema caps this, but agent tools call the service directly and
    // the tool schema is advisory. Clamp here so no caller can ask the host to
    // buffer an arbitrarily large file.
    const requestedMax = Number(request.maxBytes);
    const maxBytes = request.maxBytes === undefined || !Number.isFinite(requestedMax)
      ? MAX_FILE_READ_BYTES
      : Math.min(Math.max(0, Math.floor(requestedMax)), MAX_FILE_READ_BYTES);
    // Read ONE byte past the cap: that byte is the only way to tell "the file
    // ends exactly here" from "the file continues". Without it, a file whose
    // size is a multiple of the read chunk size reached the budget exactly, the
    // stream was destroyed, and the caller was told truncated:false about the
    // first half of a 5 MiB file.
    const budget = maxBytes + 1;
    const chunks = [];
    let received = 0;   // bytes seen, at most `budget` (maxBytes + 1)
    let kept = 0;       // bytes of file content returned, at most maxBytes
    try {
      const stream = sftp.sftp.createReadStream(request.path);
      const done = new Promise((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          // The budget is a transfer budget, not just a memory buffer: a
          // multi-GB file must not stream to completion after the limit.
          try { stream.destroy(); } catch {}
          resolve();
        };
        stream.on("data", (chunk) => {
          // One tick can deliver several chunks, and destroy() does not stop a
          // queued one: a late chunk must never be counted after resolution.
          if (settled) return;
          const room = budget - received;
          if (room <= 0) { finish(); return; }
          const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
          received += slice.length;
          const take = Math.max(0, Math.min(slice.length, maxBytes - kept));
          if (take > 0) {
            chunks.push(take === slice.length ? slice : slice.subarray(0, take));
            kept += take;
          }
          if (received >= budget) finish();
        });
        stream.on("end", finish);
        stream.on("error", (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
      });
      await done;
      const truncated = received > maxBytes;
      const data = Buffer.concat(chunks).toString("base64");
      return { ok: true, value: { path: request.path, data, truncated, bytes: kept } };
    } catch (error) {
      return { ok: false, error: fail("sftp-read-failed", `${request.path}: ${error.message}`) };
    }
  }

  /**
   * Write base64 content to a remote file.
   *
   * Bounded by the configured SFTP deadline (a server that never answers must
   * not hold the RPC open) and atomic (see sftp-write.js): a failed write can
   * leave a temporary file, never a truncated target.
   */
  async sftpWriteFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const buf = decodeBase64Bytes(request.data);
      // The write cancels its own stream on abort/timeout and cleans up the
      // temporary file. Racing the whole operation would report "failed" while
      // the rename could still replace the target. `signal` comes from the
      // agent tool (sftp_write passes the call's AbortSignal); the panel RPC is
      // unary and carries none, so it is simply undefined there.
      const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
      await writeRemoteFileAtomic(sftp.sftp, request.path, buf, { signal: request.signal, timeoutMs });
      return { ok: true, value: { path: request.path, bytes: buf.length } };
    } catch (error) {
      return { ok: false, error: fail("sftp-write-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** The editor needs a complete snapshot for its later byte comparison. */
  async sftpEditorRead(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
      const bytes = await readEditorFile(sftp.sftp, request.path, { timeoutMs });
      return { ok: true, value: { path: request.path, data: bytes.toString("base64"), bytes: bytes.length, truncated: false } };
    } catch (error) {
      return { ok: false, error: fail("editor-read-failed", error.message) };
    }
  }

  async sftpEditorSave(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
      const expected = decodeBase64Bytes(request.expected);
      const data = decodeBase64Bytes(request.data);
      const value = await saveEditorFile(sftp.sftp, request.path, expected, data, { timeoutMs });
      return { ok: true, value };
    } catch (error) {
      const code = error.code === "editor-save-conflict" ? error.code : "editor-save-failed";
      return { ok: false, error: fail(code, error.message) };
    }
  }

  /** Open one non-interactive SCP channel on a live SSH connection. */
  async openScpChannel(connection, command) {
    if (!(await this.ensureAlive(connection))) {
      throw new Error(`connection "${connection.id}" is down and could not be re-established`);
    }
    return new Promise((resolve, reject) => {
      connection.client.exec(command, { pty: false }, (error, stream) => {
        if (error) reject(error);
        else {
          // SCP itself reports startup failures (not installed, exec denied)
          // on stderr rather than through the binary protocol channel.
          stream.scpStderr = "";
          stream.stderr?.on("data", (chunk) => {
            stream.scpStderr = tailCapped(stream.scpStderr + Buffer.from(chunk).toString("utf8"), MAX_COMMAND_OUTPUT_BYTES);
          });
          resolve(stream);
        }
      });
    });
  }

  /** Download one file through SCP when the SSH server has no SFTP subsystem. */
  async scpReadFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const requestedMax = Number(request.maxBytes);
    const maxBytes = request.maxBytes === undefined || !Number.isFinite(requestedMax)
      ? MAX_FILE_READ_BYTES
      : Math.min(Math.max(0, Math.floor(requestedMax)), MAX_FILE_READ_BYTES);
    let stream;
    try {
      stream = await this.openScpChannel(selected.connection, scpCommand("f", request.path));
      const result = await scpDownload(stream, maxBytes);
      return {
        ok: true,
        value: { path: request.path, data: result.data.toString("base64"), truncated: result.truncated, bytes: result.bytes }
      };
    } catch (error) {
      return { ok: false, error: fail("scp-read-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    } finally {
      closeScpChannel(stream);
    }
  }

  /** Upload one file through SCP when the SSH server has no SFTP subsystem. */
  async scpWriteFile(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    let stream;
    try {
      const data = decodeBase64Bytes(request.data);
      stream = await this.openScpChannel(selected.connection, scpCommand("t", request.path));
      const result = await scpUpload(stream, request.path, data);
      return { ok: true, value: { path: request.path, bytes: result.bytes } };
    } catch (error) {
      return { ok: false, error: fail("scp-write-failed", `${request.path}: ${stream?.scpStderr?.trim() || error.message}`) };
    } finally {
      // The remote `scp -t` exits on stdin EOF. Without this the process stays
      // alive after a completed upload, holding one SSH session channel — and
      // sshd's MaxSessions (10 by default) then refuses every later exec,
      // shell and SFTP channel on this connection, which is how ten uploads
      // silently break a server.
      closeScpChannel(stream);
    }
  }

  /** Create a remote directory (mkdir -p semantics via mkdir + stat). */
  async sftpMkdir(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      await this.sftpDeadline(new Promise((resolve, reject) => {
        sftp.sftp.mkdir(request.path, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }));
      return { ok: true, value: { path: request.path } };
    } catch (error) {
      return { ok: false, error: fail("sftp-mkdir-failed", `${request.path}: ${error.message}`) };
    }
  }

  /** Delete a remote file (or empty directory). */
  async sftpDelete(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    let operation = "LSTAT";
    try {
      let isDirectory = false;
      if (request.entryKind !== "file" && request.entryKind !== "symlink") {
        // Older clients and listings without a known leaf type need the entry’s
        // own mode. Following links here could select rmdir for a directory link.
        const attrs = await this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.lstat(request.path, cb)));
        isDirectory = (attrs.mode & 0o170000) === 0o040000;
      }
      operation = isDirectory ? "RMDIR" : "REMOVE";
      const method = isDirectory ? "rmdir" : "unlink";
      await this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp[method](request.path, cb)));
      return { ok: true, value: { path: request.path, isDirectory } };
    } catch (error) {
      return { ok: false, error: deleteError(request.path, operation, error) };
    }
  }

  /** Bound a remote SFTP operation without assuming the server will reply. */
  async sftpDeadline(operation) {
    const timeoutMs = Math.max(1, this.config?.sftpOperationTimeoutMs ?? 30000);
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SFTP operation timed out after ${timeoutMs} ms`)), timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }

  /** Move a single approved target to a unique trash path using SFTP, without a shell. */
  async moveSftpToTrash(connectionId, path) {
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    let trashPath;
    let renameStarted = false;
    try {
      const prepared = await this.sftpDeadline(this.requireSftp(selected.connection));
      if (!prepared.ok) return prepared;
      const home = await this.sftpHomePath(prepared);
      if (typeof home !== "string" || !(home.startsWith("/") || /^[A-Za-z]:\//.test(home))) throw new Error("SFTP home directory is not an absolute path");
      if (typeof path !== "string" || !path || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error("Use an SFTP path with forward slashes and no control characters");
      const trashDir = joinRemotePath(home, ".dsh-trash");
      const canonicalHome = posix.resolve("/", home).toLowerCase();
      const source = (/^[A-Za-z]:\//.test(path) ? posix.resolve("/", path) : posix.resolve(canonicalHome, path)).toLowerCase();
      const trash = posix.resolve("/", trashDir).toLowerCase();
      if (source === "/" || source === canonicalHome || trash === source || trash.startsWith(`${source}/`) || source.startsWith(`${trash}/`)) {
        throw new Error("Refusing to move the home directory, its parent, or the trash itself");
      }
      await this.sftpDeadline(this.ensureRemoteDir(prepared, trashDir));
      const label = encodeURIComponent(posix.basename(path)).slice(0, 80) || "item";
      trashPath = joinRemotePath(trashDir, `${label}-${randomUUID()}`);
      renameStarted = true;
      await this.sftpDeadline(this.sftpCall(prepared, (cb) => prepared.sftp.rename(path, trashPath, cb)));
      return { ok: true, value: { trashPath } };
    } catch (error) {
      const outcome = renameStarted ? `; outcome may be unknown, check both ${path} and ${trashPath} before retrying` : "";
      return { ok: false, error: fail("sftp-trash-failed", `Could not confirm remote trash move: ${error.message}${outcome}`) };
    }
  }

  /** Rename a remote file or directory. */
  async sftpRename(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const sftp = await this.requireSftp(selected.connection);
    if (!sftp.ok) return sftp;
    try {
      // POSIX/OpenSSH rename(2) silently replaces an existing destination, so a
      // typo in the rename dialog destroyed a file nobody selected. A rename is
      // "move this name"; replacing content is a separate decision the operator
      // makes by deleting the target first.
      const existing = await this.sftpDeadline(new Promise((resolve) => {
        sftp.sftp.lstat(request.to, (error, attrs) => resolve(error ? null : attrs));
      }));
      if (existing !== null && !(await this.isSameRemoteEntry(sftp, request.from, request.to))) {
        return { ok: false, error: fail("target-exists", `${request.to} already exists; delete it first if you meant to replace it`) };
      }
      await this.sftpDeadline(new Promise((resolve, reject) => {
        sftp.sftp.rename(request.from, request.to, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }));
      return { ok: true, value: { from: request.from, to: request.to } };
    } catch (error) {
      return { ok: false, error: fail("sftp-rename-failed", `${request.from} -> ${request.to}: ${error.message}`) };
    }
  }

  /**
   * Whether a rename's destination is the SAME entry as its source — a
   * case-only rename on a case-insensitive export (`file` -> `File`), a
   * trailing-slash or `.` variation. Only then may rename replace what it found
   * on the destination; a different entry is refused by the caller.
   *
   * SFTP v3 exposes no inode, and the attribute triple (size, mtime, mode) is
   * NOT identity: two unrelated files of equal size, written in the same second
   * with the same permissions compare equal, so the old check let a rename
   * silently destroy a file nobody selected — exactly the loss the caller's
   * "target exists" refusal exists to prevent. Identity comes from the server:
   * `realpath` resolves symlinks, `.`/`..`, duplicate separators and trailing
   * slashes, and two distinct names never collapse into each other.
   */
  async isSameRemoteEntry(sftp, from, to) {
    const [source, destination] = await Promise.all([
      this.remoteCanonicalPath(sftp, from),
      this.remoteCanonicalPath(sftp, to)
    ]);
    if (source === null || destination === null) return false;
    if (source === destination) return true;
    // Different canonical strings. On a case-insensitive export the server
    // answers `lstat`/`realpath` for a spelling that is not stored, and the
    // canonical path keeps the CASE IT WAS ASKED FOR, so the one-entry case
    // also shows up as two different strings. The parent listing settles it:
    // exactly ONE of the two spellings is a real directory entry, which is only
    // possible when they name the same entry. On a case-sensitive export that
    // has BOTH spellings (where this refusal matters most) both are listed, so
    // this returns false.
    if (posix.dirname(source) !== posix.dirname(destination)) return false;
    const fromName = posix.basename(source);
    const toName = posix.basename(destination);
    if (fromName.toLowerCase() !== toName.toLowerCase()) return false;
    let names;
    try {
      const entries = await this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.readdir(posix.dirname(source), cb)));
      if (!Array.isArray(entries)) return false;
      names = new Set(entries.map((entry) => entry.filename));
    } catch {
      // The server will not say which spelling is real; refusing is the
      // recoverable answer, replacing a different file is not.
      return false;
    }
    return names.has(fromName) !== names.has(toName);
  }

  /** `realpath` on the remote, or null when the server cannot answer. */
  async remoteCanonicalPath(sftp, path) {
    try {
      const resolved = await this.sftpDeadline(this.sftpCall(sftp, (cb) => sftp.sftp.realpath(path, cb)));
      return typeof resolved === "string" && resolved !== "" ? resolved : null;
    } catch {
      return null;
    }
  }

  // ── Directory batch transfer (SFTP) ────────────────────────────────────────
  // Scheduling policy lives in sftp-dir.js: small files in a bounded pool of
  // 6, files over 512 KiB one at a time, monotone counters, per-file failures
  // collected instead of fatal. These methods only implement the I/O.

  /** Promisified one-shot sftp callback op. */
  sftpCall(sftp, fn) {
    return new Promise((resolve, reject) => fn((error, value) => (error ? reject(error) : resolve(value))));
  }

  /** mkdir -p over SFTP: create each missing segment, verify with stat. */
  async ensureRemoteDir(sftp, dir) {
    if (dir === "/" || dir === "") return;
    try {
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
      return;
    } catch {
      // Fall through: the directory may already exist, or the parent may be
      // missing — stat decides, recursion creates the parent chain.
    }
    try {
      const attrs = await this.sftpCall(sftp, (cb) => sftp.sftp.stat(dir, cb));
      if ((attrs.mode & 0o170000) === 0o040000) return;
      throw new Error(`${dir} exists and is not a directory`);
    } catch (error) {
      if (/not a directory/.test(error.message)) throw error;
      const { parent } = splitRemotePath(dir);
      await this.ensureRemoteDir(sftp, parent);
      await this.sftpCall(sftp, (cb) => sftp.sftp.mkdir(dir, cb));
    }
  }
};
