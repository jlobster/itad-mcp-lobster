// Client-side call budget for the ITAD API.
//
// ITAD counts every call a key makes, all endpoints together, per 5-minute window: 1000 calls for an
// account with a verified e-mail, about 120 without one. Past the limit every call answers 429 until the
// window frees, so this server counts its own calls and refuses locally before it would go over.
//
// The budget is per server process. Another client using the same key spends the same ITAD allowance
// without this process seeing it; a 429 then teaches the budget the real limit (see record429).

export const DEFAULT_CALL_LIMIT = 1000;
export const WINDOW_MS = 300_000;
// A learned limit is kept this long, then the configured limit applies again.
export const LEARNED_LIMIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// A 429 after fewer calls than this is more likely another client on the same key than the real limit.
export const MIN_LEARNABLE_LIMIT = 50;

export class BudgetError extends Error {
  constructor(message, { retryInSeconds, status }) {
    super(message);
    this.name = "BudgetError";
    this.code = "CALL_BUDGET_EXHAUSTED";
    this.retryInSeconds = retryInSeconds;
    this.status = status;
  }
}

export class CallBudget {
  /**
   * @param {object} options
   * @param {number} [options.limit] configured calls per window
   * @param {number} [options.windowMs]
   * @param {() => number} [options.now] clock in ms (injectable for tests)
   * @param {{ load(): any, save(value: any): void }} [options.store] persistence for the learned limit
   */
  constructor({ limit = DEFAULT_CALL_LIMIT, windowMs = WINDOW_MS, now = Date.now, store } = {}) {
    this.configuredLimit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.store = store;
    this.calls = [];
    this.blockedUntil = 0;
    this.learned = null;
    try {
      const saved = store?.load();
      if (saved && Number.isInteger(saved.limit) && saved.limit > 0 && Number.isFinite(saved.learnedAt)) {
        this.learned = { limit: saved.limit, learnedAt: saved.learnedAt };
      }
    } catch {
      // A broken store never blocks the server; the configured limit applies.
    }
  }

  prune() {
    const edge = this.now() - this.windowMs;
    while (this.calls.length && this.calls[0] <= edge) {
      this.calls.shift();
    }
  }

  learnedLimit() {
    if (!this.learned) return null;
    if (this.now() - this.learned.learnedAt > LEARNED_LIMIT_TTL_MS) return null;
    return this.learned.limit;
  }

  limit() {
    const learned = this.learnedLimit();
    return learned === null ? this.configuredLimit : Math.min(this.configuredLimit, learned);
  }

  /** Seconds until `n` more calls fit, 0 when they fit now. */
  secondsUntilAvailable(n = 1) {
    this.prune();
    const now = this.now();
    let waitMs = Math.max(0, this.blockedUntil - now);
    const limit = this.limit();
    if (n > limit) return Infinity;
    const excess = this.calls.length + n - limit;
    if (excess > 0) {
      // The window frees one slot as each recorded call ages out; the excess-th oldest must leave.
      waitMs = Math.max(waitMs, this.calls[excess - 1] + this.windowMs - now);
    }
    return Math.ceil(waitMs / 1000);
  }

  /** Throws BudgetError unless `n` more calls fit in the current window. Records nothing. */
  ensureAvailable(n = 1) {
    if (n <= 0) return;
    const wait = this.secondsUntilAvailable(n);
    if (wait === 0) return;
    const status = this.status();
    const blocked = this.blockedUntil > this.now();
    const why = blocked
      ? "ITAD answered 429 (rate limited) and its Retry-After has not passed"
      : `the local ITAD call budget is used up (${status.usedInWindow}/${status.limit} calls in the last ${status.windowSeconds} s${n > 1 ? `; this tool needs ${n}` : ""})`;
    const when = Number.isFinite(wait) ? `Retry in ${wait} s.` : `This needs more calls than one window allows (${status.limit}).`;
    throw new BudgetError(`CALL_BUDGET_EXHAUSTED: no call sent, because ${why}. ${when}`, {
      retryInSeconds: Number.isFinite(wait) ? wait : null,
      status,
    });
  }

  /** Records one call that is about to be sent. Every sent call counts, whatever ITAD answers. */
  recordCall() {
    this.prune();
    this.calls.push(this.now());
  }

  /**
   * Called when ITAD answers 429. Blocks calls until Retry-After passes (or the window ends), and learns
   * the real limit from how many calls this process made in the window.
   * @param {number | null} retryAfterSeconds
   */
  record429(retryAfterSeconds) {
    this.prune();
    const now = this.now();
    const waitMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : this.windowMs;
    this.blockedUntil = Math.max(this.blockedUntil, now + waitMs);

    // The call that got 429 is already recorded, so the ones before it were answered.
    const reached = this.calls.length - 1;
    if (reached >= MIN_LEARNABLE_LIMIT && reached < this.limit()) {
      this.learned = { limit: reached, learnedAt: now };
      try {
        this.store?.save(this.learned);
      } catch {
        // Persisting is best effort.
      }
    }
  }

  status() {
    this.prune();
    const now = this.now();
    const limit = this.limit();
    const oldest = this.calls[0];
    return {
      usedInWindow: this.calls.length,
      left: Math.max(0, limit - this.calls.length),
      limit,
      configuredLimit: this.configuredLimit,
      learnedLimit: this.learnedLimit(),
      windowSeconds: Math.round(this.windowMs / 1000),
      // When the oldest call in the window ages out and frees a slot (null when the window is empty).
      nextSlotFreesAt: oldest === undefined ? null : new Date(oldest + this.windowMs).toISOString(),
      blockedUntil: this.blockedUntil > now ? new Date(this.blockedUntil).toISOString() : null,
    };
  }
}

/** Parses a Retry-After header value (seconds or an HTTP date) into seconds, or null. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}
