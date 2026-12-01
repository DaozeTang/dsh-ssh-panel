import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { t } from "../../../i18n/core.js";
import { Button, Select } from "../../ui/kit.jsx";

export function TerminalPicker({ terminal, onSelect }) {
  const seen = useRef(null);
  const [newId, setNewId] = useState(null);
  useEffect(() => {
    const ids = new Set(terminal.owned.map((entry) => entry.sessionId));
    if (seen.current) {
      const added = terminal.owned.filter((entry) => !seen.current.has(entry.sessionId)).at(-1);
      if (added) setNewId(added.sessionId);
    }
    seen.current = ids;
  }, [terminal.owned]);

  const showNew = newId !== null && newId !== terminal.sessionId && terminal.owned.some((entry) => entry.sessionId === newId);
  if (terminal.owned.length < 2) return null;
  const options = terminal.owned.map((entry) => {
    const id = entry.sessionId.slice(0, 8);
    const label = entry.openedBy === "agent" ? t(`Agent 打开的终端 · ${id}`) : t(`面板打开的终端 · ${id}`);
    return { value: entry.sessionId, label };
  });
  const select = (id) => {
    setNewId(null);
    onSelect(id);
  };
  return (
    <div className="sp-terminal-picker">
      <Select aria-label={t("选择终端")} options={options} value={terminal.sessionId} onChange={(event) => select(event.target.value)} />
      <span aria-live="polite">
        {showNew && <Button size="sm" variant="ghost" onClick={() => select(newId)}>{t("查看新终端")}</Button>}
      </span>
    </div>
  );
}
