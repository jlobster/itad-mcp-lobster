// Interprets an ITAD price-history log for one game: lows over several windows, the typical sale,
// how often the current price came back, base-price raises, and a short verdict.
//
// Money is handled as integers in minor units (ITAD's `amountInt`) and only formatted at output, so
// no float arithmetic touches a price.

export const STEAM_SHOP_ID = 61;
// games/history/v2 returns only the last 3 months unless `since` is given; this fetches the whole log.
export const FULL_HISTORY_SINCE = "2000-01-01T00:00:00Z";

const DAY_MS = 24 * 60 * 60 * 1000;
export const TWO_YEARS_DAYS = 730;
export const NINETY_DAYS = 90;
// A base-price raise this recent is reported.
export const RAISE_LOOKBACK_DAYS = 120;
// A discount within this many days of a raise that leaves you paying at least
// FAKE_DISCOUNT_SHARE_PCT of the old full price only undoes the raise.
export const FAKE_DISCOUNT_DAYS = 60;
export const FAKE_DISCOUNT_SHARE_PCT = 90;
// Verdict thresholds, in percent above the low.
export const AT_LOW_TOLERANCE_PCT = 1;
export const NEAR_LOW_TOLERANCE_PCT = 10;
// "The same price" when counting how often the current price came back: within 3%.
export const SAME_PRICE_TOLERANCE_PCT = 3;

/** The ITAD game id from a games/lookup/v1 answer; throws NOT_FOUND when ITAD has none. */
export function gameIdFromLookup(lookup, appid) {
  if (!lookup?.found || typeof lookup.game?.id !== "string" || !lookup.game.id) {
    throw new Error(`NOT_FOUND: ITAD has no game for Steam app id ${appid}.`);
  }
  return lookup.game.id;
}

function isInt(value) {
  return Number.isInteger(value);
}

function dateOf(timestamp) {
  return String(timestamp).slice(0, 10);
}

function daysBetween(earlier, later) {
  return Math.floor((later.getTime() - earlier.getTime()) / DAY_MS);
}

/** Median of integers; an even count averages the middle two, rounded half up. */
export function medianInt(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Formats minor units as a decimal string without floating point: 999 with 2 digits -> "9.99". */
export function formatMinor(amountInt, digits) {
  const negative = amountInt < 0;
  const text = String(Math.abs(amountInt)).padStart(digits + 1, "0");
  const whole = digits ? text.slice(0, -digits) : text;
  const fraction = digits ? `.${text.slice(-digits)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

function inferDigits(priceObjects, currency) {
  for (const p of priceObjects) {
    if (p && isInt(p.amountInt) && p.amountInt !== 0 && typeof p.amount === "number" && p.amount !== 0) {
      const digits = Math.round(Math.log10(p.amountInt / p.amount));
      if (digits >= 0 && digits <= 4) return digits;
    }
  }
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
  } catch {
    return 2;
  }
}

function normalizeRows(log, today) {
  const rows = [];
  for (const row of Array.isArray(log) ? log : []) {
    const deal = row?.deal;
    if (!deal || !isInt(deal.price?.amountInt) || !row.timestamp || !row.shop) continue;
    const at = new Date(row.timestamp);
    if (Number.isNaN(at.getTime()) || at > today) continue;
    rows.push({
      at,
      date: dateOf(row.timestamp),
      shop: { id: row.shop.id, name: row.shop.name },
      price: deal.price.amountInt,
      regular: isInt(deal.regular?.amountInt) ? deal.regular.amountInt : null,
      cut: Number.isFinite(deal.cut) ? deal.cut : 0,
      currency: deal.price.currency,
      priceObject: deal.price,
    });
  }
  rows.sort((a, b) => a.at - b.at);
  return rows;
}

/** Sale runs on one shop's rows: a run starts at a row with cut > 0 and ends at the next row with cut 0. */
function saleRuns(rows) {
  const runs = [];
  let active = null;
  for (const row of rows) {
    if (row.cut > 0) {
      if (!active) {
        active = { start: row.at, startDate: row.date, end: null, endDate: null, low: row.price, maxCut: row.cut };
      } else {
        active.low = Math.min(active.low, row.price);
        active.maxCut = Math.max(active.maxCut, row.cut);
      }
    } else if (active) {
      active.end = row.at;
      active.endDate = row.date;
      runs.push(active);
      active = null;
    }
  }
  return { completed: runs, ongoing: active };
}

/**
 * @param {object} input
 * @param {string} input.id ITAD game id
 * @param {string} input.country two-letter country code the prices are in
 * @param {object | null} input.prices the games/prices/v3 entry for this id (current deals and ITAD's lows)
 * @param {Array} input.log the games/history/v2 response
 * @param {Date} [input.today]
 * @param {boolean} [input.shopsFiltered] true when prices and log were limited to some shops
 */
export function computeHistoryStats({ id, country, prices, log, today = new Date(), shopsFiltered = false }) {
  const notes = [];
  const allRows = normalizeRows(log, today);

  const deals = (Array.isArray(prices?.deals) ? prices.deals : []).filter((d) => isInt(d?.price?.amountInt));
  const currency =
    deals[0]?.price?.currency ?? allRows.at(-1)?.currency ?? prices?.historyLow?.all?.currency ?? null;

  const rows = allRows.filter((r) => r.currency === currency);
  const droppedOtherCurrency = allRows.length - rows.length;
  if (droppedOtherCurrency) {
    notes.push(`${droppedOtherCurrency} log rows in a currency other than ${currency} were ignored.`);
  }

  const digits = inferDigits(
    [...deals.map((d) => d.price), ...rows.map((r) => r.priceObject), prices?.historyLow?.all].filter(Boolean),
    currency ?? "USD"
  );
  const money = (amountInt) => (isInt(amountInt) ? { amount: formatMinor(amountInt, digits), amountInt, currency } : null);
  const shopOf = (shop) => (shop ? { id: shop.id, name: shop.name } : null);

  // Current best deal, from games/prices/v3 (the log does not mark shops that stopped selling a game).
  const sameCurrencyDeals = deals.filter((d) => d.price.currency === currency);
  const best = sameCurrencyDeals.reduce((acc, d) => {
    if (!acc) return d;
    if (d.price.amountInt !== acc.price.amountInt) return d.price.amountInt < acc.price.amountInt ? d : acc;
    return d.shop?.id === STEAM_SHOP_ID ? d : acc;
  }, null);
  const listedShops = new Set(sameCurrencyDeals.map((d) => d.shop?.id));
  const current = best
    ? {
        shop: shopOf(best.shop),
        price: money(best.price.amountInt),
        regular: money(best.regular?.amountInt),
        cut: best.cut ?? 0,
        expiry: best.expiry ?? null,
        url: best.url ?? null,
        shopsSelling: sameCurrencyDeals.length,
      }
    : null;

  // Lowest ever: the log's minimum, earliest occurrence; checked against ITAD's own all-time low.
  let lowestRow = null;
  for (const r of rows) {
    if (!lowestRow || r.price < lowestRow.price) lowestRow = r;
  }
  const itadAll = prices?.historyLow?.all?.currency === currency ? prices.historyLow.all.amountInt : null;
  let lowestEver = null;
  if (lowestRow) {
    lowestEver = { price: money(lowestRow.price), shop: shopOf(lowestRow.shop), date: lowestRow.date, cut: lowestRow.cut, source: "history_log" };
  } else if (isInt(itadAll)) {
    lowestEver = { price: money(itadAll), shop: null, date: null, cut: null, source: "itad_prices_historyLow" };
    notes.push("The history log is empty; the lowest ever comes from ITAD's price summary, without shop or date.");
  }
  if (lowestRow && isInt(itadAll) && itadAll !== lowestRow.price) {
    notes.push(
      shopsFiltered
        ? `The lowest in the selected shops (${formatMinor(lowestRow.price, digits)}) differs from ITAD's all-time low (${formatMinor(itadAll, digits)}), which may come from a shop outside the selection.`
        : `The log's lowest (${formatMinor(lowestRow.price, digits)}) differs from ITAD's all-time low (${formatMinor(itadAll, digits)}); the log may miss shops or regions ITAD counts.`
    );
  }

  // Window lows. A shop's last price before the window still applies inside it, but only for shops
  // still selling the game: a delisted shop's final price would otherwise carry forward forever.
  function windowLow(days) {
    const cutoff = new Date(today.getTime() - days * DAY_MS);
    let bestCandidate = null;
    const consider = (candidate) => {
      if (!bestCandidate || candidate.price < bestCandidate.price) bestCandidate = candidate;
    };
    const lastBefore = new Map();
    for (const r of rows) {
      if (r.at >= cutoff) {
        consider({ price: r.price, shop: r.shop, date: r.date, carriedIn: false });
      } else if (listedShops.has(r.shop.id)) {
        lastBefore.set(r.shop.id, r);
      }
    }
    for (const r of lastBefore.values()) {
      consider({ price: r.price, shop: r.shop, date: r.date, carriedIn: true });
    }
    for (const d of sameCurrencyDeals) {
      consider({ price: d.price.amountInt, shop: d.shop, date: dateOf(d.timestamp ?? today.toISOString()), carriedIn: false });
    }
    if (!bestCandidate) return null;
    return {
      price: money(bestCandidate.price),
      shop: shopOf(bestCandidate.shop),
      date: bestCandidate.date,
      // true: the price was set before the window and was still in force when it opened.
      setBeforeWindow: bestCandidate.carriedIn,
    };
  }
  const low2y = windowLow(TWO_YEARS_DAYS);
  const low90d = windowLow(NINETY_DAYS);

  // Sale rhythm on one reference shop: runs mixed across shops are meaningless.
  const shopsInLog = new Map();
  for (const r of rows) shopsInLog.set(r.shop.id, (shopsInLog.get(r.shop.id) ?? 0) + 1);
  let referenceShopId = null;
  if (listedShops.has(STEAM_SHOP_ID) || (!current && shopsInLog.has(STEAM_SHOP_ID))) {
    referenceShopId = STEAM_SHOP_ID;
  } else if (current) {
    referenceShopId = current.shop.id;
  } else if (shopsInLog.size) {
    referenceShopId = [...shopsInLog.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  const refRows = rows.filter((r) => r.shop.id === referenceShopId);
  const referenceShop = refRows[0] ? shopOf(refRows[0].shop) : current && current.shop.id === referenceShopId ? current.shop : null;

  const { completed, ongoing } = saleRuns(refRows);
  const cutoff2y = new Date(today.getTime() - TWO_YEARS_DAYS * DAY_MS);
  const runs2y = completed.filter((run) => run.start >= cutoff2y);
  const typicalSale =
    runs2y.length >= 2
      ? { price: money(medianInt(runs2y.map((r) => r.low))), cut: medianInt(runs2y.map((r) => r.maxCut)), basedOnSales: runs2y.length }
      : null;
  if (!typicalSale) {
    notes.push(`Fewer than two finished sales in two years on the reference shop; no typical sale price.`);
  }
  const starts = [...runs2y.map((r) => r.start)];
  if (ongoing && ongoing.start >= cutoff2y) starts.push(ongoing.start);
  const gaps = starts.slice(1).map((s, i) => daysBetween(starts[i], s));

  // How often, and how recently, the current price (within 3%) came back.
  let atCurrentPrice = null;
  if (current) {
    const price = current.price.amountInt;
    const threshold = price + Math.round((price * SAME_PRICE_TOLERANCE_PCT) / 100);
    const matching = runs2y.filter((r) => r.low <= threshold);
    const last = matching.at(-1) ?? null;
    // Any shop: the latest log row at or below the current price, leaving out each listed shop's
    // latest row (that row is the shop's current price, not a past one).
    const latestPerShop = new Map();
    for (const r of rows) latestPerShop.set(r.shop.id, r);
    let anyShop = null;
    for (const r of rows) {
      if (r.price > threshold) continue;
      if (listedShops.has(r.shop.id) && latestPerShop.get(r.shop.id) === r) continue;
      anyShop = r;
    }
    atCurrentPrice = {
      toleranceNote: `"At the current price" means at most ${SAME_PRICE_TOLERANCE_PCT}% above it (${formatMinor(threshold, digits)} ${currency}).`,
      finishedSalesAtOrBelowIn2y: matching.length,
      lastSaleAtOrBelow: last ? { startDate: last.startDate, daysAgo: daysBetween(last.start, today), low: money(last.low) } : null,
      lastSeenAtOrBelowAnyShop: anyShop ? { date: anyShop.date, shop: shopOf(anyShop.shop), price: money(anyShop.price) } : null,
    };
  }

  // Base-price raise on the shop with the current best price (or the reference shop).
  const raiseShopId = current?.shop.id ?? referenceShopId;
  const raiseRows = rows.filter((r) => r.shop.id === raiseShopId && isInt(r.regular));
  let recentBaseRaise = null;
  for (let i = 1; i < raiseRows.length; i++) {
    if (raiseRows[i].regular > raiseRows[i - 1].regular) {
      recentBaseRaise = { row: raiseRows[i], from: raiseRows[i - 1].regular };
    }
  }
  if (recentBaseRaise) {
    const daysAgo = daysBetween(recentBaseRaise.row.at, today);
    recentBaseRaise =
      daysAgo <= RAISE_LOOKBACK_DAYS
        ? {
            shop: shopOf(recentBaseRaise.row.shop),
            date: recentBaseRaise.row.date,
            daysAgo,
            from: money(recentBaseRaise.from),
            to: money(recentBaseRaise.row.regular),
          }
        : null;
  }
  const discountFollowsRaise = Boolean(
    current &&
      current.cut > 0 &&
      recentBaseRaise &&
      recentBaseRaise.daysAgo <= FAKE_DISCOUNT_DAYS &&
      current.price.amountInt * 100 >= recentBaseRaise.from.amountInt * FAKE_DISCOUNT_SHARE_PCT
  );

  // Verdict.
  const reasons = [];
  let verdict;
  const fmt = (m) => `${m.amount} ${m.currency}`;
  if (!current) {
    verdict = "unknown";
    reasons.push(`No shop ITAD tracks sells this game in ${country} right now.`);
  } else {
    const now = current.price.amountInt;
    // On sale: judge against the two-year low. At full price, judge against the lowest ever: a game
    // whose last sale is over two years old carries its full price into the window, so its two-year
    // low equals the full price and would read as "at the low".
    const onSale = current.cut > 0;
    const yardstick = onSale ? low2y ?? lowestEver : lowestEver ?? low2y;
    const label = yardstick === lowestEver ? "lowest ever" : "two-year low";
    const within = (low, pct) => now * 100 <= low * (100 + pct);
    if (!yardstick) {
      verdict = "unknown";
      reasons.push("No price history to compare with.");
    } else if (within(yardstick.price.amountInt, AT_LOW_TOLERANCE_PCT) || (lowestEver && within(lowestEver.price.amountInt, AT_LOW_TOLERANCE_PCT))) {
      verdict = "at_low";
      reasons.push(`${fmt(current.price)} at ${current.shop.name} is within ${AT_LOW_TOLERANCE_PCT}% of the ${label} (${fmt(yardstick.price)}).`);
    } else if (within(yardstick.price.amountInt, NEAR_LOW_TOLERANCE_PCT) || (typicalSale && now <= typicalSale.price.amountInt)) {
      verdict = "near_low";
      reasons.push(
        within(yardstick.price.amountInt, NEAR_LOW_TOLERANCE_PCT)
          ? `${fmt(current.price)} is within ${NEAR_LOW_TOLERANCE_PCT}% of the ${label} (${fmt(yardstick.price)}).`
          : `${fmt(current.price)} is at or below the typical sale price (${fmt(typicalSale.price)}), though above the ${label} (${fmt(yardstick.price)}).`
      );
    } else {
      verdict = "wait";
      reasons.push(
        `${fmt(current.price)} is more than ${NEAR_LOW_TOLERANCE_PCT}% above the ${label} (${fmt(yardstick.price)})${typicalSale ? ` and above the typical sale price (${fmt(typicalSale.price)})` : ""}.`
      );
    }
    if (current.cut === 0) reasons.push("Not on sale at the moment.");
    if (discountFollowsRaise) {
      reasons.push(
        `The discount follows a base-price raise on ${recentBaseRaise.date} (${fmt(recentBaseRaise.from)} to ${fmt(recentBaseRaise.to)}): you pay at least ${FAKE_DISCOUNT_SHARE_PCT}% of the old full price.`
      );
    }
  }

  return {
    id,
    country,
    currency,
    verdict,
    reasons,
    current,
    lowestEver,
    itadHistoryLow: prices?.historyLow
      ? { all: money(prices.historyLow.all?.amountInt), y1: money(prices.historyLow.y1?.amountInt), m3: money(prices.historyLow.m3?.amountInt) }
      : null,
    low2y,
    low90d,
    referenceShop,
    typicalSale,
    finishedSalesIn2y: runs2y.length,
    medianDaysBetweenSales: medianInt(gaps),
    onSaleSince: ongoing && listedShops.has(referenceShopId) ? ongoing.startDate : null,
    atCurrentPrice,
    recentBaseRaise,
    discountFollowsRaise,
    log: {
      rows: rows.length,
      shops: shopsInLog.size,
      firstChange: rows[0]?.date ?? null,
      lastChange: rows.at(-1)?.date ?? null,
    },
    notes,
  };
}
