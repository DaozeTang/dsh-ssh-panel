import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { joinPath } from "../path-utils.js";

const MAX_IN_FLIGHT = 4;
const BACKGROUND_LIMIT = 24;
const EMPTY = new Map();

// Browse snapshots contain the link itself, never a guessed target. Start a small
// idle batch, leave a slot for direct actions, and stop queuing when the view changes.
export function useLinkTargets({ api, connectionId, generation, cwd, entries, active }) {
  const context = useRef(null);
  const running = useRef(0);
  const [resolved, setResolved] = useState(null);

  useLayoutEffect(() => {
    const life = { cwd, entries, active, queue: [], jobs: new Map(), values: new Map(), paint: null };
    context.current = life;
    return () => {
      if (context.current === life) context.current = null;
      clearTimeout(life.paint);
      for (const job of life.queue.splice(0)) job.resolve(null);
    };
  }, [api, connectionId, generation, cwd, entries, active]);

  function pump() {
    const life = context.current;
    if (!life?.active) return;
    while (life.queue.length && running.current < MAX_IN_FLIGHT) {
      const job = life.queue[0];
      if (!job.foreground && running.current >= MAX_IN_FLIGHT - 1) return;
      life.queue.shift();
      running.current++;
      void (async () => {
        try {
          const stat = await api.sftpStat(connectionId, joinPath(life.cwd, job.entry.name));
          if (context.current !== life) { job.resolve(null); return; }
          const entry = { ...job.entry, linkTargetPending: false, isDirectory: stat.isDirectory === true };
          life.values.set(entry.name, entry);
          if (life.paint === null) life.paint = setTimeout(() => {
            life.paint = null;
            if (context.current === life) setResolved({ life, values: new Map(life.values) });
          }, 16);
          job.resolve(entry);
        } catch (error) {
          job.resolve(context.current === life ? { error } : null);
        } finally {
          life.jobs.delete(job.entry.name);
          running.current--;
          // Use the current context callback, not the earlier server’s closure.
          context.current?.pump?.();
        }
      })();
    }
  }

  function resolve(entry, foreground = true) {
    if (!entry.linkTargetPending) return Promise.resolve(entry);
    const life = context.current;
    if (!life?.active || life.entries !== entries || typeof api.sftpStat !== "function") return Promise.resolve(null);
    life.pump = pump;
    if (life.values.has(entry.name)) return Promise.resolve(life.values.get(entry.name));
    const existing = life.jobs.get(entry.name);
    if (existing) {
      const index = life.queue.indexOf(existing);
      if (foreground && index !== -1) {
        existing.foreground = true;
        life.queue.splice(index, 1);
        life.queue.unshift(existing);
        pump();
      }
      return existing.promise;
    }
    const job = { entry, foreground, ...Promise.withResolvers() };
    life.jobs.set(entry.name, job);
    if (foreground) life.queue.unshift(job);
    else life.queue.push(job);
    pump();
    return job.promise;
  }

  useEffect(() => {
    if (!active || !entries?.some((entry) => entry.linkTargetPending)) return;
    const timer = setTimeout(() => {
      if (document.visibilityState === "hidden") return;
      let scheduled = 0;
      for (const entry of entries) {
        if (!entry.linkTargetPending) continue;
        void resolve(entry, false);
        if (++scheduled >= BACKGROUND_LIMIT) break;
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [api, connectionId, generation, cwd, entries, active]);

  return { resolve, targets: resolved?.life === context.current && resolved?.life.entries === entries ? resolved.values : EMPTY };
}
