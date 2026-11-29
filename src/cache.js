// On-disk response cache. One JSON file per entry, named by a hash of the request, in the user cache
// folder. Keys are built from the tool, path, query and body only: never from headers or credentials.
// Any cache failure is a cache miss, never a tool error.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const APP_DIR_NAME = "itad-mcp-lobster";
export const CACHE_DIR_ENV_NAME = "ITAD_CACHE_DIR";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// Time to live per tool. A read-only tool missing here gets DEFAULT_TTL_MS.
export const TTL_MS = {
  // Prices, deals and other things that move during a sale: 1 hour.
  bundles_v1: HOUR,
  deals_post_v2: HOUR,
  deals_v2: HOUR,
  games_bundles_v2: HOUR,
  games_giveaways_v1: HOUR,
  games_overview_v2: HOUR,
  games_prices_v3: HOUR,
  games_storelow_v2: HOUR,
  games_subscriptions_v1: HOUR,
  giveaways_v1: HOUR,
  internal_players_v1: HOUR,
  internal_rates_v1: HOUR,
  internal_twitchstream_v1: 5 * 60 * 1000,
  unstable_games_dots_v1: HOUR,
  unstable_games_list_v1: HOUR,
  // Price history and lows: 24 hours.
  games_history_v2: DAY,
  games_historylow_v1: DAY,
  games_search_v1: DAY,
  internal_earlyaccess_v1: DAY,
  internal_exfgls_v1: DAY,
  internal_hltb_v1: DAY,
  internal_reviews_v1: DAY,
  internal_wsgf_v1: DAY,
  stats_most_collected_v1: DAY,
  stats_most_popular_v1: DAY,
  stats_most_waitlisted_v1: DAY,
  stats_waitlist_v1: DAY,
  // Game info, ID lookups and shop lists: 7 days.
  games_info_v2: 7 * DAY,
  games_lookup_v1: 7 * DAY,
  lookup_gid_shopid_v1: 7 * DAY,
  lookup_gid_title_v1: 7 * DAY,
  lookup_shopid_gid_v1: 7 * DAY,
  service_shops_map_v1: 7 * DAY,
  service_shops_v1: 7 * DAY,
};
export const DEFAULT_TTL_MS = HOUR;

export function ttlFor(tool) {
  return TTL_MS[tool] ?? DEFAULT_TTL_MS;
}

/** The OS user cache folder for this app (overridable with ITAD_CACHE_DIR). */
export function defaultCacheDir(env = process.env, platform = process.platform, home = homedir()) {
  const override = env[CACHE_DIR_ENV_NAME]?.trim();
  if (override) return override;
  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(base, APP_DIR_NAME, "Cache");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Caches", APP_DIR_NAME);
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  return join(xdg || join(home, ".cache"), APP_DIR_NAME);
}

/** JSON with object keys sorted at every level, so equal requests give equal keys. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Query values as they appear in the URL: `620` and `"620"` are the same request, and an array is
 * sent comma-joined. Empty values are dropped, as the client drops them.
 */
export function normalizeQuery(query) {
  const out = {};
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length) out[name] = value.join(",");
      continue;
    }
    out[name] = String(value);
  }
  return out;
}

export class ResponseCache {
  /**
   * @param {object} options
   * @param {string} options.dir folder holding the entries
   * @param {() => number} [options.now]
   */
  constructor({ dir, now = Date.now }) {
    this.dir = dir;
    this.entriesDir = join(dir, "responses");
    this.now = now;
  }

  /** The cache key for one request. Credentials never enter it: callers pass no headers. */
  key({ tool, path, query, body }) {
    const material = stableStringify({ v: 1, tool, path, query: normalizeQuery(query), body: body ?? null });
    return createHash("sha256").update(material).digest("hex");
  }

  /** @returns {{ value: any, storedAt: number } | null} */
  get(key, ttlMs) {
    try {
      const entry = JSON.parse(readFileSync(join(this.entriesDir, `${key}.json`), "utf8"));
      if (!entry || !Number.isFinite(entry.storedAt)) return null;
      if (this.now() - entry.storedAt > ttlMs) return null;
      return { value: entry.value, storedAt: entry.storedAt };
    } catch {
      return null;
    }
  }

  /** Stores a value. Returns false (and stays silent) when the write fails. */
  set(key, tool, value) {
    try {
      mkdirSync(this.entriesDir, { recursive: true });
      const target = join(this.entriesDir, `${key}.json`);
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, JSON.stringify({ storedAt: this.now(), tool, value }), "utf8");
      renameSync(temp, target);
      return true;
    } catch {
      return false;
    }
  }

  stats() {
    let entries = 0;
    let bytes = 0;
    try {
      for (const name of readdirSync(this.entriesDir)) {
        if (!name.endsWith(".json")) continue;
        entries += 1;
        bytes += statSync(join(this.entriesDir, name)).size;
      }
    } catch {
      // No folder yet: an empty cache.
    }
    return { dir: this.dir, entries, bytes };
  }
}

/** A tiny JSON store in the cache folder, used for the learned call limit. */
export function jsonFileStore(file) {
  return {
    load() {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    },
    save(value) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(value), "utf8");
      } catch {
        // Best effort.
      }
    },
  };
}
