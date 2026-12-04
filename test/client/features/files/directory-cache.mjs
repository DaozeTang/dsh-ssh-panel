import assert from "node:assert/strict";
import { test } from "node:test";
import { createDirectoryCache, directoryPath, directoryScope, FRESH_DIRECTORY_MS, RETAIN_DIRECTORY_MS } from "../../../../src/client/features/files/directory-cache.js";

const scope = directoryScope("test", "old");
const listing = (...entries) => ({ entries });

function fixture(opts) {
  let time = 0;
  const cache = createDirectoryCache({ ...opts, now: () => time });
  return { cache, advance: (delta) => { time += delta; } };
}

test("fresh and stale snapshots restore offsets without treating .. as a normalized alias", async () => {
  const { cache, advance } = fixture();
  const value = listing("a");
  assert.equal(directoryPath("/link/../docs//"), "/link/../docs");
  await cache.read(scope, "/a", () => value);
  cache.saveScroll(scope, "/a", 400);
  assert.equal(cache.peek(scope, "/a").fresh, true);
  advance(FRESH_DIRECTORY_MS);
  assert.deepEqual(cache.peek(scope, "/a"), { scope, path: "/a", readAt: 0, scroll: 400, value, fresh: false });
  advance(RETAIN_DIRECTORY_MS - FRESH_DIRECTORY_MS);
  assert.equal(cache.peek(scope, "/a"), null);
});

test("LRU and entry budgets preserve only reusable directories", async () => {
  const { cache } = fixture({ maxDirs: 2, maxEntries: 3 });
  await cache.read(scope, "/a", () => listing("a"));
  await cache.read(scope, "/b", () => listing("b"));
  cache.peek(scope, "/a");
  await cache.read(scope, "/c", () => listing("c", "d"));
  assert.equal(cache.peek(scope, "/b"), null);
  assert.ok(cache.peek(scope, "/a"));
  assert.equal((await cache.read(scope, "/big", () => listing(1, 2, 3, 4))).entries.length, 4);
  assert.equal(cache.peek(scope, "/big"), null);
  assert.ok(cache.peek(scope, "/c"));
});

test("single flight does not let a pre-write response repopulate invalidated entries", async () => {
  const { cache } = fixture();
  const late = Promise.withResolvers();
  const pending = cache.read(scope, "/a/b", () => late.promise);
  assert.equal(cache.read(scope, "/a/b", () => assert.fail("same read was not merged")), pending);
  await cache.read(scope, "/ab", () => listing("unrelated"));
  cache.invalidate(scope, { subtrees: ["/a"] });
  const fresh = await cache.read(scope, "/a/b", () => listing("new"));
  late.resolve(listing("old"));
  assert.equal(await pending, null);
  assert.equal(cache.peek(scope, "/a/b").value, fresh);
  assert.ok(cache.peek(scope, "/ab"));
});

test("known directory aliases and same-connection generations invalidate conservatively", async () => {
  const { cache } = fixture();
  const next = directoryScope("test", "next");
  const foreign = directoryScope("other", "next");
  cache.rememberAlias(scope, "/link");
  for (const [generation, path] of [[scope, "/link/child"], [scope, "/real/child"], [scope, "/other"], [next, "/real/child"], [foreign, "/real/child"]]) {
    await cache.read(generation, path, () => listing("old"));
  }
  cache.invalidateConnection("test", scope, { paths: ["/real/child"] });
  assert.equal(cache.peek(scope, "/link/child"), null);
  assert.equal(cache.peek(next, "/real/child"), null);
  assert.ok(cache.peek(foreign, "/real/child"));
  assert.ok(cache.peek(scope, "/other"));
  cache.retainConnections(new Set([next, foreign]), new Set(["test", "other"]));
  assert.equal(cache.peek(scope, "/other"), null);
});

test("late permission failures clear only their own snapshot", async () => {
  const { cache } = fixture();
  await cache.read(scope, "/restricted", () => listing("old"));
  const other = Promise.withResolvers();
  const onScreen = cache.read(scope, "/restricted/other", () => other.promise);
  const refused = Object.assign(new Error("denied"), { code: "sftp-list-permission-denied" });
  await assert.rejects(cache.read(scope, "/restricted", () => Promise.reject(refused)));
  assert.equal(cache.peek(scope, "/restricted"), null);
  other.resolve(listing("other"));
  assert.deepEqual(await onScreen, listing("other"));
});

test("unverified direct directory addresses are not reused after a possible alias mutation", async () => {
  const { cache } = fixture();
  cache.rememberUnverified(scope, "/direct");
  await cache.read(scope, "/direct", () => listing("old"));
  let refreshUnrelated = false;
  const stop = cache.subscribe(scope, (matches) => { refreshUnrelated = matches("/direct"); });
  cache.invalidateConnection("test", scope, { paths: ["/canonical"] });
  stop();
  assert.equal(cache.peek(scope, "/direct"), null);
  assert.equal(refreshUnrelated, false);
});

test("a new read cannot join a potentially aliased pre-write listing", async () => {
  const { cache } = fixture();
  cache.rememberUnverified(scope, "/direct");
  const old = Promise.withResolvers();
  const pending = cache.read(scope, "/direct", () => old.promise);
  cache.invalidateConnection("test", scope, { paths: ["/canonical"] });
  const postWrite = await cache.read(scope, "/direct", () => listing("new"));
  old.resolve(listing("old"));
  assert.equal(await pending, null);
  assert.deepEqual(cache.peek(scope, "/direct").value, postWrite);
});
