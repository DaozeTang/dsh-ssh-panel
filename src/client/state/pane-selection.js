/**
 * Which servers each Sidebar pane shows. A split pane is a sibling React tree
 * over one shared host-side connection list, so this cannot be React state:
 * the dock kit renders a single-pane root as a `<TabPanel>` and a split root as
 * a `<div>`, so splitting swaps the element type at the root and REMOUNTS the
 * body. Per-instance state is lost there (the pane's server tabs vanished) and a
 * per-instance random pane id leaks a reference, which suppressed the final
 * disconnect.
 *
 * A view is therefore identified by the host's own tab id, which survives that
 * remount and disappears exactly when the tab does, and every view's state
 * lives in this module-level store. Reference counting answers one question:
 * after this view drops a connection, does any other view still show it?
 */

/**
 * Fallback view id for a degenerate host that registers the tab type without
 * handing the body a `useTabInfo`: one view for the whole page lifetime.
 */
export const DEFAULT_VIEW_ID = "default";

/** The pane's selection over its own visible connections. */
export function resolvePaneActiveConnection(connections, preferredConnectionId) {
  if (connections.some((connection) => connection.connectionId === preferredConnectionId)) return preferredConnectionId;
  return connections[0]?.connectionId ?? null;
}

/** Hide unavailable transports while retaining their pane membership for recovery. */
export function visiblePaneConnections(connections, connectionIds) {
  return connections.filter((connection) => connection.connected !== false && connectionIds.includes(connection.connectionId));
}

/**
 * A view with no recorded state yet: a freshly split pane shows nothing. The
 * frozen sentinel is returned unchanged for every unknown view so a pane can
 * read it through `useSyncExternalStore` without looping.
 */
const NO_VIEW = Object.freeze({ connectionIds: [], activeConnectionId: null });

/** DSH session id → its Sidebar views, including panes temporarily unmounted by a split. */
const viewsByOwner = new Map();
const listeners = new Set();

function emit() {
  for (const listener of listeners) listener();
}

/** Subscribe a pane's render to any view change. */
export function subscribePaneSessions(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * This view's visible connections and selection, or the empty view. The object
 * identity is the render snapshot: unchanged for an unchanged view (so a pane
 * reading it through `useSyncExternalStore` never loops) and replaced on every
 * real change.
 */
export function viewSession(viewId, sessionId) {
  return viewsByOwner.get(sessionId)?.get(viewId) ?? NO_VIEW;
}

function setView(viewId, view, sessionId) {
  let views = viewsByOwner.get(sessionId);
  if (!views) {
    views = new Map();
    viewsByOwner.set(sessionId, views);
  }
  views.set(viewId, view);
  emit();
}

export function anyViewShowsConnections(sessionId) {
  for (const view of viewsByOwner.get(sessionId)?.values() ?? []) {
    if (view.connectionIds.length > 0) return true;
  }
  return false;
}

/** Show `connectionId` in this view and select it. */
export function openInView(viewId, connectionId, sessionId) {
  const view = viewSession(viewId, sessionId);
  if (view.connectionIds.includes(connectionId)) {
    selectInView(viewId, connectionId, sessionId);
    return;
  }
  setView(viewId, { ...view, connectionIds: [...view.connectionIds, connectionId], activeConnectionId: connectionId }, sessionId);
}

/** A Sidebar remount keeps each pane’s explicit PTY choice alongside its open servers. */
export function selectTerminalInView(viewId, connectionId, terminalId, sessionId) {
  const view = viewSession(viewId, sessionId);
  if (!view.connectionIds.includes(connectionId) || view.terminalIds?.get(connectionId) === terminalId) return;
  const terminalIds = new Map(view.terminalIds);
  terminalIds.set(connectionId, terminalId);
  setView(viewId, { ...view, terminalIds }, sessionId);
}

function remainingView(view, connectionIds, activeConnectionId) {
  const next = { connectionIds, activeConnectionId };
  if (view.terminalIds) {
    next.terminalIds = new Map([...view.terminalIds].filter(([id]) => connectionIds.includes(id)));
  }
  return next;
}

/** Select an already-visible connection without changing the visible set. */
export function selectInView(viewId, connectionId, sessionId) {
  const view = viewSession(viewId, sessionId);
  if (view.activeConnectionId === connectionId) return;
  setView(viewId, { ...view, activeConnectionId: connectionId }, sessionId);
}

/**
 * Hide one server tab from this view.
 * @returns true when no view shows that connection any more, so its host
 * session can be disconnected; false while another pane still shows it.
 */
export function closeInView(viewId, connectionId, sessionId) {
  const view = viewSession(viewId, sessionId);
  const remaining = view.connectionIds.filter((id) => id !== connectionId);
  if (remaining.length === view.connectionIds.length) return false;
  const selected = view.activeConnectionId === connectionId ? remaining[0] ?? null : view.activeConnectionId;
  setView(viewId, remainingView(view, remaining, selected), sessionId);
  for (const sibling of viewsByOwner.get(sessionId).values()) {
    if (sibling.connectionIds.includes(connectionId)) return false;
  }
  return true;
}

/** Only an authoritative listing for this conversation may prune its panes. */
export function reconcileViews(connections, sessionId) {
  const live = new Set(connections.map((connection) => connection.connectionId));
  for (const [viewId, view] of viewsByOwner.get(sessionId) ?? []) {
    const remaining = view.connectionIds.filter((connectionId) => live.has(connectionId));
    const selectionGone = view.activeConnectionId !== null && !live.has(view.activeConnectionId);
    if (remaining.length === view.connectionIds.length && !selectionGone) continue;
    const selected = selectionGone ? remaining[0] ?? null : view.activeConnectionId;
    setView(viewId, remainingView(view, remaining, selected), sessionId);
  }
}

/**
 * The view is gone for good (its host tab record disappeared, or the plugin
 * unloaded). Release its references so a later close in another pane can still
 * be recognized as the last one — but never disconnect here: connection
 * lifetime is independent of the view.
 */
export function forgetView(viewId, sessionId) {
  const views = viewsByOwner.get(sessionId);
  if (!views?.delete(viewId)) return;
  if (views.size === 0) viewsByOwner.delete(sessionId);
  emit();
}

/**
 * Cold-start recovery. Host-side connections outlive the client registry (a
 * page reload wipes it), and a connection no pane shows cannot be disconnected
 * from the panel. Only while NO view tracks anything does the first mounting
 * view adopt the live list; a pane opened beside a pane that already shows
 * servers deliberately starts empty.
 */
export function adoptIntoView(viewId, connections, sessionId) {
  if (connections.length === 0 || anyViewShowsConnections(sessionId)) return;
  const connectionIds = connections.map((connection) => connection.connectionId);
  setView(viewId, { connectionIds, activeConnectionId: connectionIds[0] ?? null }, sessionId);
}

/** Test/plugin-teardown helper. */
export function resetPaneSessions() {
  viewsByOwner.clear();
  pendingOpens.length = 0;
  emit();
}

/**
 * Connections an outside surface asked a pane to show. The resources page
 * connects servers without owning a pane, so it cannot put a connection into
 * one itself — it queues the request and the first matching pane claims it.
 * Before this queue existed such a connect stayed invisible: panes only ever
 * showed what they had opened themselves (plus cold-start adoption).
 *
 * An entry names the conversation it is for. Terminals are per-conversation
 * now, so a request that belongs to chat A must not pop a tab into chat B's
 * pane (where it would show nothing but "no terminal"). An entry with no owner
 * (the settings page, an older host) may be claimed by any pane, and its
 * terminal is adopted rather than duplicated.
 *
 * Requests expire: a session that never mounts must not leave a stale entry
 * that hijacks a later pane.
 */
const PENDING_OPEN_TTL_MS = 30_000;
const pendingOpens = [];
let pendingRevision = 0;

/**
 * Queue one connection for the pane that owns it.
 * @param {string} connectionId - connection to reveal.
 * @param {{ownerSessionId?: string|null, adopt?: boolean}} [options] - target
 *   conversation (null/absent = any pane) and whether the pane should adopt an
 *   existing unclaimed terminal.
 */
export function requestPaneOpen(connectionId, options = {}) {
  pendingOpens.push({
    connectionId,
    ownerSessionId: options.ownerSessionId ?? null,
    adopt: options.adopt === true,
    at: Date.now()
  });
  pendingRevision += 1;
  emit();
}

/**
 * Revision of the pending queue. Panes subscribe to it separately from their
 * own view snapshot, which is deliberately identity-stable and so would not
 * re-render just because the queue changed.
 */
export function paneOpenRequestsRevision() {
  return pendingRevision;
}

/**
 * Take every queued connection this pane may show, dropping expired entries.
 * @param {string|undefined} sessionId - the claiming pane's conversation.
 * @returns {{connectionId: string, adopt: boolean}[]} claims, oldest first.
 */
export function claimPendingOpens(sessionId) {
  const now = Date.now();
  const claimed = [];
  for (let index = pendingOpens.length - 1; index >= 0; index -= 1) {
    const entry = pendingOpens[index];
    const stale = now - entry.at > PENDING_OPEN_TTL_MS;
    const forMe = sessionId === undefined || entry.ownerSessionId === null || entry.ownerSessionId === sessionId;
    if (!stale && !forMe) continue;
    pendingOpens.splice(index, 1);
    if (!stale) claimed.push({ connectionId: entry.connectionId, adopt: entry.adopt });
  }
  return claimed.reverse();
}
