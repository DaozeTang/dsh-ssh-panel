// Clipboard writing: the Clipboard API when the document is a secure,
// focused context, the hidden-textarea fallback when it is not, and an
// honest `false` when both paths refuse (the caller owns the wording).
import assert from "node:assert/strict";
import { writeClipboard } from "../../../src/client/ui/kit/clipboard.js";

// ── the Clipboard API is used when it exists ────────────────────────────────
{
  const written = [];
  const ok = await writeClipboard("SHA256:abc", {
    navigator: { clipboard: { writeText: async (text) => { written.push(text); } } },
    document: { body: {}, createElement: () => { throw new Error("fallback must not run"); } }
  });
  assert.equal(ok, true);
  assert.deepEqual(written, ["SHA256:abc"]);
}

// ── a missing Clipboard API (plain http on a LAN address) falls back ───────
{
  const calls = [];
  const text = "/srv/app/nginx.conf";
  const area = {
    value: "",
    style: {},
    setAttribute: () => calls.push("readonly"),
    select: () => calls.push("select"),
    setSelectionRange: (start, end) => calls.push(`range:${start}-${end}`),
    remove: () => calls.push("remove")
  };
  const ok = await writeClipboard(text, {
    navigator: {},
    document: {
      body: { appendChild: () => calls.push("append") },
      activeElement: { focus: () => calls.push("focus") },
      createElement: (tag) => { calls.push(tag); return area; },
      execCommand: (command) => { calls.push(command); return true; }
    }
  });
  assert.equal(ok, true, "the fallback reports success when execCommand copies");
  assert.equal(area.value, text, "the fallback carries the same text");
  assert.deepEqual(calls, ["textarea", "readonly", "append", "select", `range:0-${text.length}`, "copy", "remove", "focus"],
    "the textarea is selected, copied and removed, and focus goes back");
}

// ── a refused permission is retried through the fallback ─────────────────
{
  const calls = [];
  const ok = await writeClipboard("/etc/hosts", {
    navigator: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    document: {
      body: { appendChild: () => {} },
      createElement: () => ({
        style: {}, setAttribute: () => {}, select: () => {}, setSelectionRange: () => {}, remove: () => {}
      }),
      execCommand: () => { calls.push("copy"); return true; }
    }
  });
  assert.equal(ok, true, "a denied clipboard permission still copies through execCommand");
  assert.deepEqual(calls, ["copy"]);
}

// ── both paths refusing is reported, never thrown ────────────────────────
{
  assert.equal(await writeClipboard("x", { navigator: {}, document: undefined }), false);
  assert.equal(await writeClipboard("x", { navigator: {}, document: { body: {}, execCommand: () => false } }), false,
    "a document without createElement is refused instead of crashing");
  assert.equal(await writeClipboard("x", {
    navigator: {},
    document: {
      body: { appendChild: () => {} },
      createElement: () => ({ style: {}, setAttribute: () => {}, select: () => {}, setSelectionRange: () => {}, remove: () => {} }),
      execCommand: () => { throw new Error("not supported"); }
    }
  }), false, "an execCommand that throws reads as a failed copy");
}

console.log("clipboard: Clipboard API, textarea fallback and honest failure all passed");
