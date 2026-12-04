/**
 * Remote file browser.
 *
 * One pane for the connected server's filesystem: a path bar (up, breadcrumbs,
 * pin, more), one action row (upload, new folder, refresh, search, filter), the
 * listing under them, and every mutation — upload, download, rename, delete,
 * edit — as an operation with visible progress.
 *
 * Filesystem policy lives in the sibling modules (file-editor.js,
 * sftp-favorites.js, remote-file-search.js, download-checkpoints.js) so the
 * decisions stay testable without a DOM; this file is only the surface.
 * The state groups live in ./hooks (listing, search, editor, transfers,
 * downloads) and the surfaces in the sibling components.
 *
 * Deliberate behaviour that looks surprising:
 * - SFTP is the file manager. Only a failure to OPEN the subsystem falls back
 *   to the SCP pane: a permission or path error must stay visible as an SFTP
 *   error instead of silently changing what the transfer buttons do.
 * - A restartable download is staged in browser-private storage and committed
 *   to the chosen destination only after its checksum matches, so an
 *   interrupted transfer never leaves a half-written file in the user's folder.
 */
import * as React from "react";
import { ErrorNote, IconButton, confirmAction, useCopy } from "../../ui/kit.jsx";
import { filterEntries } from "./file-editor.js";
import { favoritesKey, readFavorites, toggleFavorite, writeFavorites } from "./sftp-favorites.js";
import { compareEntries } from "./entries.js";
import { dirnameOf, joinPath } from "./path-utils.js";
import { useLinkTargets } from "./hooks/useLinkTargets.js";
import { useFileList } from "./hooks/useFileList.js";
import { useFileSearch } from "./hooks/useFileSearch.js";
import { useTransfers } from "./hooks/useTransfers.js";
import { useDownloads } from "./hooks/useDownloads.js";
import { useEditor } from "./hooks/useEditor.js";
import { FileToolbar } from "./file-toolbar.jsx";
import { FileList } from "./file-list.jsx";
import { FileSearchPanel } from "./file-search-panel.jsx";
import { FileRowMenu } from "./file-row-menu.jsx";
import { FileEditorPane } from "./file-editor-pane.jsx";
import { ScpPane } from "./scp-pane.jsx";
import { TransferTasks } from "./transfer-tasks.jsx";
import { CreateDirectoryDialog } from "./create-directory-dialog.jsx";
import { RenameDialog } from "./rename-dialog.jsx";
import { UploadConflictDialog } from "./upload-conflict-dialog.jsx";
import { installSurfaceStyles } from "../../ui/styles.js";
import { t } from "../../../i18n/core.js";
import CSS from "./files.css";

const { useEffect, useLayoutEffect, useMemo, useRef, useState } = React;
const UNLINK_KINDS = { 0o100000: "file", 0o120000: "symlink" };

installSurfaceStyles("files", CSS);

export function SshPanelFiles({ api, connection, connectionId, active = true, onCd, initialPath, directoryCache }) {
  const [error, setError] = useState(null);
  const [operationBusy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [favorites, setFavorites] = useState([]);
  // The stable per-server key comes from the connection this pane already
  // shows, so it exists on the first render. Asking `api.list()` here left a
  // window where clicking the star updated React state but the write was
  // silently dropped (key === null), then the late lookup overwrote it.
  const favoritesStorageKey = favoritesKey(connection);
  // initialPath is a mount input, not a controlled value: the panel clears
  // the one-shot project target after this mount and must not navigate back.
  // Without one the pane opens at the server's login home — "/" is a directory
  // the operator can read but almost never wants to start in.
  const initialPathRef = useRef(initialPath);
  const connectionRef = useRef(connectionId);
  connectionRef.current = connectionId;
  const generation = connection?.transportGeneration;
  const scrollRef = useRef(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const [rowMenu, setRowMenu] = useState(null);
  const rowMenuAnchor = useRef(null);
  // The confirmation host outlives this pane. Invalidate its target on every
  // connection change and on unmount, even if the same connection is reopened.
  const menuLifetime = useRef(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    menuLifetime.current = controller.signal;
    setBusy(false);
    setRowMenu(null);
    setCreating(false);
    setRenaming(false);
    return () => controller.abort();
  }, [connectionId, generation, connection?.connected]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef(null);
  const dirInputRef = useRef(null);
  const copy = useCopy();

  const {
    cwd, entries, selected, setSelected, listError, warning, pending, ready, scpReason, scrollRequest,
    navigate, refresh, retrySftp, goUp, invalidate, saveScroll
  } = useFileList({ api, connectionId, generation, connected: connection?.connected, active, initialPath: initialPathRef.current, cache: directoryCache, setError });
  const links = useLinkTargets({ api, connectionId, generation, cwd, entries, active: active && ready });
  const { searchOpen, setSearchOpen, searchQuery, setSearchQuery, searchState, runSearch, cancelSearch } = useFileSearch({ api, connectionId, cwd });
  const {
    tasks, uploading, upload, uploadConflict, conflictApplyAll, setConflictApplyAll, agentTasks,
    scpUploadFile, setScpUploadFile, scpUploadPath, setScpUploadPath, scpDownloadPath, setScpDownloadPath,
    scpUpload, scpDownload, cancelAgentTask, discardAgentTask, cancelTask, clearFinished
  } = useTransfers({ api, connectionId, active, cwd, invalidate, connectionRef, setBusy, setError });
  const {
    persistDownloads, setPersistDownloads, checkpoints, canResumeDownloads, download, resumeCheckpoint, discardCheckpoint
  } = useDownloads({ api, connectionId, cwd, selected, favoritesStorageKey, setBusy, setError });
  const {
    editing, opening, saveError, previewChanges, editorBusy, changes, openEditor, saveEditor, closeEditor, setText, togglePreview
  } = useEditor({ api, connectionId, generation, connected: connection?.connected, invalidate, setError });
  const busy = operationBusy || opening;

  // Favorites are stored per server under the stable host/port/username key.
  useEffect(() => {
    setFavorites(readFavorites(globalThis.localStorage, favoritesStorageKey));
  }, [favoritesStorageKey]);

  useEffect(() => {
    setScpUploadFile(null);
    setScpUploadPath("");
    setScpDownloadPath("");
  }, [connectionId]);

  const doCreate = async () => {
    if (!ready || !newName.trim()) return;
    const targetDir = cwd;
    const signal = menuLifetime.current;
    setBusy(true);
    setError(null);
    try {
      await api.sftpMkdir(connectionId, joinPath(targetDir, newName.trim()));
      invalidate({ paths: [targetDir] });
      if (signal.aborted) return;
      setNewName("");
      setCreating(false);
    } catch (err) {
      if (!signal.aborted) setError(err?.message ?? String(err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const doDelete = async ({ connectionId, path, entryKind, signal }) => {
    if (signal.aborted) return;
    const confirmed = await confirmAction({
      message: t(`确定删除远程路径 ${path} ？此操作不可恢复。`),
      confirmLabel: t("删除"),
      danger: true,
      signal
    });
    if (!confirmed || signal.aborted) return;
    setBusy(true);
    setError(null);
    try {
      await api.sftpDelete(connectionId, path, entryKind);
    } catch (err) {
      if (signal.aborted) return;
      setError(err?.message ?? String(err));
      setBusy(false);
      return;
    }
    invalidate({ paths: [dirnameOf(path)], subtrees: [path] });
    if (!signal.aborted) setBusy(false);
  };

  const doRename = async () => {
    // The dialog pre-fills the current name, so "unchanged" is a no-op the
    // request must not send (the old inline form started empty instead).
    if (!ready || !selected || !renameTo.trim() || renameTo.trim() === selected.name) return;
    // A rename onto an existing name replaced that file silently on POSIX
    // servers. The backend refuses it too, but the dialog can say so before the
    // round trip (and before the operator believes the rename succeeded).
    const nextName = renameTo.trim();
    if ((entries ?? []).some((entry) => entry.name === nextName)) {
      setError(t(`目标名称已存在：${nextName}。请换一个名称，或先删除同名项。`));
      return;
    }
    setBusy(true);
    setError(null);
    const from = joinPath(cwd, selected.name);
    const to = joinPath(cwd, nextName);
    const signal = menuLifetime.current;
    try {
      await api.sftpRename(connectionId, from, to);
      invalidate({ paths: [dirnameOf(from), dirnameOf(to)], subtrees: [from, to] });
      if (signal.aborted) return;
      setRenameTo("");
      setRenaming(false);
      setSelected(null);
    } catch (err) {
      if (!signal.aborted) setError(err?.message ?? String(err));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const persistFavorites = (next) => {
    setFavorites(next);
    writeFavorites(globalThis.localStorage, favoritesStorageKey, next);
  };
  const pinCurrent = () => persistFavorites(toggleFavorite(favorites, cwd).paths);
  const unpin = (path) => persistFavorites(favorites.filter((item) => item !== path));

  const sortedEntries = useMemo(() => entries === null ? null : [...filterEntries(entries, filter)].sort(compareEntries), [entries, filter]);
  const displayEntries = useMemo(() => !links.targets.size || sortedEntries === null
    ? sortedEntries : sortedEntries.map((entry) => links.targets.get(entry.name) ?? entry), [sortedEntries, links.targets]);
  const openEntry = async (entry, path = joinPath(cwd, entry.name)) => {
    if (!ready || dirnameOf(path) !== cwd) return;
    const resolved = entry.linkTargetPending ? await links.resolve(entry) : entry;
    if (!resolved) return;
    if (resolved.error) {
      setError(resolved.error.message ?? String(resolved.error));
      return;
    }
    if (resolved.isDirectory) {
      if (scrollRef.current?.contains(document.activeElement)) scrollRef.current.focus({ preventScroll: true });
      void navigate(path, { verified: true, link: (resolved.mode & 0o170000) === 0o120000 });
    }
    else void download(resolved);
  };
  const restoredScroll = useRef(null);
  useLayoutEffect(() => {
    if (entries === null || !scrollRequest || scrollRequest.path !== cwd || restoredScroll.current === scrollRequest) return;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRequest.top;
    restoredScroll.current = scrollRequest;
  }, [cwd, entries, scrollRequest]);
  const isFavorite = favorites.includes(cwd);

  const chooseFiles = () => { if (ready) fileInputRef.current?.click(); };
  const chooseFolder = () => { if (ready) dirInputRef.current?.click(); };
  const closeRowMenu = () => setRowMenu(null);
  const openRowMenu = (event, entry) => {
    rowMenuAnchor.current = event.currentTarget;
    setSelected(entry);
    // Capture the listing metadata before the menu or confirmation can outlive
    // this directory. A link to a directory has isDirectory=true for navigation.
    const target = {
      entry,
      connectionId,
      path: joinPath(cwd, entry.name),
      entryKind: UNLINK_KINDS[entry.mode & 0o170000],
      signal: menuLifetime.current
    };
    setRowMenu(target);
    if (entry.linkTargetPending) void links.resolve(entry).then((result) => {
      if (!result || target.signal.aborted) return;
      setRowMenu((current) => current === target
        ? (result.error ? { ...target, linkError: result.error.message ?? String(result.error) } : { ...target, entry: result })
        : current);
    });
  };
  const copyPath = async (path) => {
    if (await copy(path, t(`已复制：${path}`))) return;
    // Nothing is selectable in the listing, so the note carries the path the
    // operator can still copy by hand.
    setError(t(`无法复制到剪贴板，请手动复制：${path}`));
  };
  const startRename = (entry) => {
    setSelected(entry);
    setRenameTo(entry.name);
    setRenaming(true);
  };
  const closeRename = () => setRenaming(false);

  if (scpReason !== null) {
    return (
      <ScpPane
        busy={busy}
        error={error}
        scpReason={scpReason}
        retrySftp={() => { if (!busy) void retrySftp(); }}
        onDismissError={() => setError(null)}
        uploadFile={scpUploadFile}
        uploadPath={scpUploadPath}
        downloadPath={scpDownloadPath}
        onUploadFileChange={setScpUploadFile}
        onUploadPathChange={setScpUploadPath}
        onDownloadPathChange={setScpDownloadPath}
        onUpload={scpUpload}
        onDownload={scpDownload}
      />
    );
  }

  return (
    <div className="sp-files">
      <FileToolbar
        cwd={cwd}
        ready={ready}
        busy={busy}
        favorites={favorites}
        favoritesStorageKey={favoritesStorageKey}
        isFavorite={isFavorite}
        onGoUp={goUp}
        onNavigate={navigate}
        onUnpin={unpin}
        onPinCurrent={pinCurrent}
        canResumeDownloads={canResumeDownloads}
        moreOpen={moreOpen}
        onMoreOpenChange={setMoreOpen}
        persistDownloads={persistDownloads}
        onTogglePersistDownloads={() => setPersistDownloads(!persistDownloads)}
        uploading={uploading}
        onChooseFiles={chooseFiles}
        onChooseFolder={chooseFolder}
        onCreateDirectory={() => setCreating(true)}
        refreshing={pending}
        updating={pending && entries !== null && connection?.connected !== false}
        offline={connection?.connected === false}
        onRefresh={refresh}
        searchOpen={searchOpen}
        onToggleSearch={() => setSearchOpen(!searchOpen)}
        filter={filter}
        onFilterChange={setFilter}
        fileInputRef={fileInputRef}
        dirInputRef={dirInputRef}
        onUpload={(files) => { if (ready) void upload(files); }}
      />

      {connection?.connected === false && <ErrorNote>{t("SSH 连接已断开，正在等待重连。")}</ErrorNote>}
      {warning !== null && (
        <ErrorNote>{t("更新失败，正在显示上次读取的内容。")} {warning}{!ready && <> {t("目录内容已变更，刷新后可继续操作。")}</>}</ErrorNote>
      )}

      {error !== null && (
        <ErrorNote action={<IconButton icon="close-outline" size="sm" label={t("关闭")} onClick={() => setError(null)} />}>
          {error}
        </ErrorNote>
      )}

      {searchOpen && (
        <FileSearchPanel
          searchState={searchState}
          query={searchQuery}
          onQueryChange={setSearchQuery}
          onSearch={runSearch}
          onCancel={cancelSearch}
          onClose={() => setSearchOpen(false)}
          onOpenPath={navigate}
        />
      )}

      <TransferTasks
        agentTasks={agentTasks}
        canDiscardAgentTasks={typeof api.sftpTransferDiscard === "function"}
        onCancelAgentTask={cancelAgentTask}
        onDiscardAgentTask={discardAgentTask}
        tasks={tasks}
        onCancelTask={cancelTask}
        onClearFinished={clearFinished}
        checkpoints={checkpoints}
        onResumeCheckpoint={resumeCheckpoint}
        onDiscardCheckpoint={discardCheckpoint}
      />

      <div
        className="sp-filelist sp-scroll sp-files__list"
        ref={scrollRef}
        tabIndex={-1}
        aria-label={t("远程文件列表")}
        role="region"
        onClickCapture={(event) => {
          if (event.detail === 0 && event.target.closest(".sp-files__primary")) {
            const row = event.target.closest(".sp-files__row");
            if (row?.dataset.dir === "true" || row?.classList.contains("sp-file--up")) event.currentTarget.focus({ preventScroll: true });
          }
        }}
        onScroll={(event) => saveScroll(event.currentTarget.scrollTop)}
        onDragOver={(event) => {
          if (!ready) return;
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          const files = [...(event.dataTransfer?.files ?? [])];
          if (ready && files.length > 0) void upload(files);
        }}
      >
        {dragActive && ready && <div className="sp-files__drop">{t(`松开鼠标：上传到 ${cwd}`)}</div>}
        <FileList
          connectionId={connectionId}
          offline={connection?.connected === false}
          cwd={cwd}
          entries={entries}
          sortedEntries={displayEntries}
          scrollRef={scrollRef}
          ready={ready}
          listError={listError}
          selected={selected}
          onGoUp={goUp}
          onOpenEntry={openEntry}
          onDownload={(entry) => { if (ready) void download(entry); }}
          onSelect={setSelected}
          onRowMenu={(event, entry) => { if (ready) openRowMenu(event, entry); }}
          onRetryList={refresh}
          onChooseFiles={chooseFiles}
          onClearFilter={() => setFilter("")}
        />
      </div>

      <FileRowMenu
        target={ready && rowMenu?.connectionId === connectionId ? rowMenu : null}
        anchorRef={rowMenuAnchor}
        busy={busy}
        onCd={onCd}
        onEnterDirectory={openEntry}
        onDownload={download}
        onCopyPath={copyPath}
        openEditor={openEditor}
        onRename={startRename}
        onDelete={doDelete}
        onClose={closeRowMenu}
      />

      <CreateDirectoryDialog
        open={creating}
        path={cwd}
        busy={busy}
        name={newName}
        onNameChange={setNewName}
        onClose={() => setCreating(false)}
        onSubmit={doCreate}
      />

      <RenameDialog
        open={renaming && selected !== null}
        cwd={cwd}
        selected={selected}
        busy={busy}
        name={renameTo}
        onNameChange={setRenameTo}
        onClose={closeRename}
        onSubmit={doRename}
      />

      {editing !== null && (
        <FileEditorPane
          editing={editing}
          changes={changes}
          previewChanges={previewChanges}
          editorBusy={editorBusy}
          disconnected={connection?.connected === false}
          saveError={saveError}
          closeEditor={closeEditor}
          onTogglePreview={togglePreview}
          onSave={saveEditor}
          onChangeText={setText}
        />
      )}

      <UploadConflictDialog
        conflict={uploadConflict}
        applyAll={conflictApplyAll}
        onApplyAllChange={setConflictApplyAll}
      />
    </div>
  );
}
