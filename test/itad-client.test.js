import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { CallBudget, MIN_LEARNABLE_LIMIT } from "../src/budget.js";
import { createItadClient } from "../src/itad-client.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function memoryStore() {
  let value = null;
  return { load: () => value, save: (v) => (value = v), get value() { return value; } };
}

/** Stubs fetch: answers 200 for the first `okCalls` requests, then 429 with Retry-After. */
function stubFetch(okCalls, retryAfter = "30") {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers });
    if (seen.length <= okCalls) {
      return new Response(JSON.stringify({ ok: seen.length }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ status_code: 429, reason_phrase: "Too Many Requests" }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "retry-after": retryAfter },
    });
  };
  return seen;
}

test("every sent call is counted, and ITAD's answer is returned", async () => {
  const seen = stubFetch(10);
  const budget = new CallBudget({ limit: 100 });
  const client = createItadClient({ budget, timeoutMs: 1000 });
  const data = await client.request("/games/info/v2", { query: { id: "abc" }, headers: { "ITAD-API-Key": "secret" } });
  assert.deepEqual(data, { ok: 1 });
  assert.equal(budget.status().usedInWindow, 1);
  // The key travels as a header, never in the URL.
  assert.equal(seen[0].url, "https://api.isthereanydeal.com/games/info/v2?id=abc");
  assert.equal(seen[0].headers["ITAD-API-Key"], "secret");
});

test("a simulated 429 learns the limit and later calls are refused locally without reaching ITAD", async () => {
  const okCalls = MIN_LEARNABLE_LIMIT + 20;
  const seen = stubFetch(okCalls, "45");
  const store = memoryStore();
  const budget = new CallBudget({ limit: 1000, store });
  const client = createItadClient({ budget, timeoutMs: 1000 });

  for (let i = 0; i < okCalls; i++) {
    await client.request("/games/prices/v3", { method: "POST", body: ["id"] });
  }
  await assert.rejects(client.request("/games/prices/v3", { method: "POST", body: ["id"] }), (error) => {
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 45);
    assert.match(error.message, /retry after 45 seconds/);
    return true;
  });
  assert.equal(seen.length, okCalls + 1);
  assert.equal(budget.limit(), okCalls);
  assert.equal(store.value.limit, okCalls);

  // Blocked: refused locally, fetch is not called again.
  await assert.rejects(client.request("/games/prices/v3", { method: "POST", body: ["id"] }), (error) => {
    assert.equal(error.code, "CALL_BUDGET_EXHAUSTED");
    assert.ok(error.retryInSeconds > 0 && error.retryInSeconds <= 300);
    return true;
  });
  assert.equal(seen.length, okCalls + 1);
});

test("a full budget refuses before sending", async () => {
  const seen = stubFetch(100);
  const budget = new CallBudget({ limit: 2 });
  const client = createItadClient({ budget, timeoutMs: 1000 });
  await client.request("/a");
  await client.request("/b");
  await assert.rejects(client.request("/c"), (error) => error.code === "CALL_BUDGET_EXHAUSTED");
  assert.equal(seen.length, 2);
});

test("the GET-with-body path (raw node:http) is budgeted and reports 429 too", async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (hits === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ method: req.method, body: JSON.parse(body) }));
      } else {
        res.writeHead(429, { "retry-after": "7" });
        res.end("slow down");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const budget = new CallBudget({ limit: 10 });
    const client = createItadClient({ budget, timeoutMs: 2000, baseUrl: `http://127.0.0.1:${port}` });
    const data = await client.request("/internal/exfgls/v1", { method: "GET", body: [1, 2] });
    assert.deepEqual(data, { method: "GET", body: [1, 2] });
    await assert.rejects(client.request("/internal/exfgls/v1", { method: "GET", body: [1] }), (error) => error.code === "RATE_LIMITED");
    assert.equal(budget.status().usedInWindow, 2);
    assert.equal(budget.secondsUntilAvailable(1), 7);
  } finally {
    server.close();
  }
});
