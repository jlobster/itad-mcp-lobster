import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetError, CallBudget, LEARNED_LIMIT_TTL_MS, MIN_LEARNABLE_LIMIT, parseRetryAfter } from "../src/budget.js";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function memoryStore(initial = null) {
  let value = initial;
  return { load: () => value, save: (v) => (value = v), get value() { return value; } };
}

test("refuses locally once the window is full, naming the seconds until a slot frees", () => {
  const c = clock();
  const budget = new CallBudget({ limit: 3, now: c.now });
  for (let i = 0; i < 3; i++) {
    budget.ensureAvailable(1);
    budget.recordCall();
    c.advance(10_000);
  }
  // The first call was 30 s ago; it leaves the 300 s window in 270 s.
  assert.throws(() => budget.ensureAvailable(1), (error) => {
    assert.ok(error instanceof BudgetError);
    assert.equal(error.code, "CALL_BUDGET_EXHAUSTED");
    assert.equal(error.retryInSeconds, 270);
    assert.match(error.message, /Retry in 270 s/);
    return true;
  });
  assert.equal(budget.status().left, 0);
});

test("the window slides: calls older than 300 s free their slot", () => {
  const c = clock();
  const budget = new CallBudget({ limit: 2, now: c.now });
  budget.recordCall();
  c.advance(100_000);
  budget.recordCall();
  c.advance(200_001); // first call is now just over 300 s old
  assert.doesNotThrow(() => budget.ensureAvailable(1));
  assert.equal(budget.status().usedInWindow, 1);
});

test("a multi-call check refuses when the whole set does not fit, and records nothing", () => {
  const c = clock();
  const budget = new CallBudget({ limit: 5, now: c.now });
  for (let i = 0; i < 3; i++) budget.recordCall();
  assert.doesNotThrow(() => budget.ensureAvailable(2));
  assert.throws(() => budget.ensureAvailable(3), BudgetError);
  assert.equal(budget.status().usedInWindow, 3);
  assert.doesNotThrow(() => budget.ensureAvailable(0));
});

test("a 429 blocks every call until Retry-After passes", () => {
  const c = clock();
  const budget = new CallBudget({ limit: 1000, now: c.now });
  budget.recordCall();
  budget.record429(42);
  assert.throws(() => budget.ensureAvailable(1), (error) => error.retryInSeconds === 42 && /429/.test(error.message));
  assert.ok(budget.status().blockedUntil);
  c.advance(42_000);
  assert.doesNotThrow(() => budget.ensureAvailable(1));
});

test("a 429 without Retry-After blocks for one window", () => {
  const c = clock();
  const budget = new CallBudget({ now: c.now });
  budget.recordCall();
  budget.record429(null);
  assert.equal(budget.secondsUntilAvailable(1), 300);
});

test("a 429 after many calls teaches the real limit, persisted and later expired", () => {
  const c = clock();
  const store = memoryStore();
  const budget = new CallBudget({ limit: 1000, now: c.now, store });
  for (let i = 0; i < 123; i++) budget.recordCall(); // the 123rd call got 429
  budget.record429(60);
  assert.equal(budget.limit(), 122);
  assert.deepEqual(store.value, { limit: 122, learnedAt: c.now() });

  // A new process reads the learned limit back.
  const restarted = new CallBudget({ limit: 1000, now: c.now, store });
  assert.equal(restarted.limit(), 122);
  assert.equal(restarted.status().learnedLimit, 122);

  // After 30 days the configured limit applies again.
  c.advance(LEARNED_LIMIT_TTL_MS + 1);
  assert.equal(restarted.limit(), 1000);
});

test("a 429 after only a few calls is not learned (likely another client on the same key)", () => {
  const c = clock();
  const store = memoryStore();
  const budget = new CallBudget({ limit: 1000, now: c.now, store });
  for (let i = 0; i < MIN_LEARNABLE_LIMIT - 5; i++) budget.recordCall();
  budget.record429(10);
  assert.equal(budget.limit(), 1000);
  assert.equal(store.value, null);
});

test("the configured limit wins when it is lower than the learned one", () => {
  const c = clock();
  const budget = new CallBudget({ limit: 80, now: c.now, store: memoryStore({ limit: 500, learnedAt: c.now() }) });
  assert.equal(budget.limit(), 80);
});

test("a broken store never blocks the budget", () => {
  const budget = new CallBudget({ limit: 10, store: { load: () => { throw new Error("boom"); }, save: () => { throw new Error("boom"); } } });
  assert.equal(budget.limit(), 10);
});

test("parseRetryAfter reads seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("120"), 120);
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter("soon"), null);
  const now = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(parseRetryAfter("Sun, 29 Nov 2026 12:01:30 GMT", now), 90);
});
