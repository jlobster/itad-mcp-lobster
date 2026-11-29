import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallBudget } from "../src/budget.js";
import { ResponseCache } from "../src/cache.js";
import { createCallRunner, newCallContext } from "../src/call-runner.js";

/** A fake client that counts sends and answers from a function; it honors the budget like the real one. */
function fakeClient(budget, answer) {
  const sent = [];
  return {
    sent,
    async request(path, options) {
      budget.ensureAvailable(1);
      budget.recordCall();
      options.onSend?.();
      sent.push({ path, options });
      return answer(path, options, sent.length);
    },
  };
}

function setup(answer = (path, _o, n) => ({ path, n })) {
  const dir = mkdtempSync(join(tmpdir(), "itad-runner-test-"));
  const cache = new ResponseCache({ dir });
  const budget = new CallBudget({ limit: 100 });
  const client = fakeClient(budget, answer);
  const runner = createCallRunner({ cache, client, budget });
  const plan = (tool, path, extra = {}) => ({
    endpoint: { tool, method: "GET" },
    path,
    query: {},
    headers: {},
    body: undefined,
    cacheKey: cache.key({ tool, path, query: {} }),
    ...extra,
  });
  return { dir, cache, budget, client, runner, plan, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a miss sends and stores; the next call is a hit that spends nothing", async () => {
  const t = setup();
  try {
    const p = t.plan("games_info_v2", "/games/info/v2");
    const first = newCallContext();
    assert.deepEqual(await t.runner.run(p, first), { path: "/games/info/v2", n: 1 });
    assert.equal(t.runner.buildMeta(first).cache, "miss");
    assert.equal(t.runner.buildMeta(first).itadCalls, 1);

    const second = newCallContext();
    assert.deepEqual(await t.runner.run(p, second), { path: "/games/info/v2", n: 1 });
    const meta = t.runner.buildMeta(second);
    assert.equal(meta.cache, "hit");
    assert.equal(meta.itadCalls, 0);
    assert.ok(meta.cachedAt);
    assert.equal(meta.budget.usedInWindow, 1);
    assert.equal(t.client.sent.length, 1);
  } finally {
    t.cleanup();
  }
});

test("fresh bypasses the cache, sends one call and overwrites the entry", async () => {
  const t = setup();
  try {
    const p = t.plan("games_prices_v3", "/games/prices/v3");
    await t.runner.run(p, newCallContext());
    const ctx = newCallContext();
    assert.deepEqual(await t.runner.run(p, ctx, { fresh: true }), { path: "/games/prices/v3", n: 2 });
    assert.equal(t.runner.buildMeta(ctx).cache, "bypassed");
    assert.equal(t.runner.buildMeta(ctx).itadCalls, 1);
    // The new answer replaced the old one.
    assert.deepEqual(await t.runner.run(p, newCallContext()), { path: "/games/prices/v3", n: 2 });
    assert.equal(t.client.sent.length, 2);
  } finally {
    t.cleanup();
  }
});

test("a plan without a cache key (OAuth, write, caller headers) is never stored", async () => {
  const t = setup();
  try {
    const p = t.plan("waitlist_games_v1_get", "/waitlist/games/v1", { cacheKey: null, headers: { Authorization: "Bearer x" } });
    const ctx = newCallContext();
    await t.runner.run(p, ctx);
    await t.runner.run(p, ctx);
    assert.equal(t.client.sent.length, 2);
    assert.equal(t.cache.stats().entries, 0);
    assert.equal(t.runner.buildMeta(ctx).cache, "not_cacheable");
  } finally {
    t.cleanup();
  }
});

test("a failed request stores nothing", async () => {
  const t = setup(() => {
    throw new Error("ITAD API request failed (500 Internal Server Error): boom");
  });
  try {
    const p = t.plan("games_info_v2", "/games/info/v2");
    const ctx = newCallContext();
    await assert.rejects(t.runner.run(p, ctx), /500/);
    assert.equal(t.cache.stats().entries, 0);
    assert.equal(t.runner.buildMeta(ctx).itadCalls, 1);
  } finally {
    t.cleanup();
  }
});

test("a helper that gets some answers from the cache reports partial", async () => {
  const t = setup();
  try {
    const cached = t.plan("games_lookup_v1", "/games/lookup/v1");
    const uncached = t.plan("games_history_v2", "/games/history/v2");
    await t.runner.run(cached, newCallContext());
    const ctx = newCallContext();
    await t.runner.run(cached, ctx);
    await t.runner.run(uncached, ctx);
    const meta = t.runner.buildMeta(ctx);
    assert.equal(meta.cache, "partial");
    assert.equal(meta.cacheHits, 1);
    assert.equal(meta.cacheMisses, 1);
    assert.equal(meta.itadCalls, 1);
  } finally {
    t.cleanup();
  }
});

test("a cache hit is served even when the budget is used up", async () => {
  const t = setup();
  try {
    const p = t.plan("games_info_v2", "/games/info/v2");
    await t.runner.run(p, newCallContext());
    t.budget.record429(60); // blocks every send for 60 s
    const ctx = newCallContext();
    assert.deepEqual(await t.runner.run(p, ctx), { path: "/games/info/v2", n: 1 });
    await assert.rejects(t.runner.run(t.plan("games_search_v1", "/games/search/v1"), newCallContext()), (e) => e.code === "CALL_BUDGET_EXHAUSTED");
  } finally {
    t.cleanup();
  }
});
