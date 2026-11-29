import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResponseCache, defaultCacheDir, jsonFileStore, ttlFor } from "../src/cache.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "itad-cache-test-"));
}

test("miss, then hit after set, then miss after the TTL", () => {
  const dir = tempDir();
  try {
    let t = 1_000_000;
    const cache = new ResponseCache({ dir, now: () => t });
    const key = cache.key({ tool: "games_info_v2", path: "/games/info/v2", query: { id: "x" } });
    assert.equal(cache.get(key, 1000), null);
    assert.equal(cache.set(key, "games_info_v2", { title: "Portal 2" }), true);
    assert.deepEqual(cache.get(key, 1000), { value: { title: "Portal 2" }, storedAt: 1_000_000 });
    t += 1001;
    assert.equal(cache.get(key, 1000), null);
    assert.deepEqual(cache.stats().entries, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keys ignore query order and number-vs-string, and differ by tool, path and body", () => {
  const cache = new ResponseCache({ dir: tempDir() });
  const base = { tool: "games_lookup_v1", path: "/games/lookup/v1" };
  assert.equal(cache.key({ ...base, query: { appid: 620, x: "1" } }), cache.key({ ...base, query: { x: "1", appid: "620" } }));
  assert.equal(cache.key({ ...base, query: { shops: [61, 36] } }), cache.key({ ...base, query: { shops: "61,36" } }));
  assert.notEqual(cache.key({ ...base, query: { appid: 620 } }), cache.key({ ...base, query: { appid: 400 } }));
  assert.notEqual(cache.key({ ...base, query: {} }), cache.key({ ...base, tool: "games_search_v1", query: {} }));
  assert.notEqual(
    cache.key({ tool: "games_prices_v3", path: "/games/prices/v3", body: ["a"] }),
    cache.key({ tool: "games_prices_v3", path: "/games/prices/v3", body: ["b"] })
  );
});

test("a corrupt entry is a miss, not an error", () => {
  const dir = tempDir();
  try {
    const cache = new ResponseCache({ dir });
    const key = cache.key({ tool: "t", path: "/p" });
    mkdirSync(join(dir, "responses"), { recursive: true });
    writeFileSync(join(dir, "responses", `${key}.json`), "{not json", "utf8");
    assert.equal(cache.get(key, 60_000), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unwritable cache folder fails silently", () => {
  const dir = tempDir();
  try {
    const blocker = join(dir, "file");
    writeFileSync(blocker, "x");
    const cache = new ResponseCache({ dir: blocker }); // a file where the folder should be
    const key = cache.key({ tool: "t", path: "/p" });
    assert.equal(cache.set(key, "t", { a: 1 }), false);
    assert.equal(cache.get(key, 60_000), null);
    assert.deepEqual(cache.stats(), { dir: blocker, entries: 0, bytes: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stored entries hold the response only, never request headers", () => {
  const dir = tempDir();
  try {
    const cache = new ResponseCache({ dir });
    const key = cache.key({ tool: "games_info_v2", path: "/games/info/v2", query: { id: "x" } });
    cache.set(key, "games_info_v2", { title: "t" });
    const [file] = readdirSync(join(dir, "responses"));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "responses", file), "utf8"))).sort(), ["storedAt", "tool", "value"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTLs: prices 1 hour, history 24 hours, lookups 7 days, unknown 1 hour", () => {
  assert.equal(ttlFor("games_prices_v3"), 3_600_000);
  assert.equal(ttlFor("games_history_v2"), 86_400_000);
  assert.equal(ttlFor("games_historylow_v1"), 86_400_000);
  assert.equal(ttlFor("games_lookup_v1"), 7 * 86_400_000);
  assert.equal(ttlFor("something_new"), 3_600_000);
});

test("default cache folder per OS, with the ITAD_CACHE_DIR override", () => {
  assert.equal(
    defaultCacheDir({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32", "C:\\Users\\me"),
    join("C:\\Users\\me\\AppData\\Local", "itad-mcp-lobster", "Cache")
  );
  assert.equal(defaultCacheDir({}, "darwin", "/Users/me"), join("/Users/me", "Library", "Caches", "itad-mcp-lobster"));
  assert.equal(defaultCacheDir({}, "linux", "/home/me"), join("/home/me", ".cache", "itad-mcp-lobster"));
  assert.equal(defaultCacheDir({ XDG_CACHE_HOME: "/xdg" }, "linux", "/home/me"), join("/xdg", "itad-mcp-lobster"));
  assert.equal(defaultCacheDir({ ITAD_CACHE_DIR: "/custom" }, "linux", "/home/me"), "/custom");
});

test("jsonFileStore round-trips and tolerates a missing file", () => {
  const dir = tempDir();
  try {
    const store = jsonFileStore(join(dir, "sub", "learned-limit.json"));
    assert.equal(store.load(), null);
    store.save({ limit: 120, learnedAt: 5 });
    assert.deepEqual(store.load(), { limit: 120, learnedAt: 5 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
