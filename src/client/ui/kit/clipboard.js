/**
 * Put text on the clipboard from a user gesture.
 *
 * `navigator.clipboard.writeText` is the correct API and the default path:
 * it needs a secure context and a focused document, both of which the
 * workbench normally has. An install reached over plain http on a LAN address
 * has no `navigator.clipboard` at all, and a denied permission rejects the
 * same call — those are exactly the cases the hidden-textarea + execCommand
 * fallback (deprecated, but still the only option there) covers.
 *
 * Returns whether the text actually reached the clipboard. The caller owns the
 * wording of a failure: this module carries no user-facing copy.
 */
export async function writeClipboard(text, target = globalThis) {
  const value = text === undefined || text === null ? "" : String(text);
  try {
    if (target?.navigator?.clipboard?.writeText !== undefined) {
      await target.navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through: a refused permission is what the textarea exists for.
  }
  return copyWithTextarea(value, target?.document);
}

/**
 * The pre-Clipboard-API path. It needs the document to be focused, which is
 * true right after a click, and selecting the textarea replaces the page's
 * current selection, so the element that had focus takes it back afterwards.
 */
function copyWithTextarea(value, document) {
  if (!document?.body || typeof document.createElement !== "function" || typeof document.execCommand !== "function") {
    return false;
  }
  const previous = document.activeElement;
  const area = document.createElement("textarea");
  // Off-screen rather than display:none: a hidden element cannot be selected.
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  try {
    area.select();
    area.setSelectionRange(0, value.length);
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    area.remove();
    try {
      previous?.focus?.();
    } catch {
      // The previous element may be gone; the copy already happened or failed.
    }
  }
}
