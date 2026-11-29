// Runs planned ITAD calls through the response cache and the budgeted client, and reports what each
// tool call spent in a meta block.

import { ttlFor } from "./cache.js";

/** Per-tool-call accounting, reported in the meta block. */
export function newCallContext() {
  return { itadCalls: 0, cacheHits: 0, cacheMisses: 0, cacheBypassed: 0, notCacheable: 0, oldestCachedAt: null };
}

/**
 * @param {object} deps
 * @param {import("./cache.js").ResponseCache} deps.cache
 * @param {{ request(path: string, options: object): Promise<any> }} deps.client
 * @param {import("./budget.js").CallBudget} deps.budget
 */
export function createCallRunner({ cache, client, budget }) {
  /** The cached answer for a plan, or null (also null when the plan is not cacheable). */
  function cachedValue(plan) {
    return plan.cacheKey ? cache.get(plan.cacheKey, ttlFor(plan.endpoint.tool)) : null;
  }

  /**
   * Serves a plan from the cache, or sends it and stores a successful answer.
   * A plan is cacheable when it carries a cacheKey; `fresh` skips the read but still stores.
   */
  async function run(plan, ctx, { fresh = false } = {}) {
    if (!plan.cacheKey) {
      ctx.notCacheable += 1;
    } else if (fresh) {
      ctx.cacheBypassed += 1;
    } else {
      const hit = cachedValue(plan);
      if (hit) {
        ctx.cacheHits += 1;
        ctx.oldestCachedAt = ctx.oldestCachedAt === null ? hit.storedAt : Math.min(ctx.oldestCachedAt, hit.storedAt);
        return hit.value;
      }
      ctx.cacheMisses += 1;
    }

    // Errors propagate before anything is stored.
    const data = await client.request(plan.path, {
      method: plan.endpoint.method,
      query: plan.query,
      headers: plan.headers,
      body: plan.body,
      onSend: () => {
        ctx.itadCalls += 1;
      },
    });

    if (plan.cacheKey) {
      cache.set(plan.cacheKey, plan.endpoint.tool, data);
    }
    return data;
  }

  function buildMeta(ctx) {
    let cacheState = "none";
    if (ctx.cacheHits && !ctx.cacheMisses && !ctx.cacheBypassed && !ctx.notCacheable) cacheState = "hit";
    else if (ctx.cacheBypassed) cacheState = "bypassed";
    else if (ctx.cacheMisses && !ctx.cacheHits) cacheState = "miss";
    else if (ctx.cacheHits) cacheState = "partial";
    else if (ctx.notCacheable) cacheState = "not_cacheable";
    const meta = {
      itadCalls: ctx.itadCalls,
      cache: cacheState,
      cacheHits: ctx.cacheHits,
      cacheMisses: ctx.cacheMisses + ctx.cacheBypassed,
      budget: budget.status(),
    };
    if (ctx.oldestCachedAt !== null) {
      meta.cachedAt = new Date(ctx.oldestCachedAt).toISOString();
    }
    return meta;
  }

  return { run, cachedValue, buildMeta };
}
