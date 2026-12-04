// Fixed-height list math. The caller measures the row and the real scrollport.
export const FILE_ROW_WINDOW_THRESHOLD = 200;
export const FILE_ROW_OVERSCAN = 8;

export function fileRowWindow(count, rowHeight, viewportHeight, scrollTop, offset = 0) {
  if (count === 0) return { start: 0, end: 0, firstVisible: 0, lastVisible: 0 };
  const top = scrollTop - offset;
  const firstVisible = Math.min(count - 1, Math.max(0, Math.floor(top / rowHeight)));
  const lastVisible = Math.min(count, Math.max(firstVisible + 1, Math.ceil((top + viewportHeight) / rowHeight)));
  return {
    start: Math.max(0, firstVisible - FILE_ROW_OVERSCAN),
    end: Math.min(count, lastVisible + FILE_ROW_OVERSCAN),
    firstVisible,
    lastVisible
  };
}

export function fileRowKeyboardTarget(key, index, count, rowsPerPage) {
  const clamp = (next) => Math.min(count - 1, Math.max(0, next));
  switch (key) {
    case "ArrowDown": return clamp(index + 1);
    case "ArrowUp": return clamp(index - 1);
    case "PageDown": return clamp(index + rowsPerPage);
    case "PageUp": return clamp(index - rowsPerPage);
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

export function scrollTopForFileRow(index, rowHeight, viewportHeight, scrollTop, offset = 0) {
  const top = offset + index * rowHeight;
  const bottom = top + rowHeight;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewportHeight) return bottom - viewportHeight;
  return scrollTop;
}
