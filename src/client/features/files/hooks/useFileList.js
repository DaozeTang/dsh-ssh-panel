import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createDirectoryCache, directoryPath, directoryScope, isDefinitiveListError } from "../directory-cache.js";
import { dirnameOf } from "../path-utils.js";
import { t } from "../../../../i18n/core.js";

const empty = { path: "", entries: null, error: null, warning: null, pending: false, usable: false };

export function useFileList({ api, connectionId, generation, connected, active, initialPath, cache: suppliedCache, setError }) {
  const localCache = useRef(null);
  const cache = suppliedCache ?? (localCache.current ??= createDirectoryCache());
  const scope = directoryScope(connectionId, generation);
  const [listing, setListing] = useState(empty);
  const [selected, setSelected] = useState(null);
  const [scpReason, setScpReason] = useState(null);
  const [scrollRequest, setScrollRequest] = useState(null);
  const live = useRef(null);
  const current = useRef(empty);
  const serial = useRef(0);
  const consumedTarget = useRef(null);
  const connectionRef = useRef(connected);
  connectionRef.current = connected;
  const activeRef = useRef(active);
  activeRef.current = active;

  function publish(value) {
    current.current = value;
    setListing(value);
  }

  function commit(path, entries, pending) {
    publish({ ...empty, path, entries, pending, usable: true });
    cache.rememberPath(connectionId, scope, path);
  }

  async function request(path, { move = false, force = false, invalidateView = false } = {}) {
    if (!path || !live.current || live.current.scope !== scope || connectionRef.current === false) return;
    path = directoryPath(path);
    const life = live.current;
    const seq = ++serial.current;
    const stillCurrent = () => live.current === life && serial.current === seq;
    const prior = current.current;
    const snapshot = move ? cache.peek(scope, path) : null;
    if (move) {
      setSelected(null);
      setError(null);
      setScrollRequest({ seq, path, top: snapshot?.scroll ?? 0 });
    }
    if (move && snapshot) commit(path, snapshot.value.entries, force || !snapshot.fresh);
    else if (move || prior.path !== path || prior.error !== null) publish({ ...empty, path, pending: true });
    else publish({ ...prior, pending: true, error: null, warning: null, usable: prior.usable && !invalidateView });
    if (move && snapshot?.fresh && !force) { life.probe = false; return; }

    try {
      const value = await cache.read(scope, path, async () => {
        const value = await (api.sftpBrowseList ?? api.sftpList).call(api, connectionId, path);
        if (!Array.isArray(value?.entries)) throw new Error("Invalid SFTP directory listing");
        return value;
      });
      if (!stillCurrent()) return;
      if (value === null) {
        publish({ ...current.current, pending: false, error: t("目录读取已中断，请重试。"), usable: false });
        return;
      }
      life.probe = false;
      commit(path, value.entries, false);
      setSelected((entry) => entry ? value.entries.find(({ name }) => name === entry.name) ?? null : null);
    } catch (error) {
      if (!stillCurrent()) return;
      if (life.probe && error?.code === "sftp-failed") {
        setScpReason(error.message ?? t("SFTP 子系统不可用"));
        publish(empty);
        return;
      }
      const { entries, usable } = current.current;
      const message = error?.message ?? String(error);
      if (error?.code === "connection-lost" || error?.code === "no-connection") cache.dropScope(scope);
      if (isDefinitiveListError(error)) {
        setSelected(null);
        publish({ ...empty, path, entries: [], error: message });
      } else if (entries !== null && current.current.error === null) {
        publish({ ...empty, path, entries, usable: usable && error?.code !== "connection-lost" && error?.code !== "no-connection", warning: message });
      } else publish({ ...empty, path, entries: [], error: message });
    } finally {
      if (stillCurrent()) life.probe = false;
    }
  }

  async function start(target) {
    const life = live.current;
    if (!life || life.scope !== scope) return;
    life.probe = true;
    life.started = true;
    life.target = target;
    setScpReason(null);
    if (target) {
      cache.rememberUnverified(scope, target);
      return request(target, { move: true });
    }
    const seq = ++serial.current;
    publish({ ...empty, pending: true });
    let home;
    try {
      const value = await api.sftpHome?.(connectionId);
      if (typeof value?.path === "string" && value.path.startsWith("/")) home = value.path;
    } catch (error) {
      if (live.current !== life || serial.current !== seq) return;
      if (error?.code === "sftp-failed") {
        setScpReason(error.message ?? t("SFTP 子系统不可用"));
        publish(empty);
        return;
      }
    }
    if (live.current === life && serial.current === seq) await request(home ?? "/", { move: true });
  }

  useLayoutEffect(() => {
    const life = { scope, started: false, probe: false, initialPath };
    live.current = life;
    publish(empty);
    setSelected(null);
    setScpReason(null);
    setScrollRequest(null);
    const unsubscribe = cache.subscribe(scope, (matches, inSubtree) => {
      const { path } = current.current;
      if (!path || !matches(path)) return;
      if (inSubtree(path)) {
        setSelected(null);
        publish({ ...empty, path, pending: true });
      }
      if (activeRef.current) void request(path, { force: true, invalidateView: true });
      else {
        ++serial.current;
        publish({ ...current.current, usable: false, pending: false });
      }
    });
    return () => { live.current = null; unsubscribe(); };
  }, [scope, cache]); // initialPath is a one-shot input, not a controlled path.

  useEffect(() => {
    const life = live.current;
    if (!life || !connectionId || connected === false) {
      if (connected === false) {
        cache.dropScope(scope);
        ++serial.current;
        if (current.current.path) publish({ ...current.current, usable: false, pending: false });
        else if (life) { life.started = false; publish(empty); }
      }
      return;
    }
    const onVisible = () => {
      if (!active) return;
      if (!life.started) {
        const nextTarget = consumedTarget.current?.connectionId === connectionId ? undefined : life.initialPath;
        consumedTarget.current = { connectionId };
        void start(nextTarget || cache.lastPath(connectionId));
        return;
      }
      if (document.visibilityState === "hidden") return;
      const { path, pending, error } = current.current;
      if (path && !pending && !error && (current.current.usable === false || !cache.peek(scope, path)?.fresh)) void request(path);
    };
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [active, connected, scope, cache]);

  const cwd = listing.path;
  return {
    cwd, entries: listing.entries, listError: listing.error, warning: listing.warning,
    pending: listing.pending, ready: listing.usable && connected !== false,
    selected, setSelected, scpReason, scrollRequest,
    navigate: (path, { link = false, verified = false } = {}) => {
      if (link) cache.rememberAlias(scope, path);
      else if (!verified) cache.rememberUnverified(scope, path);
      return request(path, { move: true });
    },
    retrySftp: () => start(live.current?.target),
    refresh: () => request(current.current.path, { force: true }),
    goUp: () => { if (cwd && cwd !== "/") void request(dirnameOf(cwd), { move: true }); },
    invalidate: (changes) => cache.invalidateConnection(connectionId, scope, changes),
    saveScroll: (top) => { if (listing.entries !== null && listing.usable) cache.saveScroll(scope, cwd, top); }
  };
}
