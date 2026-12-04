/**
 * Browser-side client for the `ssh-panel` Remote namespace. The namespace service
 * is mounted by apply() through ctx.remote.$mount(TYPERT_REMOTE); this class
 * unwraps the { ok, value | error } envelope into values or thrown errors and
 * converts base64 wire payloads (file contents are binary bytes, other fields
 * UTF-8 strings).
 */
class SshPanelApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SshPanelApiError";
    this.code = code;
  }
}

function encodeBase64(text) {
  return encodeBase64Bytes(new TextEncoder().encode(text));
}

function encodeBase64Bytes(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function decodeBase64(data) {
  return new TextDecoder().decode(decodeBase64Bytes(data));
}

function decodeBase64Bytes(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// A disconnected HTTP request does not establish whether SFTP acknowledged
// the rename. Query the host receipt for a bounded time before reporting it.
async function recoverUploadReceipt(connectionId, uploadId) {
  const unknown = () => new SshPanelApiError("upload-outcome-unknown", "Upload outcome is unconfirmed");
  if (!uploadId) throw unknown();
  const query = new URLSearchParams({ connectionId, id: uploadId });
  const deadline = AbortSignal.timeout(4000);
  while (!deadline.aborted) {
    let receipt;
    try {
      const response = await fetch(`/ssh-panel/stream/upload-result?${query}`, { signal: deadline, cache: "no-store" });
      if (response.ok) receipt = await response.json();
      else if (response.status !== 404) break;
    } catch { break; }
    if (receipt?.state === "done") return { path: receipt.path, bytes: receipt.bytes };
    if (receipt?.state === "cancelled") throw new SshPanelApiError("upload-cancelled", "Upload cancelled");
    if (receipt?.state === "failed") throw new SshPanelApiError("upload-failed", "Upload failed");
    if (receipt?.state === "unknown") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw unknown();
}

export class SshPanelApi {
  /** @param {() => object|undefined} getNamespace live namespace getter */
  constructor(getNamespace) {
    this.getNamespace = getNamespace;
  }

  async call(method, args) {
    const namespace = this.getNamespace();
    const fn = namespace?.[method];
    if (typeof fn !== "function") {
      throw new SshPanelApiError("not-mounted", `SSH panel Remote method "${method}" is not mounted`);
    }
    const rpc = await fn(args);
    if (!rpc || rpc.ok !== true) {
      // Preserve the transport error code when the wire supplies one so
      // callers can distinguish e.g. no-session from a generic failure.
      throw new SshPanelApiError(rpc?.error?.code ?? "rpc-failed", rpc?.error?.message ?? "remote call failed");
    }
    const business = rpc.value;
    if (!business || typeof business.ok !== "boolean") {
      throw new SshPanelApiError("bad-envelope", `SSH panel Remote method "${method}" returned an unexpected payload shape`);
    }
    if (business.ok) return business.value;
    throw new SshPanelApiError(business.error?.code ?? "rpc-failed", business.error?.message ?? "remote call failed");
  }

  /**
   * Live connections, resolved for one conversation: `activeConnectionId` and
   * every terminal's `mine` flag are relative to `sessionId`. Omitted (an
   * older host or a surface without a session) keeps the anonymous view.
   */
  list(sessionId) {
    return this.call("list", sessionId === undefined ? {} : { sessionId });
  }

  connect(input) {
    return this.call("connect", input);
  }

  credentialList() {
    return this.call("credentialList", {});
  }

  credentialSave(input) {
    return this.call("credentialSave", input);
  }

  credentialDelete(input) {
    return this.call("credentialDelete", typeof input === "string" ? { credentialId: input } : input);
  }

  /**
   * Bind this conversation's agent to one connection. `sessionId` scopes the
   * binding: two chats on one server no longer move each other's target.
   */
  selectConnection(input, sessionId) {
    const request = typeof input === "string" ? { connectionId: input } : input;
    return this.call("selectConnection", sessionId === undefined ? request : { ...request, sessionId });
  }

  agentSettingsGet() {
    return this.call("agentSettingsGet", {});
  }

  saveFeatureSettings(features) {
    return this.call("agentSettingsSave", { features });
  }

  agentSettingsSave(agentAutoConnect, execPolicy, execPolicyAllow, defaultUsername, execPolicyExact) {
    const request = { agentAutoConnect };
    // Policy fields are optional so existing callers (tests, older panes)
    // keep saving just the auto-connect switch. defaultUsername: undefined
    // keeps the stored value, null clears it back to "root".
    if (execPolicy !== undefined) request.execPolicy = execPolicy;
    if (execPolicyAllow !== undefined) request.execPolicyAllow = execPolicyAllow;
    if (defaultUsername !== undefined) request.defaultUsername = defaultUsername;
    if (execPolicyExact !== undefined) request.execPolicyExact = execPolicyExact;
    return this.call("agentSettingsSave", request);
  }

  /**
   * One read-only status sample of a server. The status tab polls this; the
   * ssh_status agent tool reads the same host-side sampler.
   * @param {string} connectionId
   * @param {boolean} [refresh] - bypass the host's one-second sample cache.
   */
  systemStats(connectionId, refresh) {
    return this.call("systemStats", refresh === true ? { connectionId, refresh: true } : { connectionId });
  }

  detectPublicEgress(connectionId, networkTransportId) {
    return this.call("detectPublicEgress", { connectionId, networkTransportId });
  }

  execPolicyGet(connectionId, sessionId) {
    const request = connectionId ? { connectionId } : {};
    return this.call("execPolicyGet", sessionId === undefined ? request : { ...request, sessionId });
  }

  execPolicySet(connectionId, policy, sessionId) {
    return this.call("execPolicySet", sessionId === undefined ? { connectionId, policy } : { connectionId, policy, sessionId });
  }

  languageGet() {
    return this.call("languageGet", {});
  }

  languageSave(language, autoApplySystemLanguage) {
    return this.call("languageSave", {
      ...(language === undefined ? {} : { language }),
      ...(autoApplySystemLanguage === undefined ? {} : { autoApplySystemLanguage })
    });
  }

  profileConnectionStatus() { return this.call("profileConnectionStatus", {}); }

  profileList() {
    return this.call("profileList", {});
  }

  resourceBackupExport(password) { return this.call("resourceBackupExport", { password }); }
  openSshImport(selection) { return this.call("openSshImport", selection ? { selection } : {}); }
  resourceBackupPreview(password, archive) { return this.call("resourceBackupPreview", { password, archive }); }
  resourceBackupImport(password, archive, skipDuplicates) { return this.call("resourceBackupImport", { password, archive, ...(skipDuplicates === undefined ? {} : { skipDuplicates }) }); }

  profileSave(input) {
    return this.call("profileSave", input);
  }

  remoteWorkspaceList() {
    return this.call("remoteWorkspaceList", {});
  }

  remoteWorkspaceSave(input) {
    return this.call("remoteWorkspaceSave", input);
  }

  remoteWorkspaceDelete(workspacePath) {
    return this.call("remoteWorkspaceDelete", { workspacePath });
  }

  profileDelete(input) {
    return this.call("profileDelete", typeof input === "string" ? { profileId: input } : input);
  }

  profileDisconnect(profileId) {
    return this.call("profileDisconnect", { profileId });
  }

  profileConnect(input) {
    return this.call("profileConnect", typeof input === "string" ? { profileId: input } : input);
  }

  cancelProfileConnect(input = {}) {
    return this.call("cancelProfileConnect", input);
  }

  groupList() {
    return this.call("groupList", {});
  }

  groupSave(input) {
    return this.call("groupSave", input);
  }

  groupDelete(groupId) {
    return this.call("groupDelete", { groupId });
  }

  /**
   * Open (or get back) THIS conversation's terminal on a connection.
   * @param {string} connectionId - the server.
   * @param {number} [cols] - initial width.
   * @param {number} [rows] - initial height.
   * @param {{sessionId?: string, openedBy?: "panel"|"agent", adopt?: boolean, forceNew?: boolean}} [options]
   *   `sessionId` is the owning conversation; `adopt` allows claiming the
   *   connection's single unclaimed terminal instead of opening a new one;
   *   `forceNew` skips reuse and opens a second shell for the same owner.
   */
  openSession(connectionId, cols, rows, options = {}) {
    const request = { connectionId, cols, rows };
    if (options.sessionId !== undefined) request.sessionId = options.sessionId;
    if (options.openedBy !== undefined) request.openedBy = options.openedBy;
    if (options.adopt !== undefined) request.adopt = options.adopt;
    if (options.forceNew !== undefined) request.forceNew = options.forceNew;
    return this.call("openSession", request);
  }

  async write(sessionId, text) {
    await this.call("write", { sessionId, data: encodeBase64(text) });
  }

  batchPlan(command, timeoutMs) {
    return this.call("batchPlan", { command, timeoutMs });
  }

  batchTaskList() {
    return this.call("batchTaskList", {});
  }

  batchRun(batchId, profileIds) {
    return this.call("batchRun", { batchId, profileIds });
  }

  batchCancel(batchId) {
    return this.call("batchCancel", { batchId });
  }

  async read(sessionId, timeoutMs = 300, after) {
    const value = await this.call("read", { sessionId, timeoutMs, ...(after === undefined ? {} : { after }) });
    return {
      data: value.data ? decodeBase64(value.data) : "",
      exit: value.exit,
      startOffset: value.startOffset,
      offset: value.offset
    };
  }

  /**
   * Subscribe to terminal output push (typert mode:'stream' over the
   * Gateway's WebSocket mux). Returns an async generator of already-decoded
   * { data, exit } items, or null when the stream path is unavailable (older
   * host, mux offline) so the caller falls back to read() polling.
   */
  async streamTerminal(sessionId, signal, after) {
    const namespace = this.getNamespace();
    const fn = namespace?.terminalStream;
    if (typeof fn !== "function") return null;
    let stream;
    try {
      const request = { sessionId, ...(after === undefined ? {} : { after }) };
      stream = signal !== undefined ? await fn(request, signal) : await fn(request);
    } catch {
      return null;
    }
    if (stream === null || stream === undefined || typeof stream[Symbol.asyncIterator] !== "function") return null;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const item of stream) {
          if (!item || item.ok !== true) {
            throw new SshPanelApiError(item?.error?.code ?? "rpc-failed", item?.error?.message ?? "terminal stream failed");
          }
          yield { data: item.value.data ? decodeBase64(item.value.data) : "", exit: item.value.exit, startOffset: item.value.startOffset, offset: item.value.offset };
        }
      }
    };
  }

  changeDirectory(sessionId, path) {
    return this.call("changeDirectory", { sessionId, path });
  }

  resize(sessionId, cols, rows) {
    return this.call("resize", { sessionId, cols, rows });
  }

  closeOwnerTab(connectionId, sessionId) {
    return this.call("closeOwnerTab", { connectionId, ...(sessionId ? { sessionId } : {}) });
  }

  closeSession(sessionId) {
    return this.call("closeSession", { sessionId });
  }

  disconnect(connectionId) {
    return this.call("disconnect", { connectionId });
  }

  // ── SFTP ───────────────────────────────────────────────────────────────────

  /** The login home as the server reports it (SFTP has no "~"). */
  sftpHome(connectionId) {
    return this.call("sftpHome", { connectionId });
  }

  sftpList(connectionId, path) {
    return this.call("sftpList", { connectionId, path });
  }

  sftpBrowseList(connectionId, path) {
    if (typeof this.getNamespace()?.sftpBrowseList !== "function") return this.sftpList(connectionId, path);
    return this.call("sftpBrowseList", { connectionId, path });
  }

  sftpStat(connectionId, path) {
    return this.call("sftpStat", { connectionId, path });
  }

  async sftpReadFile(connectionId, path, maxBytes) {
    const value = await this.call("sftpReadFile", { connectionId, path, maxBytes });
    return { ...value, data: decodeBase64Bytes(value.data) };
  }

  sftpWriteFile(connectionId, path, bytes) {
    return this.call("sftpWriteFile", { connectionId, path, data: encodeBase64Bytes(bytes) });
  }

  async sftpEditorRead(connectionId, path) {
    const value = await this.call("sftpEditorRead", { connectionId, path });
    return { ...value, data: decodeBase64Bytes(value.data) };
  }

  sftpEditorSave(connectionId, path, expected, bytes) {
    return this.call("sftpEditorSave", { connectionId, path, expected: encodeBase64Bytes(expected), data: encodeBase64Bytes(bytes) });
  }

  /** Stream a browser File and report bytes sent to the host. Resolves after SFTP closes. */
  sftpUploadFile(connectionId, path, file, onProgress, signal, { overwrite = true } = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const uploadId = globalThis.crypto?.randomUUID?.();
      const query = new URLSearchParams({ connectionId, path });
      if (uploadId) query.set("uploadId", uploadId);
      if (!overwrite) query.set("overwrite", "false");
      xhr.open("PUT", `/ssh-panel/stream/file?${query}`);
      xhr.upload.onprogress = (event) => onProgress?.(event.loaded, file.size);
      xhr.upload.onload = () => onProgress?.(file.size, file.size);
      const recover = () => recoverUploadReceipt(connectionId, uploadId).then(resolve, reject);
      xhr.onerror = recover;
      xhr.onabort = recover;
      xhr.onload = () => {
        let reply;
        try { reply = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status === 200 && reply?.ok === true) resolve(reply.value);
        else if (reply?.error?.code === "upload-outcome-unknown" || (!reply && xhr.status !== 404)) recover();
        else if (xhr.status === 404 && !reply) reject(new SshPanelApiError("stream-unavailable", "Streaming upload is unavailable"));
        else reject(new SshPanelApiError(reply?.error?.code ?? "upload-failed", reply?.error?.message ?? `Upload failed (HTTP ${xhr.status})`));
      };
      const abort = () => xhr.abort();
      if (signal?.aborted) { reject(new SshPanelApiError("upload-cancelled", "Upload cancelled")); return; }
      signal?.addEventListener("abort", abort, { once: true });
      xhr.addEventListener("loadend", () => signal?.removeEventListener("abort", abort));
      xhr.send(file);
    });
  }

  async scpReadFile(connectionId, path, maxBytes) {
    const value = await this.call("scpReadFile", { connectionId, path, maxBytes });
    return { ...value, data: decodeBase64Bytes(value.data) };
  }

  scpWriteFile(connectionId, path, bytes) {
    return this.call("scpWriteFile", { connectionId, path, data: encodeBase64Bytes(bytes) });
  }

  sftpMkdir(connectionId, path) {
    return this.call("sftpMkdir", { connectionId, path });
  }

  sftpDelete(connectionId, path, entryKind) {
    const request = { connectionId, path };
    if (entryKind !== undefined) request.entryKind = entryKind;
    return this.call("sftpDelete", request);
  }

  sftpTransferList(connectionId) {
    return this.call("sftpTransferList", { connectionId });
  }

  sftpTransferDiscard(connectionId, id) {
    return this.call("sftpTransferDiscard", { connectionId, id });
  }

  sftpTransferCancel(connectionId, id) {
    return this.call("sftpTransferCancel", { connectionId, id });
  }

  sftpRename(connectionId, from, to) {
    return this.call("sftpRename", { connectionId, from, to });
  }

  // ── Port forwarding ────────────────────────────────────────────────────────

  tunnelStartLocal(input) {
    return this.call("tunnelStartLocal", input);
  }

  sessionLogList() {
    return this.call("sessionLogList", {});
  }

  sessionLogRead(sessionId, offset, maxBytes) {
    return this.call("sessionLogRead", { sessionId, offset, maxBytes });
  }

  sessionLogSearch(sessionId, query, maxHits) {
    return this.call("sessionLogSearch", { sessionId, query, maxHits });
  }

  sessionLogDelete(sessionId) {
    return this.call("sessionLogDelete", { sessionId });
  }

  tunnelStartDynamic(connectionId, bindAddr, bindPort) {
    return this.call("tunnelStartDynamic", { connectionId, bindAddr, bindPort });
  }

  tunnelStartRemote(input) {
    return this.call("tunnelStartRemote", input);
  }

  tunnelStop(connectionId, tunnelId) {
    return this.call("tunnelStop", { connectionId, tunnelId });
  }

  tunnelList(connectionId) {
    return this.call("tunnelList", { connectionId });
  }

  // ── Known-hosts management (operator only) ────────────────────────────────

  listKnownHosts() {
    return this.call("listKnownHosts", {});
  }

  forgetHostKey(host, port) {
    return this.call("forgetHostKey", { host, port });
  }
}

/**
 * Build the SshPanelApi bound to the gateway's live `ssh-panel` namespace service.
 * Mirrors the dsh-terminal reach-around: the gateway's ClientRemoteService
 * keeps live namespace services in its public `namespaces` map.
 */
export function createSshPanelApi(ctx) {
  return new SshPanelApi(() => {
    const remote = ctx.remote;
    return remote?.namespaces?.get("ssh-panel")?.service;
  });
}
