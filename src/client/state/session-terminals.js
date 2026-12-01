/**
 * Which terminal a pane shows, from its own conversation's point of view.
 *
 * Each conversation can own several PTYs per server, so "the terminal of this
 * connection" is no longer a single answer: the panel must pick ITS one and
 * must not silently display another chat's shell (that is the cross-talk this
 * change removes). Two states are deliberately kept apart, because they call
 * for different UI:
 *
 * - `own`  — this conversation's live terminal; the pane renders it.
 * - `others` — terminals on the same server owned by other conversations. They
 *   are counted and mentioned (so an empty pane is explainable), never rendered
 *   and never typed into.
 *
 * An older host publishes no `terminals` array at all; the pane then falls back
 * to `sessions[0]`, which is exactly what that host meant by "the terminal".
 */


/**
 * Whether one terminal belongs to this conversation.
 *
 * A scoped host response includes the explicit owner. A positive `mine` flag
 * from a stale or inconsistent response can never override another owner.
 *
 * @param {object|null|undefined} terminal - one entry of connection.terminals.
 * @param {string|undefined} sessionId - the pane's DSH session id.
 * @returns {boolean} true when this conversation owns that terminal.
 */
export function isMineTerminal(terminal, sessionId) {
  if (terminal === null || terminal === undefined) return false;
  if (terminal.ownerSessionId !== undefined && terminal.ownerSessionId !== (sessionId ?? null)) return false;
  if (terminal.mine !== undefined) return terminal.mine === true;
  return typeof sessionId === "string" && terminal.ownerSessionId === sessionId;
}

/** Resolve only a live PTY owned by this conversation, preserving its preferred id. */
export function resolvePaneTerminal(connection, sessionId, preferredId) {
  if (!Array.isArray(connection?.terminals)) {
    const sessions = connection?.sessions ?? [];
    return { sessionId: sessions[0] ?? null, own: null, owned: [], others: [], total: sessions.length };
  }
  const live = connection.terminals.filter((terminal) => terminal.alive !== false);
  const owned = live.filter((terminal) => isMineTerminal(terminal, sessionId));
  const own = owned.find((terminal) => terminal.sessionId === preferredId) ?? owned[0] ?? null;
  const others = live.filter((terminal) => !isMineTerminal(terminal, sessionId));
  return { sessionId: own?.sessionId ?? null, own, owned, others, total: live.length };
}

/**
 * Whether a pane shows this conversation's terminal: the status dot and the
 * terminal body both ask this, so an idle server with another chat's shell does
 * not look like "my terminal is up".
 * @param {object|null|undefined} connection - connection info from `ssh-panel.list`.
 * @param {string|undefined} sessionId - the pane's DSH session id.
 * @returns {boolean} true when this conversation has a live terminal there.
 */
export function hasOwnTerminal(connection, sessionId) {
  return resolvePaneTerminal(connection, sessionId).sessionId !== null;
}
