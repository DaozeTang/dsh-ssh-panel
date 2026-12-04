/**
 * The full-screen editor dialog: metadata line, before/after diff and the text
 * area.
 *
 * Presentational: the buffer, the byte policy and the close guard live in
 * hooks/useEditor.js. Every exit (Escape, the scrim, 关闭) routes through the
 * same closeEditor, so unsaved edits always get their prompt.
 */
import * as React from "react";
import { Button, Dialog, ErrorNote, TextArea } from "../../ui/kit.jsx";
import { formatBytes } from "../../core/format.js";
import { t } from "../../../i18n/core.js";

const { Fragment } = React;

export function FileEditorPane({ editing, changes, previewChanges, editorBusy, disconnected, saveError, closeEditor, onTogglePreview, onSave, onChangeText }) {
  return (
    <Dialog
      open
      onClose={closeEditor}
      title={t(`编辑：${editing.path}`)}
      description={
        `${formatBytes(editing.bytes)} · UTF-8${editing.replaced ? t(" · 含无法按 UTF-8 解码的字节（保存会按 UTF-8 重写）") : ""}${editing.text !== editing.original ? t(" · 已修改") : ""}`
      }
      width="full"
      footer={
        <Fragment>
          <Button variant="secondary" onClick={closeEditor}>{t("关闭")}</Button>
          <Button variant="secondary" icon="compare-split-outline" onClick={onTogglePreview}>
            {previewChanges ? t("返回编辑") : t("预览修改")}
          </Button>
          <Button
            variant="primary"
            icon="save-outline"
            busy={editorBusy}
            disabled={disconnected || editing.text === editing.original}
            onClick={onSave}
          >
            {editorBusy ? t("保存中…") : t("保存")}
          </Button>
        </Fragment>
      }
    >
      {disconnected && <ErrorNote>{t("SSH 连接已断开，正在等待重连。")}</ErrorNote>}
      {saveError !== null && <ErrorNote>{saveError}</ErrorNote>}
      <div className="sp-files__editor">
        {previewChanges && changes !== null ? (
          <div className="sp-files__diff">
            {[changes.left, changes.right].map((part, index) => (
              <div key={index === 0 ? "before" : "after"} className="sp-files__diffcol">
                <span className="sp-files__difflabel">{index === 0 ? t("修改前") : t("修改后")}</span>
                <pre className="sp-files__difftext">
                  {part.before}
                  {part.before !== "" ? "\n" : ""}
                  <span className={index === 0 ? "sp-files__removed" : "sp-files__added"}>{part.changed}</span>
                  {part.after !== "" ? "\n" : ""}
                  {part.after}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <TextArea
            className="sp-files__code"
            data-modal-autofocus=""
            value={editing.text}
            readOnly={editorBusy}
            onChange={(event) => onChangeText(event.target.value)}
            spellCheck={false}
          />
        )}
      </div>
    </Dialog>
  );
}
