import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeHistoryStats, formatMinor, gameIdFromLookup, medianInt } from "../src/history-stats.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

// Recorded 2026-11-29 from the live API (Portal 2, US): the Steam and GreenManGaming rows of the full log.
// GreenManGaming no longer sells the game; its last row (2016, 15.98 USD) must not count as a current price.
const PORTAL2_ID = "018d937f-21e1-728e-86d7-9acb3c59f2bb";
const TODAY = new Date("2026-11-29T12:00:00Z");

const STEAM = { id: 61, name: "Steam" };
const usd = (amountInt) => ({ amount: amountInt / 100, amountInt, currency: "USD" });
const row = (timestamp, price, regular, cut, shop = STEAM) => ({ timestamp, shop, deal: { price: usd(price), regular: usd(regular), cut } });
const pricesEntry = (deals, historyLow) => ({ id: "g", historyLow: historyLow ?? null, deals });
const deal = (price, regular, cut, shop = STEAM, timestamp = "2026-11-20T00:00:00Z") => ({
  shop,
  price: usd(price),
  regular: usd(regular),
  cut,
  timestamp,
  expiry: null,
  url: "https://itad.link/x",
});

test("Portal 2 fixture: lows, typical sale, rhythm and verdict", () => {
  const prices = fixture("portal2-prices.json").find((p) => p.id === PORTAL2_ID);
  const stats = computeHistoryStats({ id: PORTAL2_ID, country: "US", prices, log: fixture("portal2-history.json"), today: TODAY });

  assert.equal(stats.currency, "USD");
  assert.deepEqual(stats.current.price, { amount: "9.99", amountInt: 999, currency: "USD" });
  assert.equal(stats.current.cut, 0);

  assert.deepEqual(stats.lowestEver, {
    price: { amount: "0.99", amountInt: 99, currency: "USD" },
    shop: STEAM,
    date: "2019-06-26",
    cut: 90,
    source: "history_log",
  });
  assert.equal(stats.itadHistoryLow.all.amountInt, 99); // agrees with ITAD's own all-time low
  assert.deepEqual(stats.notes, []);

  assert.equal(stats.low2y.price.amountInt, 99);
  assert.equal(stats.low2y.date, "2025-02-10");
  assert.equal(stats.low90d.price.amountInt, 199);
  assert.equal(stats.low90d.date, "2026-10-01");
  // The delisted shop never sets a window low.
  assert.notEqual(stats.low2y.shop.id, 36);
  assert.notEqual(stats.low90d.shop.id, 36);

  assert.deepEqual(stats.referenceShop, STEAM);
  assert.deepEqual(stats.typicalSale, { price: { amount: "1.99", amountInt: 199, currency: "USD" }, cut: 80, basedOnSales: 10 });
  assert.equal(stats.finishedSalesIn2y, 10);
  assert.equal(stats.medianDaysBetweenSales, 80);
  assert.equal(stats.onSaleSince, null);
  assert.equal(stats.atCurrentPrice.lastSaleAtOrBelow.startDate, "2026-10-01");
  assert.equal(stats.discountFollowsRaise, false);

  assert.equal(stats.verdict, "wait");
  assert.ok(stats.reasons.includes("Not on sale at the moment."));
  assert.equal(stats.log.shops, 2);
});

test("at_low when the current price matches the two-year low", () => {
  const log = [
    row("2025-01-01T00:00:00Z", 2000, 2000, 0),
    row("2025-03-01T00:00:00Z", 500, 2000, 75),
    row("2025-03-10T00:00:00Z", 2000, 2000, 0),
    row("2026-06-01T00:00:00Z", 800, 2000, 60),
    row("2026-06-10T00:00:00Z", 2000, 2000, 0),
    row("2026-11-20T00:00:00Z", 500, 2000, 75),
  ];
  const stats = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(500, 2000, 75)]), log, today: TODAY });
  assert.equal(stats.verdict, "at_low");
  assert.equal(stats.onSaleSince, "2026-11-20");
  assert.equal(stats.typicalSale.price.amountInt, 650); // median of 500 and 800
  assert.equal(stats.atCurrentPrice.finishedSalesAtOrBelowIn2y, 1);
  assert.equal(stats.atCurrentPrice.lastSaleAtOrBelow.startDate, "2025-03-01");
});

test("near_low within 10% of the two-year low; wait above it and above the typical sale", () => {
  const log = [
    row("2025-01-01T00:00:00Z", 2000, 2000, 0),
    row("2025-03-01T00:00:00Z", 1000, 2000, 50),
    row("2025-03-10T00:00:00Z", 2000, 2000, 0),
    row("2026-06-01T00:00:00Z", 1000, 2000, 50),
    row("2026-06-10T00:00:00Z", 2000, 2000, 0),
  ];
  const near = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(1100, 2000, 45)]), log, today: TODAY });
  assert.equal(near.verdict, "near_low");
  const wait = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(1500, 2000, 25)]), log, today: TODAY });
  assert.equal(wait.verdict, "wait");
  assert.match(wait.reasons[0], /more than 10% above the two-year low \(10\.00 USD\)/);
});

test("full price with the last sale over two years ago is wait, not at_low", () => {
  // Steam's full price is carried into the two-year window, so the two-year low equals it.
  const log = [row("2023-01-01T00:00:00Z", 1000, 2000, 50), row("2023-01-10T00:00:00Z", 2000, 2000, 0)];
  const stats = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(2000, 2000, 0, STEAM, "2023-01-10T00:00:00Z")]), log, today: TODAY });
  assert.equal(stats.low2y.price.amountInt, 2000);
  assert.equal(stats.verdict, "wait");
  assert.match(stats.reasons[0], /above the lowest ever \(10\.00 USD\)/);
});

test("a discount that only undoes a recent base-price raise is flagged", () => {
  const log = [
    row("2024-01-01T00:00:00Z", 2000, 2000, 0),
    row("2026-10-15T00:00:00Z", 3000, 3000, 0), // raised 2000 -> 3000, 45 days before TODAY
    row("2026-11-20T00:00:00Z", 1950, 3000, 35), // "35% off" is still 97.5% of the old price
  ];
  const stats = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(1950, 3000, 35)]), log, today: TODAY });
  assert.equal(stats.recentBaseRaise.date, "2026-10-15");
  assert.equal(stats.recentBaseRaise.from.amountInt, 2000);
  assert.equal(stats.recentBaseRaise.to.amountInt, 3000);
  assert.equal(stats.discountFollowsRaise, true);
  assert.ok(stats.reasons.some((r) => /follows a base-price raise on 2026-10-15/.test(r)));

  // A real cut below the old price is a sale like any other.
  const real = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(1200, 3000, 60)]), log, today: TODAY });
  assert.equal(real.discountFollowsRaise, false);
});

test("an empty log falls back to ITAD's lows and says so", () => {
  const stats = computeHistoryStats({
    id: "g",
    country: "US",
    prices: pricesEntry([deal(1000, 2000, 50)], { all: usd(1000), y1: usd(1200), m3: usd(1500) }),
    log: [],
    today: TODAY,
  });
  assert.equal(stats.lowestEver.source, "itad_prices_historyLow");
  assert.equal(stats.lowestEver.shop, null);
  assert.equal(stats.verdict, "at_low");
  assert.equal(stats.typicalSale, null);
  assert.ok(stats.notes.some((n) => /history log is empty/.test(n)));
});

test("no shop sells the game: verdict unknown", () => {
  const log = [row("2025-01-01T00:00:00Z", 2000, 2000, 0)];
  const stats = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([]), log, today: TODAY });
  assert.equal(stats.current, null);
  assert.equal(stats.verdict, "unknown");
});

test("rows in another currency are ignored", () => {
  const eur = { id: 61, name: "Steam" };
  const log = [
    row("2025-01-01T00:00:00Z", 2000, 2000, 0),
    { timestamp: "2025-02-01T00:00:00Z", shop: eur, deal: { price: { amount: 1, amountInt: 100, currency: "EUR" }, regular: { amount: 20, amountInt: 2000, currency: "EUR" }, cut: 95 } },
  ];
  const stats = computeHistoryStats({ id: "g", country: "US", prices: pricesEntry([deal(2000, 2000, 0)]), log, today: TODAY });
  assert.equal(stats.lowestEver.price.amountInt, 2000);
  assert.equal(stats.log.rows, 1);
  assert.ok(stats.notes.some((n) => /currency other than USD/.test(n)));
});

test("a lookup with found:false is NOT_FOUND", () => {
  assert.throws(() => gameIdFromLookup({ found: false }, 123), /NOT_FOUND: ITAD has no game for Steam app id 123/);
  assert.equal(gameIdFromLookup({ found: true, game: { id: "abc" } }, 1), "abc");
});

test("money helpers are exact", () => {
  assert.equal(formatMinor(999, 2), "9.99");
  assert.equal(formatMinor(5, 2), "0.05");
  assert.equal(formatMinor(1500, 0), "1500");
  assert.equal(formatMinor(-120, 2), "-1.20");
  assert.equal(medianInt([3, 1, 2]), 2);
  assert.equal(medianInt([199, 200]), 200); // 199.5 rounds half up
  assert.equal(medianInt([]), null);
});
