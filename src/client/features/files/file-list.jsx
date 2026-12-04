/** The loading, failure and empty states, and the navigable file rows. */
import * as React from "react";
import { Button, EmptyState, ErrorNote, Icon, IconButton, Spinner } from "../../ui/kit.jsx";
import { formatBytes, formatWhen } from "../../core/format.js";
import { modeString } from "./entries.js";
import { FILE_ROW_WINDOW_THRESHOLD, fileRowKeyboardTarget, fileRowWindow, scrollTopForFileRow } from "./virtual-file-rows.js";
import { t } from "../../../i18n/core.js";

const { useId, useLayoutEffect, useMemo, useRef, useState } = React;
// Keep in step with .sp-file before layout can measure the real row.
const initialRowHeight = 28;
const UP = Symbol("parent directory");

export function FileList({
  connectionId, cwd, entries, sortedEntries, listError, selected, scrollRef, ready = true, offline = false,
  onGoUp, onOpenEntry, onDownload, onSelect, onRowMenu, onRetryList, onChooseFiles, onClearFilter
}) {
  if (listError !== null) {
    return (
      <div className="sp-files__center">
        <ErrorNote action={<Button variant="secondary" size="sm" icon="refresh-outline" onClick={onRetryList}>{t("重试")}</Button>}>
          {listError}
        </ErrorNote>
      </div>
    );
  }
  if (offline && (entries === null || listError !== null)) return null;
  if (entries === null) {
    return connectionId ? (
      <div className="sp-files__center">
        <Spinner label={t("加载中…")} />
        <span className="sp-quiet">{t("加载中…")}</span>
      </div>
    ) : (
      <EmptyState icon="folder-open-outline" title={t("请连接服务器")} text={t("连接服务器后即可浏览远端文件。")} />
    );
  }
  return (
    <>
      <FileRows
        key={JSON.stringify([connectionId, cwd])}
        hasParent={Boolean(cwd) && cwd !== "/"}
        entries={sortedEntries}
        selected={selected}
        ready={ready}
        offline={offline}
        scrollRef={scrollRef}
        onGoUp={onGoUp}
        onOpenEntry={onOpenEntry}
        onDownload={onDownload}
        onSelect={onSelect}
        onRowMenu={onRowMenu}
      />
      {entries.length === 0 ? (
        <EmptyState
          icon="folder-open-outline"
          title={t("空目录")}
          text={t("把文件拖到这里，或点下面的上传按钮。")}
          action={<Button variant="secondary" size="sm" icon="upload-outline" disabled={!ready} onClick={onChooseFiles}>{t("上传")}</Button>}
        />
      ) : sortedEntries.length === 0 && (
        <EmptyState
          icon="search-outline"
          title={t("没有匹配的文件")}
          text={t("换个关键词，或清除过滤。")}
          action={<Button variant="secondary" size="sm" onClick={onClearFilter}>{t("清除过滤")}</Button>}
        />
      )}
    </>
  );
}

function FileRows({ hasParent, entries, selected, ready, offline, scrollRef, onGoUp, onOpenEntry, onDownload, onSelect, onRowMenu }) {
  const parentRows = hasParent ? 1 : 0;
  const count = entries.length + parentRows;
  const virtual = Boolean(scrollRef) && count > FILE_ROW_WINDOW_THRESHOLD;
  const metaId = useId();
  const listRef = useRef(null);
  const measureRef = useRef(null);
  const pendingFocus = useRef(null);
  const [focused, setFocused] = useState(null);
  const [viewport, setViewport] = useState({ row: initialRowHeight, height: 0, top: 0, offset: 0 });

  // The overflow element also handles pane-level scroll restoration. Read its
  // actual scroll position; never reset it here except to reveal a keyboard target.
  useLayoutEffect(() => {
    if (!virtual) return;
    const list = listRef.current;
    const probe = measureRef.current;
    // On initial mount, a parent host ref can be attached after this layout effect.
    const port = scrollRef.current ?? list.parentElement;
    const win = port.ownerDocument.defaultView;
    const read = () => {
      const rect = list.getBoundingClientRect();
      const next = {
        row: probe.getBoundingClientRect().height || initialRowHeight,
        height: port.clientHeight,
        top: port.scrollTop,
        offset: Math.max(0, rect.top - port.getBoundingClientRect().top - port.clientTop + port.scrollTop)
      };
      setViewport((prev) => (prev.row === next.row && prev.height === next.height &&
        prev.top === next.top && prev.offset === next.offset ? prev : next));
    };
    const readScroll = () => {
      const top = port.scrollTop;
      setViewport((prev) => prev.top === top ? prev : { ...prev, top });
    };
    read();
    port.addEventListener("scroll", readScroll, { passive: true });
    const observer = win.ResizeObserver ? new win.ResizeObserver(read) : null;
    observer?.observe(port);
    observer?.observe(probe);
    if (!observer) win.addEventListener("resize", read);
    return () => {
      port.removeEventListener("scroll", readScroll);
      observer?.disconnect();
      if (!observer) win.removeEventListener("resize", read);
    };
  }, [virtual, scrollRef]);

  const { row, height, top, offset } = viewport;
  const range = virtual ? fileRowWindow(count, row, height, top, offset) : null;
  const held = useMemo(() => {
    if (focused === null) return -1;
    if (focused === UP) return hasParent ? 0 : -1;
    const index = entries.findIndex((entry) => entry.name === focused);
    return index < 0 ? -1 : index + parentRows;
  }, [entries, focused, hasParent, parentRows]);
  const firstTab = range ? (held >= 0 ? held : range.firstVisible) : null;
  const selectedName = selected?.name;
  const selectedIndex = useMemo(() => {
    if (!virtual || selectedName === undefined) return -1;
    const index = entries.findIndex((entry) => entry.name === selectedName);
    return index < 0 ? -1 : index + parentRows;
  }, [entries, parentRows, selectedName, virtual]);
  // Scrolling must not remove focused controls or disconnect the selected
  // entry’s menu anchor while a portalled menu temporarily owns focus.
  const pinned = range ? [...new Set([held, selectedIndex])].filter((index) => index >= 0).sort((a, b) => a - b) : [];
  const indices = pinned.filter((index) => index < range.start);
  for (let i = range?.start ?? 0; i < (range?.end ?? count); i += 1) indices.push(i);
  indices.push(...pinned.filter((index) => index >= range.end));

  useLayoutEffect(() => {
    if (pendingFocus.current === null) return;
    const button = listRef.current?.querySelector(`[data-file-primary="${pendingFocus.current}"]`);
    pendingFocus.current = null;
    button?.focus({ preventScroll: virtual && height > 0 });
  });

  function focusByKey(event, index) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const port = scrollRef?.current ?? listRef.current?.parentElement;
    const page = Math.max(1, Math.floor((port?.clientHeight ?? height) / row));
    const next = fileRowKeyboardTarget(event.key, index, count, page);
    if (next === null) return;
    event.preventDefault();
    if (virtual && port && height > 0) {
      port.scrollTop = scrollTopForFileRow(next, row, height, port.scrollTop, offset);
      const top = port.scrollTop;
      setViewport((prev) => prev.top === top ? prev : { ...prev, top });
    }
    const button = listRef.current?.querySelector(`[data-file-primary="${next}"]`);
    if (button) button.focus({ preventScroll: virtual && height > 0 });
    else {
      pendingFocus.current = next;
      setFocused(next === 0 && hasParent ? UP : entries[next - parentRows].name);
    }
  }

  if (count === 0) return null;
  return (
    <div
      className={virtual ? "sp-files__rows sp-files__rows--virtual" : "sp-files__rows"}
      ref={listRef}
      role="list"
      aria-label={t("文件")}
      style={virtual ? { height: count * row } : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null);
      }}
    >
      {virtual && <div ref={measureRef} className="sp-file sp-files__measure" aria-hidden="true" />}
      {indices.map((index) => {
        const up = index === 0 && hasParent;
        const entry = up ? null : entries[index - parentRows];
        const name = up ? ".." : entry.name;
        const enabled = up ? !offline : ready;
        const isSelected = !up && selected?.name === name;
        const directory = entry?.isDirectory === true;
        const pendingLink = entry?.linkTargetPending === true;
        const symlink = pendingLink || (entry?.mode & 0o170000) === 0o120000;
        const opens = directory || pendingLink;
        const tabIndex = firstTab === null || firstTab === index ? 0 : -1;
        const activate = up ? onGoUp : () => {
          if (opens) onOpenEntry(entry);
          else void onDownload(entry);
        };
        const title = up ? t("上级目录") : !enabled ? name : `${name} · ${opens ? t("双击打开") : t("双击下载")}`;
        return (
          <div
            key={up ? "parent" : `entry:${name}`}
            className={`sp-file sp-files__row${up ? " sp-file--up" : ""}`}
            role="listitem"
            aria-posinset={virtual ? index + 1 : undefined}
            aria-setsize={virtual ? count : undefined}
            data-selected={isSelected ? "true" : "false"}
            data-dir={directory ? "true" : "false"}
            style={virtual ? { top: index * row } : undefined}
            title={title}
            onFocus={() => setFocused(up ? UP : name)}
            onKeyDown={(event) => focusByKey(event, index)}
            onClick={up || !enabled ? undefined : () => onSelect(entry)}
            onDoubleClick={up || !enabled ? undefined : activate}
          >
            <button
              className="sp-files__primary"
              type="button"
              tabIndex={tabIndex}
              data-file-primary={index}
              aria-label={up ? title : symlink ? `${name} · ${t("符号链接")}` : name}
              aria-describedby={up ? undefined : `${metaId}-${index}`}
              aria-current={isSelected ? "true" : undefined}
              aria-disabled={!enabled || undefined}
              onClick={(event) => {
                // Native keyboard and assistive-technology activation is a
                // detail=0 click. Pointer clicks still select; double-click opens.
                if (enabled && (up || event.detail === 0)) {
                  event.stopPropagation();
                  activate();
                }
              }}
            >
              <span className="sp-file__icon">
                <Icon name={up ? "chevron-up-outline" : directory ? "folder-open-outline" : "file"} size={14} />
                {symlink && <span className="sp-files__linkmark" aria-hidden="true">↗</span>}
              </span>
              <span className="sp-file__name">{name}</span>
              {!up && (
                <span className="sp-file__meta" id={`${metaId}-${index}`}>
                  <span>{directory || pendingLink ? "—" : formatBytes(entry.size)}</span>
                  <span>{entry.mtime > 0 ? formatWhen(entry.mtime) : "—"}</span>
                  <span className="sp-files__perm">{modeString(entry.mode)}</span>
                </span>
              )}
            </button>
            {!up && (
              <span
                className="sp-files__actions"
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                <IconButton
                  icon="ellipsis-outline"
                  size="sm"
                  tabIndex={tabIndex}
                  disabled={!enabled}
                  label={t(`更多操作：${name}`)}
                  onClick={(event) => onRowMenu(event, entry)}
                />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
