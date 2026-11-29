# MCP Calling Guide (IsThereAnyDeal)

This document covers practical calling information for the **65 API tools** in this repository (ITAD API spec v2.11.0) and the **2 helper tools** (`history_stats`, `itad_status`), which compute results instead of mapping to one API operation. 57 API tools are registered by default; the 8 `internal_*` tools are registered only when `ITAD_ENABLE_INTERNAL_TOOLS=true` (see the README's "Internal endpoints" section). With the helpers, a default server registers 59 tools.

## 1. Input Structure (All API Tools)

All API tools share the same input schema (the helper tools have their own; see 4.3):

```json
{
  "pathParams": {},
  "query": {},
  "headers": {},
  "body": null,
  "oauthToken": "",
  "useOAuth": false,
  "fresh": false
}
```

Field descriptions:

- `pathParams`: Path parameters, e.g. `shopId` in `/lookup/id/shop/{shopId}/v1`
- `query`: Query string parameters. A `key` param is always dropped; the API key is sent as a header. `deals_v2` and `deals_post_v2` get `country: "US"` when you omit it (the live API rejects those calls without a country); pass another two-letter code to override
- `headers`: Request headers (e.g. `ITAD-Profile`)
- `body`: Request body (object or array)
- `oauthToken`: OAuth token (`oauth` and `key_or_oauth` endpoints). Prefer the environment variable: a token passed here is visible in the conversation transcript and client logs
- `useOAuth`: `key_or_oauth` endpoints only (`deals_v2`, `deals_post_v2`). `true` = authenticate with OAuth instead of the API key
- `fresh`: cacheable tools only (the 26 read-only API-key tools registered by default, 34 with the internal tools). `true` = skip the response cache and fetch from ITAD; the new answer replaces the cached one (see 4.2)

> Only populate the fields required by the endpoint — unused fields can be omitted.

---

## 2. Authentication Rules

- `auth = key`: API Key required (sent automatically as the `ITAD-API-Key` header from the env var, never in the URL)
- `auth = key_or_oauth`: API Key by default. OAuth is used when `useOAuth: true` or `oauthToken` is passed, or when no API key is set. OAuth enables user filters such as in-Waitlist / in-Collection (scopes `wait_read`, `coll_read`)
- `auth = oauth`: OAuth token required (`oauthToken` param takes priority, then env var)
- `auth = none`: No authentication required

API Key environment variables (any one):

- `ITAD_API_KEY` (recommended)
- `ISTHEREANYDEAL_API_KEY`
- `APIKEY`
- `apikey`

OAuth environment variables (any one):

- `ITAD_OAUTH_TOKEN`
- `ISTHEREANYDEAL_OAUTH_TOKEN`

---

## 3. Tool Safety Annotations

Every tool carries MCP annotations that clients can use to ask for confirmation:

- **Read-only** (`readOnlyHint: true`, 43 tools): all GETs, plus the query-style POSTs (`deals_post_v2`, `games_prices_v3`, `games_overview_v2`, `games_historylow_v1`, `games_storelow_v2`, `games_subscriptions_v1`, and the three `lookup_*` tools)
- **Write** (`readOnlyHint: false`, `destructiveHint: false`, 8 tools): additive changes, e.g. `waitlist_games_v1_put`, `collection_games_v1_put`, `collection_copies_v1_post`, `notifications_read_v1_put`
- **Destructive** (`destructiveHint: true`, 14 tools): every DELETE, plus `collection_copies_v1_patch`, `collection_groups_v1_patch`, `user_notes_v1_put`, `profiles_sync_collection_v1_put`, `profiles_sync_waitlist_v1_put` and `webhooks_add_v1`, which sends the user's notifications to an external URL

All API tools have `openWorldHint: true`, since they call the ITAD API. Counts include the 8 internal tools, which are all read-only: with the default registration, 35 API tools are read-only.

The 2 helper tools are read-only too: `history_stats` (`openWorldHint: true`, it calls ITAD) and `itad_status` (`openWorldHint: false`, it makes no call). With them, a default server has 37 read-only tools.

## 4. Response and Error Format

On success, MCP returns two content items. The first is ITAD's response (or the helper's result) as JSON. The second is the meta block:

```json
{
  "content": [
    { "type": "text", "text": "<JSON string>" },
    { "type": "text", "text": "{\"meta\": {...}}" }
  ]
}
```

The meta block:

```json
{
  "meta": {
    "itadCalls": 1,
    "cache": "miss",
    "cacheHits": 0,
    "cacheMisses": 1,
    "budget": {
      "usedInWindow": 4,
      "left": 996,
      "limit": 1000,
      "configuredLimit": 1000,
      "learnedLimit": null,
      "windowSeconds": 300,
      "nextSlotFreesAt": "2026-11-29T21:29:01.395Z",
      "blockedUntil": null
    }
  }
}
```

- `itadCalls`: calls this tool call sent to ITAD (0 for a cache hit or a local refusal)
- `cache`: `hit`, `miss`, `partial` (a helper served some calls from the cache), `bypassed` (`fresh: true`), `not_cacheable` (an OAuth or write call), or `none` (no ITAD request at all). `cachedAt` is added on a hit
- `budget`: see 4.1

On failure, MCP returns the error message, followed by the same meta block:

```json
{
  "isError": true,
  "content": [
    { "type": "text", "text": "<error message>" },
    { "type": "text", "text": "{\"meta\": {...}}" }
  ]
}
```

### 4.1 Call budget

ITAD counts every call a key makes, across all endpoints, per 5-minute window. The limit is 1000 calls for an account with a verified e-mail and about 120 without one. Past the limit, every call fails until the window frees. So the server counts its own calls:

- Every request sent to ITAD counts against a rolling 300-second window, failed ones included. Cache hits and local refusals cost nothing.
- A call that would go over the limit is refused locally, without contacting ITAD. The error starts with `CALL_BUDGET_EXHAUSTED` and names the seconds until a slot frees.
- The limit is 1000 by default. To change it, set `ITAD_CALL_BUDGET` (for example `ITAD_CALL_BUDGET=120` for an account without a verified e-mail).
- When ITAD answers 429 anyway, the server does two things:
  - It refuses every call until `Retry-After` passes.
  - If the 429 came after at least 50 calls in the window, it records that count as the real limit. The recorded limit is saved in the cache folder (`learned-limit.json`) for 30 days. While it is saved, the lower of the configured and the learned limit applies. To forget a learned limit sooner, delete `learned-limit.json`. This matters when another program using the same key caused the 429.
- The count covers this server process only. Another program using the same key spends the same ITAD allowance without the server seeing it, so a 429 can still happen. The 429 handling above then takes over.

For a large job, such as pricing a 600-game waitlist:

- Send up to 200 IDs per call to `games_prices_v3` or `games_overview_v2`, instead of one call per game.
- Fetch history only for the games that need a judgement.
- Read `meta.budget.left` as you go.

### 4.2 Response cache

Answers from read-only tools that use the API key (or no auth) are cached on disk:

| TTL | Tools |
|---|---|
| 5 minutes | `internal_twitchstream_v1` |
| 1 hour | prices, deals, overview, store lows, subscriptions, bundles, giveaways, `internal_players_v1`, `internal_rates_v1`, `unstable_*` |
| 24 hours | `games_history_v2`, `games_historylow_v1`, `games_search_v1`, `stats_*`, the other `internal_*` tools |
| 7 days | `games_info_v2`, `games_lookup_v1`, the three `lookup_*` tools, `service_shops_v1`, `service_shops_map_v1` |

The cache key covers the tool, path, query and body. Headers and credentials are never part of the key, and nothing stored holds an API key or token. The following are never cached:

- OAuth tools (waitlist, collection, notes, notifications, profiles, user info, webhooks)
- deals calls made in OAuth mode
- calls with caller-supplied headers
- error answers

To bypass the cache for one call, pass `fresh: true`. A cache problem (a corrupt entry, an unwritable folder) counts as a miss and never fails the tool.

The cache lives in the user cache folder, not in the repository:

| OS | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\itad-mcp-lobster\Cache` |
| macOS | `~/Library/Caches/itad-mcp-lobster` |
| Linux | `$XDG_CACHE_HOME/itad-mcp-lobster` (default `~/.cache/itad-mcp-lobster`) |

To use a different folder, set `ITAD_CACHE_DIR`. `itad_status` shows the folder, the entry count and the size. To clear the cache, delete the folder's `responses` subfolder.

### 4.3 Helper tools

Helper tools compute their results; they are not 1:1 API operations.

**`history_stats`**: interprets one game's full price history.

Input:

- `id` (ITAD game id) or `appid` (Steam app id). Give exactly one.
- `country`: defaults to `"US"`.
- `shops`: an optional list of ITAD shop ids. For example, `[61]` judges the price against Steam's own history only. A low from another store can be one Steam never matches.
- `fresh`: an optional boolean.

It costs up to 3 ITAD calls, fewer when the answers are cached:

- `games_lookup_v1`, only when you give `appid`
- `games_prices_v3`, for the current deals and ITAD's own lows
- `games_history_v2`, with `since=2000-01-01T00:00:00Z`, because by default ITAD returns only the last 3 months

Before spending anything, it checks that the call budget covers every call it needs.

It returns:

- `current`: the best deal now (shop, price, regular price, cut)
- `lowestEver`: price, shop and date, from the log. It is checked against ITAD's all-time low (`itadHistoryLow`), and a note explains any mismatch
- `low2y` and `low90d`: a shop's price set before the window counts only if that shop still sells the game. ITAD's log does not mark shops that stopped selling, so a delisted shop's last price would otherwise count forever
- the sale rhythm, measured on one `referenceShop` (Steam when it sells the game, otherwise the shop with the best current price):
  - `typicalSale`: the median low and median cut of the finished sales in the last two years, given when there are at least two such sales
  - `finishedSalesIn2y`, `medianDaysBetweenSales`, `onSaleSince`
- `atCurrentPrice`: how many of those sales reached the current price (within 3%), when the last one started, and the last time any shop was at or below it
- `recentBaseRaise`: a raise of the base price in the last 120 days, on the shop with the best price. `discountFollowsRaise` is `true` when the current discount comes within 60 days of that raise and you still pay at least 90% of the old full price, so the discount only undoes the raise
- `verdict` and `reasons`:
  - The yardstick is the two-year low while the game is on sale. At full price, the yardstick is the lowest ever. A game whose last sale is more than two years old carries its full price into the window, so its two-year low equals that full price and would otherwise look like a low.
  - `at_low`: within 1% of the yardstick or of the lowest ever
  - `near_low`: within 10% of the yardstick, or at or below the typical sale price
  - `wait`: otherwise
  - `unknown`: no shop sells the game, or there is no history to compare with

Money is exact: every price is computed in minor units (ITAD's `amountInt`) and returned as `{ "amount": "9.99", "amountInt": 999, "currency": "USD" }`, where `amount` is a decimal string.

**When to use which:**

- Use `history_stats` for a judgement ("is this a good price?").
- Use `games_history_v2` for the raw log, for example to chart it or to read one shop's changes.
- Use `games_historylow_v1` or `games_prices_v3` when you only need the lows of many games at once: one call covers up to 200 IDs.

**`itad_status`**: makes no ITAD call. It shows:

- the call budget
- the cache folder, entry count and size
- whether an API key and an OAuth token are configured (never their values)
- the server version

---

## 5. Example Calls

### 5.1 Query Bundles Containing a Game

tool: `games_bundles_v2`  
endpoint: `GET /games/bundles/v2`  
auth: `key`  
required: `query.id`

```json
{
  "query": {
    "id": "01849783-6a26-7147-ab32-71804ca47e8e",
    "country": "US",
    "expired": false
  }
}
```

### 5.2 Search for a Game

tool: `games_search_v1`  
endpoint: `GET /games/search/v1`  
auth: `key`  
required: `query.title`

```json
{
  "query": {
    "title": "Baldur's Gate 3",
    "results": 10
  }
}
```

### 5.3 Batch Price Query

tool: `games_prices_v3`  
endpoint: `POST /games/prices/v3`  
auth: `key`  
required: `body`

```json
{
  "query": {
    "country": "US",
    "deals": true,
    "shops": [61, 35]
  },
  "body": [
    "01849783-6a26-7147-ab32-71804ca47e8e",
    "01849782-1017-7389-8de4-c97c587fd7e3"
  ]
}
```

### 5.4 Reverse Shop ID Lookup (with path parameter)

tool: `lookup_gid_shopid_v1`  
endpoint: `POST /lookup/id/shop/{shopId}/v1`  
auth: `key`  
required: `pathParams.shopId`, `body`

```json
{
  "pathParams": {
    "shopId": 61
  },
  "body": [
    "app/620",
    "app/730"
  ]
}
```

### 5.5 OAuth Endpoint Example (Get User Info)

tool: `user_info_v2`  
endpoint: `GET /user/info/v2`  
auth: `oauth`

```json
{}
```

The token comes from `ITAD_OAUTH_TOKEN`. Passing `"oauthToken": "..."` also works, but it puts the token in the transcript, so reserve it for a deliberate one-off account switch.

### 5.6 Query Game Info (`games_info_v2`)

tool: `games_info_v2`  
endpoint: `GET /games/info/v2`  
auth: `key`  
required: `query.id`

```json
{
  "query": {
    "id": "01849783-6a26-7147-ab32-71804ca47e8e"
  }
}
```

> Note: `games_info_v2` `query.id` only supports a single string, not an array. For multiple games, call it once per ID.

### 5.7 Is This a Good Price? (`history_stats`, helper)

tool: `history_stats`  
ITAD calls: up to 3 (see 4.3)  
auth: `key`  
required: `id` or `appid`

```json
{
  "appid": 620,
  "country": "US"
}
```

Abridged answer for Portal 2 on 2026-11-29:

```json
{
  "verdict": "wait",
  "reasons": [
    "9.99 USD is more than 10% above the lowest ever (0.99 USD) and above the typical sale price (1.99 USD).",
    "Not on sale at the moment."
  ],
  "lowestEver": { "price": { "amount": "0.99", "amountInt": 99, "currency": "USD" }, "shop": { "id": 61, "name": "Steam" }, "date": "2019-06-26", "cut": 90 },
  "typicalSale": { "price": { "amount": "1.99", "amountInt": 199, "currency": "USD" }, "cut": 80, "basedOnSales": 10 },
  "medianDaysBetweenSales": 80
}
```

---

## 6. Full Tool List with Required Parameters

### Helper tools (computed, not 1:1 API)

| tool | ITAD calls | auth | required |
|---|---|---|---|
| `history_stats` | up to 3: `games_lookup_v1` (with `appid` only), `games_prices_v3`, `games_history_v2` | key | `id` or `appid` |
| `itad_status` | none | none | - |

### Bundles / Deals / Games / Lookup / Service / Stats / Internal / Unstable (API Key, API Key or OAuth, none)

| tool | method | path | auth | required |
|---|---|---|---|---|
| `bundles_v1` | GET | `/bundles/v1` | key | - |
| `deals_post_v2` | POST | `/deals/v2` | key_or_oauth | - |
| `deals_v2` | GET | `/deals/v2` | key_or_oauth | - |
| `games_bundles_v2` | GET | `/games/bundles/v2` | key | query:`id` |
| `games_giveaways_v1` | GET | `/games/giveaways/v1` | key | query:`id` |
| `games_history_v2` | GET | `/games/history/v2` | key | query:`id` |
| `games_historylow_v1` | POST | `/games/historylow/v1` | key | body |
| `games_info_v2` | GET | `/games/info/v2` | key | query:`id` |
| `games_lookup_v1` | GET | `/games/lookup/v1` | key | - |
| `games_overview_v2` | POST | `/games/overview/v2` | key | body |
| `games_prices_v3` | POST | `/games/prices/v3` | key | body |
| `games_search_v1` | GET | `/games/search/v1` | key | query:`title` |
| `games_storelow_v2` | POST | `/games/storelow/v2` | key | body |
| `games_subscriptions_v1` | POST | `/games/subs/v1` | key | body |
| `giveaways_v1` | GET | `/giveaways/v1` | key | - |
| `lookup_gid_shopid_v1` | POST | `/lookup/id/shop/{shopId}/v1` | key | path:`shopId`, body |
| `lookup_gid_title_v1` | POST | `/lookup/id/title/v1` | key | body |
| `lookup_shopid_gid_v1` | POST | `/lookup/shop/{shopId}/id/v1` | key | path:`shopId`, body |
| `service_shops_map_v1` | GET | `/service/shops/map/v1` | none | - |
| `service_shops_v1` | GET | `/service/shops/v1` | none | - |
| `stats_most_collected_v1` | GET | `/stats/most-collected/v1` | key | - |
| `stats_most_popular_v1` | GET | `/stats/most-popular/v1` | key | - |
| `stats_most_waitlisted_v1` | GET | `/stats/most-waitlisted/v1` | key | - |
| `stats_waitlist_v1` | GET | `/stats/waitlist/v1` | key | query:`id` |
| `internal_earlyaccess_v1` ¹ | GET | `/internal/early-access/v1` | key | - |
| `internal_exfgls_v1` ¹ | GET | `/internal/exfgls/v1` | key | body |
| `internal_hltb_v1` ¹ | GET | `/internal/hltb/v1` | key | query:`appid` |
| `internal_players_v1` ¹ | GET | `/internal/players/v1` | key | query:`appid` |
| `internal_rates_v1` ¹ | GET | `/internal/rates/v1` | key | - |
| `internal_reviews_v1` ¹ | GET | `/internal/reviews/v1` | key | query:`appid` |
| `internal_twitchstream_v1` ¹ | GET | `/internal/twitch/stream/v1` | key | query:`channel` |
| `internal_wsgf_v1` ¹ | GET | `/internal/wsgf/v1` | key | query:`appid` |
| `unstable_games_dots_v1` | GET | `/unstable/games/dots/v1` | key | - |
| `unstable_games_list_v1` | GET | `/unstable/games/list/v1` | key | - |

¹ Registered only when `ITAD_ENABLE_INTERNAL_TOOLS=true`. ITAD documents `/internal/*` as available only for its own services, so expect authorization errors.

### Collection / Ignored / Waitlist / Notes / Notifications / Profiles / User / Webhooks (OAuth)

| tool | method | path | auth | required |
|---|---|---|---|---|
| `collection_copies_v1_delete` | DELETE | `/collection/copies/v1` | oauth | body |
| `collection_copies_v1_get` | GET | `/collection/copies/v1` | oauth | - |
| `collection_copies_v1_patch` | PATCH | `/collection/copies/v1` | oauth | body |
| `collection_copies_v1_post` | POST | `/collection/copies/v1` | oauth | body |
| `collection_games_v1_delete` | DELETE | `/collection/games/v1` | oauth | body |
| `collection_games_v1_get` | GET | `/collection/games/v1` | oauth | - |
| `collection_games_v1_put` | PUT | `/collection/games/v1` | oauth | body |
| `collection_groups_v1_delete` | DELETE | `/collection/groups/v1` | oauth | body |
| `collection_groups_v1_get` | GET | `/collection/groups/v1` | oauth | - |
| `collection_groups_v1_patch` | PATCH | `/collection/groups/v1` | oauth | body |
| `collection_groups_v1_post` | POST | `/collection/groups/v1` | oauth | body |
| `ignored_games_v1_delete` | DELETE | `/ignored/games/v1` | oauth | body |
| `ignored_games_v1_get` | GET | `/ignored/games/v1` | oauth | - |
| `ignored_games_v1_put` | PUT | `/ignored/games/v1` | oauth | body |
| `notifications_list_v1_get` | GET | `/notifications/v1` | oauth | - |
| `notifications_read_all_v1_put` | PUT | `/notifications/read/all/v1` | oauth | - |
| `notifications_read_v1_put` | PUT | `/notifications/read/v1` | oauth | query:`id` |
| `notifications_waitlist_v1_get` | GET | `/notifications/waitlist/v1` | oauth | query:`id` |
| `profiles_link_v1_delete` | DELETE | `/profiles/link/v1` | oauth | headers:`ITAD-Profile` |
| `profiles_link_v1_put` | PUT | `/profiles/link/v1` | oauth | body |
| `profiles_sync_collection_v1_put` | PUT | `/profiles/sync/collection/v1` | oauth | headers:`ITAD-Profile`, body |
| `profiles_sync_waitlist_v1_put` | PUT | `/profiles/sync/waitlist/v1` | oauth | headers:`ITAD-Profile`, body |
| `user_info_v2` | GET | `/user/info/v2` | oauth | - |
| `user_notes_v1_delete` | DELETE | `/user/notes/v1` | oauth | body |
| `user_notes_v1_get` | GET | `/user/notes/v1` | oauth | - |
| `user_notes_v1_put` | PUT | `/user/notes/v1` | oauth | body |
| `waitlist_games_v1_delete` | DELETE | `/waitlist/games/v1` | oauth | body |
| `waitlist_games_v1_get` | GET | `/waitlist/games/v1` | oauth | - |
| `waitlist_games_v1_put` | PUT | `/waitlist/games/v1` | oauth | body |
| `webhooks_add_v1` | PUT | `/webhooks/v1` | oauth | body |
| `webhooks_delete_v1` | DELETE | `/webhooks/v1` | oauth | body |

---

## 7. Common Errors

- `missing required query/path/header parameter`: Supply the missing field per the docs above
- `requires a request body`: This endpoint must receive a body
- `requires an API Key`: Set `ITAD_API_KEY` or one of the other API key env vars
- `requires an OAuth Token`: Pass `oauthToken` or set an OAuth env var
- `requires an API Key or an OAuth Token`: a `key_or_oauth` tool found neither credential
- `ITAD API request failed (429 ...): Rate limited by ITAD; retry after N seconds`: wait for the `Retry-After` time given. The server refuses further calls locally until then (see 4.1)
- `CALL_BUDGET_EXHAUSTED: no call sent ... Retry in N s.`: the local call budget is used up, or a 429 block is active. No call was sent. Wait N seconds, or lower the number of calls (batch IDs, rely on the cache)
- `NOT_FOUND: ITAD has no game for Steam app id N`: `history_stats` could not map the Steam app id to an ITAD game. Search by title with `games_search_v1` instead
- `ITAD API request timed out after N ms`: ITAD didn't answer in time. Retry, or raise `ITAD_REQUEST_TIMEOUT_MS`
- `ITAD API request failed (4xx/5xx)`: Upstream error or invalid parameters — check the response text
