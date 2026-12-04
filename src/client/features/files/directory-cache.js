// Browser-only directory snapshots. File contents and operation validation never use this store.
export const FRESH_DIRECTORY_MS = 15_000;
export const RETAIN_DIRECTORY_MS = 5 * 60_000;
export const isDefinitiveListError = (error) => ["sftp-list-not-found", "sftp-list-permission-denied"].includes(error?.code);
export const directoryScope = (id, generation) => JSON.stringify([id, generation ?? null]);

export function directoryPath(path) {
  // Keep link aliases and literal .. intact; collapsing a/.. can select a different
  // directory when a is a symlink. Only equivalent trailing separators share a key.
  return path.startsWith("/") ? path.replace(/\/+$/, "") || "/" : path;
}

const within = (path, base) => path === base || (base === "/" ? path.startsWith("/") : path.startsWith(`${base}/`));

export function createDirectoryCache({ now = Date.now, maxDirs = 32, maxEntries = 20_000 } = {}) {
  const snapshots = new Map();
  const reads = new Map();
  const listeners = new Map();
  const unverified = new Map(); // directly addressed paths that may traverse aliases
  const aliases = new Map(); // known directory links: scope -> bounded map of lexical prefixes
  const lastPaths = new Map(); // one remembered directory per currently visible connection
  let count = 0;
  const keyOf = (scope, path) => JSON.stringify([scope, path]);
  const remove = (key) => {
    const previous = snapshots.get(key);
    if (previous) { count -= previous.value.entries.length; snapshots.delete(key); }
  };
  function peek(scope, path) {
    const key = keyOf(scope, path);
    const snap = snapshots.get(key);
    if (!snap) return null;
    const age = now() - snap.readAt;
    if (age >= RETAIN_DIRECTORY_MS) { remove(key); return null; }
    snapshots.delete(key);
    snapshots.set(key, snap);
    return { ...snap, fresh: age < FRESH_DIRECTORY_MS };
  }
  function read(scope, path, fetch) {
    const key = keyOf(scope, path);
    const pending = reads.get(key);
    if (pending && !pending.skipCache) return pending.promise;
    const job = { scope, path };
    job.promise = (async () => {
      try {
        const value = await Promise.resolve().then(fetch);
        if (reads.get(key) !== job) return null;
        const scroll = snapshots.get(key)?.scroll ?? 0;
        remove(key);
        if (!job.skipCache && value.entries.length <= maxEntries) {
          snapshots.set(key, { scope, path, value, readAt: now(), scroll });
          count += value.entries.length;
          while (snapshots.size > maxDirs || count > maxEntries) remove(snapshots.keys().next().value);
        }
        return value;
      } catch (error) {
        if (reads.get(key) !== job) return null;
        if (isDefinitiveListError(error)) remove(key);
        throw error;
      } finally {
        if (reads.get(key) === job) reads.delete(key);
      }
    })();
    reads.set(key, job);
    return job.promise;
  }
  function invalidate(scope, { paths = [], subtrees = [] }, notify = true) {
    const exact = new Set(paths.map(directoryPath));
    const roots = subtrees.map(directoryPath);
    const linked = [...(aliases.get(scope)?.keys() ?? [])];
    const uncertain = [...(unverified.get(scope)?.keys() ?? [])];
    const throughLink = (path) => linked.some((root) => within(path, root));
    const aliasWrite = [...exact, ...roots].some(throughLink);
    const matches = (path) => exact.has(path) || roots.some((root) => within(path, root)) || aliasWrite || throughLink(path);
    const uncertainWrite = [...exact, ...roots].some((path) => uncertain.some((root) => within(path, root)));
    // Do not trigger an unrelated visible refresh on speculation; do require a
    // new read the next time a possibly aliased cache entry is used.
    const reuseUnsafe = (path) => uncertainWrite || uncertain.some((root) => within(path, root));
    for (const [key, snap] of snapshots) if (snap.scope === scope && (matches(snap.path) || reuseUnsafe(snap.path))) remove(key);
    for (const [key, read] of reads) {
      if (read.scope !== scope) continue;
      if (matches(read.path)) reads.delete(key);
      else if (reuseUnsafe(read.path)) read.skipCache = true;
    }
    for (const [id, last] of lastPaths) if (last.scope === scope && roots.some((root) => within(last.path, root))) lastPaths.delete(id);
    if (notify) for (const listener of listeners.get(scope) ?? []) listener(matches, (path) => roots.some((root) => within(path, root)));
  }
  function dropMatching(matches) {
    for (const [key, snap] of snapshots) if (matches(snap.scope)) remove(key);
    for (const [key, read] of reads) if (matches(read.scope)) reads.delete(key);
    for (const scope of aliases.keys()) if (matches(scope)) aliases.delete(scope);
    for (const scope of unverified.keys()) if (matches(scope)) unverified.delete(scope);
  }
  function retainConnections(scopes, ids) {
    dropMatching((scope) => !scopes.has(scope));
    for (const id of lastPaths.keys()) if (!ids.has(id)) lastPaths.delete(id);
  }
  return {
    peek, read, invalidate, retainConnections,
    invalidateConnection(id, originalScope, changes) {
      // A write dispatched before a reconnect may report completion after the
      // new connection generation has already loaded that directory.
      const scopes = new Set([originalScope]);
      const add = (scope) => { if (JSON.parse(scope)[0] === id) scopes.add(scope); };
      for (const snap of snapshots.values()) add(snap.scope);
      for (const read of reads.values()) add(read.scope);
      for (const scope of listeners.keys()) add(scope);
      for (const scope of scopes) invalidate(scope, changes);
    },
    subscribe(scope, listener) {
      if (!listeners.has(scope)) listeners.set(scope, new Set());
      const set = listeners.get(scope);
      set.add(listener);
      return () => { set.delete(listener); if (!set.size) listeners.delete(scope); };
    },
    dropScope(scope) { dropMatching((candidate) => candidate === scope); },
    rememberUnverified(scope, path) {
      path = directoryPath(path);
      if (path === "/" || peek(scope, path)) return;
      if (!unverified.has(scope)) unverified.set(scope, new Map());
      const paths = unverified.get(scope);
      paths.delete(path);
      paths.set(path, true);
      if (paths.size > maxDirs) {
        invalidate(scope, { subtrees: ["/"] }, false);
        paths.delete(paths.keys().next().value);
      }
    },
    rememberAlias(scope, path) {
      if (!aliases.has(scope)) aliases.set(scope, new Map());
      const aliasesForScope = aliases.get(scope);
      aliasesForScope.delete(path);
      aliasesForScope.set(path, true);
      if (aliasesForScope.size > maxDirs) {
        // Unknown identity after eviction: prefer a cold read to believing an old alias.
        invalidate(scope, { subtrees: ["/"] }, false);
        aliasesForScope.delete(aliasesForScope.keys().next().value);
      }
    },
    rememberPath(id, scope, path) { lastPaths.set(id, { scope, path }); },
    lastPath(id) { return lastPaths.get(id)?.path; },
    saveScroll(scope, path, offset) {
      const snap = snapshots.get(keyOf(scope, path));
      if (snap) snap.scroll = offset;
    }
  };
}
