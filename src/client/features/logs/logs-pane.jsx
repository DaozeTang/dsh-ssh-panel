/**
 * Recorded SSH sessions.
 *
 * A recording is a faithful byte log on the host; the viewer reads bounded
 * ranges and renders the *readable* text, so a huge session never reaches the
 * browser in full and never shows escape debris. Paging is append-only: "load
 * more" continues from the last offset instead of re-reading the file.
 *
 * Deletion is deliberately manual and per-record. Logs can contain anything that
 * ever appeared on a terminal, so there is no "clear all" without a selection,
 * and the one bulk action ("0 字节") only targets records that carry no data.
 */
import * as React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Checkbox, EmptyState, ErrorNote, Icon, IconButton, TextInput, confirmAction, cx } from "../../ui/kit.jsx";
import { readableLine, toReadableText } from "../../../shared/terminal-text.js";
import { classifyLogLine, segmentLogText } from "./log-highlight.js";
import { t } from "../../../i18n/core.js";
import { formatBytes, formatWhen } from "../../core/format.js";

const PAGE_BYTES = 48 * 1024;

/** Search hits reuse the body's line colouring so a match looks like its context. */
function hitClass(line) {
  const kind = classifyLogLine(line);
  if (kind === "error") return "sp-log-line--error";
  if (kind === "warning") return "sp-log-line--warn";
  return undefined;
}

export function LogsPane({ api }) {
  const [logs, setLogs] = useState(null);
  const [enabled, setEnabled] = useState(true);
  const [selected, setSelected] = useState(null);
  const [content, setContent] = useState("");
  const [nextOffset, setNextOffset] = useState(0);
  const [eof, setEof] = useState(true);
  const [size, setSize] = useState(0);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState(null);
  const [action, setAction] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [detailError, setDetailError] = useState(null);
  const [listError, setListError] = useState(null);
  const busy = action !== null || deleting;
  const error = detailError ?? listError;
  const [selection, setSelection] = useState(() => new Set());
  const detailRequest = useRef(0);
  const listRequest = useRef(0);
  const selectedId = useRef(null);
  const lifetime = useRef(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      detailRequest.current++;
      listRequest.current++;
    };
  }, []);
  const rootRef = useRef(null);
  const bodyRef = useRef(null);
  // Below this width the list and the reader cannot share one row: the
  // sidebar would give each ~180px. Swap to a master/detail view instead.
  const [narrow, setNarrow] = useState(false);
  const segments = useMemo(() => segmentLogText(content), [content]);

  useEffect(() => {
    const node = rootRef.current;
    if (node === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? 0;
      setNarrow(width < 620);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const selectLog = (log) => {
    detailRequest.current++;
    selectedId.current = log?.sessionId ?? null;
    setSelected(log);
    setContent("");
    setSize(0);
    setNextOffset(0);
    setEof(true);
    setQuery("");
    setHits(null);
    setDetailError(null);
    setAction(null);
  };

  const refresh = async () => {
    const request = ++listRequest.current;
    setListError(null);
    try {
      const value = await api.sessionLogList();
      if (request !== listRequest.current) return;
      const next = Array.isArray(value.logs) ? value.logs : [];
      setEnabled(value.enabled !== false);
      setLogs(next);
      if (selectedId.current !== null && !next.some((log) => log.sessionId === selectedId.current)) selectLog(null);
    } catch (cause) {
      if (request !== listRequest.current) return;
      setListError(cause?.message ?? String(cause));
      setLogs((previous) => previous ?? []);
    }
  };

  useEffect(() => { void refresh(); }, []);

  const startDetail = (kind) => {
    setDetailError(null);
    setAction(kind);
    return ++detailRequest.current;
  };

  const openLog = async (log, { offset = 0, append = false } = {}) => {
    if (!append) selectLog(log);
    const request = startDetail("read");
    try {
      const value = await api.sessionLogRead(log.sessionId, offset, PAGE_BYTES);
      if (request !== detailRequest.current) return;
      setSize(value.size);
      setNextOffset(value.nextOffset);
      setEof(value.eof);
      const readable = toReadableText(value.data);
      setContent((previous) => (append ? previous + readable : readable));
      if (!append && bodyRef.current !== null) bodyRef.current.scrollTop = 0;
    } catch (cause) {
      if (request === detailRequest.current) setDetailError(cause?.message ?? String(cause));
    } finally {
      if (request === detailRequest.current) setAction(null);
    }
  };

  const search = async () => {
    if (selected === null || query.trim() === "" || busy) return;
    const request = startDetail("search");
    try {
      const value = await api.sessionLogSearch(selected.sessionId, query.trim(), 200);
      if (request !== detailRequest.current) return;
      setHits(Array.isArray(value.hits) ? value.hits.map((hit) => ({ ...hit, line: readableLine(hit.line) })) : []);
    } catch (cause) {
      if (request === detailRequest.current) setDetailError(cause?.message ?? String(cause));
    } finally {
      if (request === detailRequest.current) setAction(null);
    }
  };

  const download = async () => {
    if (selected === null) return;
    const request = startDetail("download");
    try {
      let offset = 0;
      let text = "";
      for (;;) {
        const value = await api.sessionLogRead(selected.sessionId, offset, 1024 * 1024);
        if (request !== detailRequest.current) return;
        text += value.data;
        offset = value.nextOffset;
        if (value.eof || offset <= value.startOffset) break;
      }
      const where = [selected.name, selected.host].filter(Boolean).join("-") || "session";
      const blob = new Blob([toReadableText(text)], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `ssh-panel-session-${where}-${selected.sessionId}.log`;
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Safari cancels the download if the blob URL dies in the same task.
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (cause) {
      if (request === detailRequest.current) setDetailError(cause?.message ?? String(cause));
    } finally {
      if (request === detailRequest.current) setAction(null);
    }
  };

  const deleteLogs = async (ids, message) => {
    const { signal } = lifetime.current;
    const confirmed = await confirmAction({ message, confirmLabel: t("删除"), danger: true, signal });
    if (!confirmed || signal.aborted) return;
    setDeleting(true);
    const removed = new Set();
    let failure = null;
    try {
      for (const id of ids) {
        try {
          await api.sessionLogDelete(id);
          removed.add(id);
          if (!signal.aborted && selectedId.current === id) selectLog(null);
        } catch (cause) {
          failure ??= cause;
        }
      }
      if (signal.aborted) return;
      setSelection((previous) => new Set([...previous].filter((id) => !removed.has(id))));
      setLogs((previous) => previous?.filter((log) => !removed.has(log.sessionId)) ?? []);
      await refresh();
      if (!signal.aborted && failure !== null) setListError(failure?.message ?? String(failure));
    } finally {
      if (!signal.aborted) setDeleting(false);
    }
  };

  const forget = (log) => deleteLogs([log.sessionId], t(`删除会话日志 ${log.sessionId}？此操作不可恢复。`));
  const deleteSelected = () => {
    const ids = (logs ?? []).map((log) => log.sessionId).filter((id) => selection.has(id));
    if (ids.length > 0) return deleteLogs(ids, t(`删除所选 ${ids.length} 条会话日志？此操作不可恢复。`));
  };
  const pruneEmpty = () => {
    const empty = (logs ?? []).filter((log) => log.bytes === 0);
    if (empty.length > 0) return deleteLogs(empty.map((log) => log.sessionId), t(`删除 ${empty.length} 条 0 字节的会话日志？`));
  };

  const allSelected = (logs?.length ?? 0) > 0 && (logs ?? []).every((log) => selection.has(log.sessionId));
  const toggleSelect = (sessionId) => setSelection((previous) => {
    const next = new Set(previous);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    return next;
  });

  const closeDetail = () => selectLog(null);
  const listVisible = selected === null || !narrow;
  const selectionActive = selection.size > 0;

  return (
    <div ref={rootRef} className="sp-pane sp-pad" style={{ gap: 12 }}>
      <div className="sp-pane__head">
        <div className="sp-pane__heading">
          <div className="sp-title">{t("会话日志")}</div>
          <div className="sp-quiet">
            {enabled ? t("只保存在本机，按会话分文件；查看时按块读取，不会整段载入。") : t("宿主未启用会话日志记录。")}
          </div>
        </div>
        <div className="sp-pane__actions">
          {(logs?.length ?? 0) > 0 && (
            <Checkbox
              checked={allSelected}
              label={t("全选")}
              onChange={() => setSelection(allSelected ? new Set() : new Set((logs ?? []).map((log) => log.sessionId)))}
            />
          )}
          {selectionActive && (
            <Button variant="danger" size="sm" icon="trash-outline" onClick={deleteSelected} disabled={busy}>
              {t(`删除 ${selection.size} 条`)}
            </Button>
          )}
          {(logs ?? []).some((log) => log.bytes === 0) && (
            <Button variant="ghost" size="sm" onClick={pruneEmpty} disabled={busy}>{t("清除空记录")}</Button>
          )}
          <IconButton icon="refresh-outline" label={t("刷新")} onClick={() => void refresh()} disabled={busy} />
        </div>
      </div>

      {error !== null && <ErrorNote>{error}</ErrorNote>}

      {logs === null ? (
        <div className="sp-inline sp-quiet" style={{ padding: 12 }}><span className="sp-spinner" />{t("加载中…")}</div>
      ) : logs.length === 0 ? (
        <EmptyState icon="archive-outline" title={t("还没有会话日志")} text={t("用终端操作服务器后，记录会自动出现在这里。")} />
      ) : (
        <div className="sp-body" style={{ gap: 12, minHeight: 0 }}>
          {listVisible && (
            <div
              className="sp-scroll sp-stack sp-stack--tight"
              style={narrow || selected === null
                ? { flex: 1, minHeight: 0, overflowY: "auto" }
                : { width: 260, flex: "none", overflowY: "auto" }}
            >
              {logs.map((log) => (
                <div
                  key={log.sessionId}
                  className={cx("sp-row sp-row--interactive", selected?.sessionId === log.sessionId && "sp-row--selected")}
                  style={{ border: "1px solid var(--sp-border-faint)" }}
                  role="button"
                  tabIndex={0}
                  onClick={() => void openLog(log)}
                  onKeyDown={(event) => {
                    // Ignore keys bubbling from the checkbox/delete controls.
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void openLog(log);
                    }
                  }}
                >
                  <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                    <Checkbox
                      checked={selection.has(log.sessionId)}
                      ariaLabel={t("选择这条日志")}
                      onChange={() => toggleSelect(log.sessionId)}
                    />
                  </span>
                  <div className="sp-row__main">
                    <div className="sp-row__title">
                      <span className="sp-truncate">{log.name || log.profileName || log.host || log.sessionId}</span>
                    </div>
                    <div className="sp-row__meta">
                      <span className="sp-mono">{formatBytes(log.bytes)}</span>
                      <span>·</span>
                      <span>{formatWhen(log.startedAt)}</span>
                    </div>
                  </div>
                  <div className="sp-row__actions">
                    <IconButton icon="trash-outline" label={t("删除")} size="sm" danger disabled={deleting} onClick={(event) => { event.stopPropagation(); void forget(log); }} />
                  </div>
                </div>
              ))}
            </div>
          )}

          {selected !== null && (
            <div className="sp-pane" style={{ flex: 1, minWidth: 0, border: "1px solid var(--sp-border-faint)", borderRadius: 8 }}>
              <div className="sp-inline" style={{ padding: "8px 10px", borderBottom: "1px solid var(--sp-border-faint)" }}>
                {narrow && (
                  <IconButton icon="chevron-left-outline" size="sm" label={t("返回日志列表")} onClick={closeDetail} />
                )}
                <Icon name="archive-outline" size={14} />
                <span className="sp-strong sp-truncate">{selected.name || selected.host || selected.sessionId}</span>
                <Badge mono>{formatBytes(size)}</Badge>
                <span className="sp-spacer" />
                <IconButton icon="download-outline" label={t("下载为文本")} size="sm" onClick={() => void download()} disabled={busy} />
                <IconButton icon="close-outline" label={t("关闭日志")} size="sm" onClick={closeDetail} />
              </div>

              <div className="sp-inline" style={{ padding: "6px 10px", borderBottom: "1px solid var(--sp-border-faint)" }}>
                <TextInput
                  size="sm"
                  value={query}
                  onChange={(event) => {
                    if (action === "search") {
                      detailRequest.current++;
                      setAction(null);
                    }
                    setDetailError(null);
                    setHits(null);
                    setQuery(event.target.value);
                  }}
                  onKeyDown={(event) => { if (event.key === "Enter") void search(); }}
                  placeholder={t("在日志里搜索")}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <IconButton icon="search-outline" label={t("搜索")} size="sm" onClick={() => void search()} disabled={busy} />
              </div>

              {hits !== null && (
                <div className="sp-scroll" style={{ maxHeight: 140, overflow: "auto", padding: "6px 10px", borderBottom: "1px solid var(--sp-border-faint)" }}>
                  <div className="sp-quiet">{t(`${hits.length} 处匹配`)}</div>
                  {hits.slice(0, 40).map((hit, index) => (
                    <div
                      key={index}
                      className={cx("sp-mono sp-truncate", hitClass(hit.line))}
                      title={t(`字节偏移 ${hit.offset}`)}
                    >
                      <span className="sp-quiet sp-numeric">{index + 1}</span> {hit.line}
                    </div>
                  ))}
                </div>
              )}

              {/* The reader is the pane's slack-height element, so it must be the
                  scroll container itself: without overflow the text spills under
                  the footer and the shell clips it, leaving the tail unreachable. */}
              <div
                ref={bodyRef}
                className="sp-scroll sp-mono"
                style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 10, whiteSpace: "pre-wrap", wordBreak: "break-word", lineHeight: 1.65 }}
              >
                {segments.length === 0
                  ? <span className="sp-quiet">{action === "read" ? t("加载中…") : t("这条记录是空的。")}</span>
                  : segments.map((segment, index) => (
                      <span key={index} className={segment.kind === "error" ? "sp-log-line--error" : segment.kind === "warning" ? "sp-log-line--warn" : undefined}>
                        {segment.text}
                      </span>
                    ))}
              </div>

              {!eof && (
                <div className="sp-inline" style={{ padding: 8, borderTop: "1px solid var(--sp-border-faint)" }}>
                  <span className="sp-quiet">{t(`已读取 ${formatBytes(nextOffset)} / ${formatBytes(size)}`)}</span>
                  <span className="sp-spacer" />
                  <Button variant="secondary" size="sm" busy={busy} onClick={() => void openLog(selected, { offset: nextOffset, append: true })}>
                    {t("继续加载")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
