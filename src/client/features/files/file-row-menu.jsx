/**
 * The per-entry actions menu (⋯ on a row).
 *
 * Presentational: the anchor element, the open entry and the path it showed
 * when the menu opened live with the listing, the actions with the pane.
 */
import * as React from "react";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "../../ui/kit.jsx";
import { t } from "../../../i18n/core.js";
import { MAX_EDITABLE_BYTES } from "../../../shared/editor-limit.js";

export function FileRowMenu({
  target, anchorRef, busy, onCd, onEnterDirectory, onDownload, onCopyPath, openEditor, onRename, onDelete, onClose
}) {
  if (!target || target.signal.aborted) return null;
  const { entry, path } = target;
  return (
    <Menu open anchorRef={anchorRef} onClose={onClose} align="end">
      <MenuLabel><span className="sp-files__menuname">{entry.name}</span></MenuLabel>
      {entry.isDirectory && onCd !== undefined && (
        <MenuItem icon="terminal" disabled={busy} onSelect={() => { onClose(); onCd(path); }}>
          {t("在右侧终端 cd 到此目录")}
        </MenuItem>
      )}
      {entry.linkTargetPending && !target.linkError && <MenuLabel>{t("正在确认链接目标…")}</MenuLabel>}
      {entry.linkTargetPending && target.linkError && <MenuLabel>{t("无法确认链接目标")}: {target.linkError}</MenuLabel>}
      {(entry.isDirectory || entry.linkTargetPending) && (
        <MenuItem icon="folder-open-outline" onSelect={() => { onClose(); void onEnterDirectory(entry, path); }}>
          {entry.linkTargetPending ? t("打开符号链接") : t("进入此目录")}
        </MenuItem>
      )}
      {!entry.isDirectory && !entry.linkTargetPending && (
        <MenuItem icon="download-outline" disabled={busy} onSelect={() => { onClose(); void onDownload(entry); }}>
          {t("下载")}
        </MenuItem>
      )}
      {!entry.isDirectory && !entry.linkTargetPending && (
        <MenuItem icon="edit-outline" disabled={busy} onSelect={() => { onClose(); void openEditor(target); }}>
          {t(`在文本编辑器中打开（上限 ${MAX_EDITABLE_BYTES / 1024 / 1024} MiB）`)}
        </MenuItem>
      )}
      <MenuItem icon="copy-outline" disabled={path === null || path === undefined} onSelect={() => { onClose(); void onCopyPath(path); }}>
        {t("复制完整路径")}
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon="list-pen-outline" onSelect={() => { onClose(); onRename(entry); }}>
        {t("改名")}
      </MenuItem>
      <MenuItem icon="trash-outline" danger disabled={busy} onSelect={() => { onClose(); void onDelete(target); }}>
        {t("删除")}
      </MenuItem>
    </Menu>
  );
}
