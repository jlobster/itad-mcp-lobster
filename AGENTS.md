# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Cursor, Copilot, Gemini CLI, etc.) working in this repository.

## Commands

This repo uses **pnpm** (lockfile: `pnpm-lock.yaml`). Use pnpm for every dependency change so the lockfile stays authoritative.

```bash
pnpm install         # install dependencies
pnpm start           # run the MCP server (stdio transport)
pnpm run check       # syntax-check every src/*.js file without running the server
pnpm test            # unit tests (node --test test/): budget, cache, client 429 handling, history_stats
pnpm add <pkg>       # add a dependency (never hand-edit package.json versions)
```

Tests use Node's built-in runner (no dependency) and never call ITAD: they stub `fetch`, use a local HTTP server, and use temp folders for the cache. No linter is configured. Run `pnpm run check` and `pnpm test` before committing. When you add a source file, add it to the `check` script.

The package is named **`itad-mcp-lobster`** (renamed from `itad-mcp`, whose npm name belongs to an unrelated published package). Run the server with `pnpm start` or `node src/index.js`. Never document `npx` or `pnpm exec` for this package: it isn't published, its own `bin` isn't linked into `node_modules/.bin`, and `npx itad-mcp` would run the other project.

npm still works for users (`npm install`, `npm start`), and `package-lock.json` is kept for them. If you change dependencies, regenerate both lockfiles: `pnpm install`, then `npm install --package-lock-only`.

## Hard rule: never write to stdout

The server speaks MCP over **stdio**, so stdout carries the protocol stream. Any stray write to stdout (`console.log`, a library banner, etc.) corrupts the transport and breaks the client connection.

- Use `console.error` for diagnostics.
- Keep `quiet: true` on the `dotenvConfig(...)` call. dotenv 17 logged to stdout by default (fixed in commit `5c351f0`); dotenv 18 logs to stderr, but keep the server silent anyway.
- When adding a dependency, check that it does not print to stdout on import or init.

## Architecture

This MCP server wraps the entire IsThereAnyDeal (ITAD) REST API as MCP tools, one tool per API operation (65 defined, from ITAD API spec **v2.11.0**). 57 are registered by default; the 8 `/internal/*` tools are registered only when `ITAD_ENABLE_INTERNAL_TOOLS` is truthy (see below). It also registers 2 **helper tools** (`history_stats`, `itad_status`) that compute results rather than map to one API operation, so a default server has 59 tools.

| File | Role |
|---|---|
| `src/index.js` | Endpoint table, auth, tool registration, resources, helper tools. Importing it starts the server |
| `src/budget.js` | `CallBudget`: rolling 300 s call count, local refusal, 429 learning |
| `src/cache.js` | `ResponseCache`: on-disk JSON cache in the user cache folder, TTLs per tool |
| `src/itad-client.js` | `createItadClient()`: the HTTP transport (fetch, plus raw `node:http(s)` for GET with a body), budgeted |
| `src/call-runner.js` | `createCallRunner()`: serves a planned call from the cache or sends it, and builds the meta block |
| `src/history-stats.js` | `computeHistoryStats()`: pure history interpretation for `history_stats` |
| `test/` | `node --test` unit tests and the recorded Portal 2 fixtures |

Keep logic that needs tests out of `src/index.js`, because tests cannot import it without starting the server.

### Core data flow

```
MCP Client → tool call → planEndpointCall() [ensureRequiredValues, defaults, applyAuth, cache key]
           → callRunner.run() → cache hit? return : itadClient.request() [budget check + count] → ITAD REST API
```

1. **Tool registration** — The `ENDPOINTS` array drives everything. Tools are registered with `server.registerTool()`, including MCP annotations from `buildToolAnnotations()` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and write/destructive tools get a safety note in their description. Each entry has `{ tool, method, path, summary, auth }`. `ACTIVE_ENDPOINTS` filters out `/internal/*` paths unless `ITAD_ENABLE_INTERNAL_TOOLS` is set, and a `for` loop at the bottom registers those tools using `buildToolInputSchema()` and `buildToolDescription()`.

2. **Input schema** — All API tools share five fields: `pathParams`, `query`, `headers`, `body`, `oauthToken`. `key_or_oauth` tools add `useOAuth`, and cacheable tools (`isCacheableEndpoint()`: read-only, not `oauth`) add `fresh`. Required fields are enforced at runtime (not via Zod `.required()`) by `ensureRequiredValues()`, using three lookup maps (`REQUIRED_QUERY_PARAMS`, `REQUIRED_HEADER_PARAMS`, `REQUIRED_PATH_PARAMS`) and the set `BODY_REQUIRED_TOOLS`.

3. **Auth** — Any caller-supplied `key` query param is stripped first (`stripCredentialQueryParams()`). `applyAuth()` sends the API key as the `ITAD-API-Key` header (never the `key` query param, so it stays out of URLs) or an `Authorization: Bearer` header (oauth). Credentials are read from env vars at request time, not at startup.

4. **HTTP** — `itadClient.request()` (`src/itad-client.js`) uses `fetch` for all methods except GET/HEAD with a body (which WHATWG fetch rejects). That edge case uses `node:http`/`node:https` directly; it serves `internal_exfgls_v1` (body required) and `deals_v2` (body optional). Every request has a timeout (`ITAD_REQUEST_TIMEOUT_MS`, default 30000).

5. **Call budget** — Before each send, `CallBudget.ensureAvailable()` refuses locally (`CALL_BUDGET_EXHAUSTED`) when the rolling 300 s window is full; every sent call is then recorded, whatever ITAD answers. On a 429 the error includes ITAD's `Retry-After`, the budget blocks all calls until it passes, and a 429 after at least 50 calls records that count as the learned limit (`learned-limit.json` in the cache folder, 30 days). Both send paths go through this. A helper that needs several calls checks the whole set first.

6. **Cache** — `planEndpointCall()` builds a cache key (tool, path, normalized query, body; never headers or credentials) only for read-only, non-OAuth calls with no caller headers; `callRunner.run()` (`src/call-runner.js`) serves hits, stores successful answers, and honors `fresh`. TTLs are per tool in `src/cache.js` (`TTL_MS`). Any cache failure is a miss. Every result carries a second content item with the meta block (`callRunner.buildMeta()`).

7. **MCP Resources** — Two resources are registered for agent discoverability:
   - `itad://guide/calling` — Markdown human-readable calling guide
   - `itad://endpoints/index.json` — Machine-readable metadata for every registered tool (helpers marked `helper: true`)

8. **Helper tools** — `HELPER_TOOLS` in `src/index.js` holds their descriptions and annotations; `history_stats` uses `planEndpointCall()` and `callRunner.run()`, so it shares the cache and budget with the API tools, and `computeHistoryStats()` does the math in integer minor units. Helpers are the documented exception to "one tool per API operation" (README Design Principles); add one only when it saves the agent real work or calls.

### Auth types

| `auth` value | Behavior |
|---|---|
| `"key"` | API Key required; sent as the `ITAD-API-Key` header, never in the URL |
| `"key_or_oauth"` | API Key by default; OAuth when `useOAuth: true` or `oauthToken` is passed, or when no key is set. Used by `deals_v2` / `deals_post_v2` (OAuth enables user filters) |
| `"oauth"` | OAuth Bearer token required; `oauthToken` input param takes priority over env var |
| `"none"` | No auth |

### Adding or modifying a tool

All changes flow from the `ENDPOINTS` array plus the four constraint collections. To add a new endpoint:
1. Add an entry to `ENDPOINTS`
2. If it has required params, add to the relevant map (`REQUIRED_QUERY_PARAMS`, etc.)
3. If the body is required, add the tool name to `BODY_REQUIRED_TOOLS`
4. Classify it for the MCP safety annotations, which also decide caching (a read-only, non-`oauth` tool is cached; give it a TTL in `TTL_MS` in `src/cache.js`, or it gets 1 hour): GETs are read-only automatically. A POST that only queries goes in `READ_ONLY_NON_GET_TOOLS`. DELETEs are destructive automatically; any other write that overwrites, replaces or sends account data off-site goes in `DESTRUCTIVE_NON_DELETE_TOOLS`. A write that creates duplicates when repeated goes in `NON_IDEMPOTENT_WRITE_TOOLS`. Getting this wrong means clients won't ask the user before a risky call

No other registration code is needed — the loop handles the rest. If the tool set changes, update every place that states counts or lists tools:
- `docs/CALLING_GUIDE.md`: the intro count, the `fresh` count (section 1), the safety-annotation counts (section 3), the cache TTL table (4.2) and the full tool list (section 6, the only complete list)
- `README.md`: the Design Principles count, the Documentation link to the tool list, the safety-annotation counts (Security section), the internal-tools table, the Helper tools section and the Tool List section
- This file: the Architecture counts and the internal-tools count under Environment variables
- `.env.example`: the internal-tools count

Derive counts from a running server (list the tools over MCP and count by annotation), not by hand.

The calling-guide resource and the server version (`package.json`) are computed at runtime.

Planned, not started: MCP Skills extension support (see README "Roadmap"). It needs the v2 SDK (`@modelcontextprotocol/server`); don't add skills on SDK 1.x, and wait until the extension leaves Beta unless the user asks.

When syncing with a newer ITAD spec, diff `dist/openapi.json` from <https://github.com/isthereanydeal/api> against `ENDPOINTS` (method, path, `operationId` = tool name with `-` → `_`, security, required params), and read its `CHANGELOG.md`.

### Special cases

- `games_info_v2`: `query.id` must be a single string, not an array (enforced explicitly in `ensureRequiredValues`)
- `deals_v2` / `deals_post_v2`: the spec marks `country` optional (default `US`), but the live API returns 400 `Missing data for 'country'` without it. `QUERY_DEFAULTS` fills in `country: "US"` when the caller omits it; the tool description advertises the default. The other country-taking endpoints apply the default themselves (checked 2026-11-23)
- `internal_exfgls_v1`: GET request with a required body — uses raw `node:https` to bypass fetch's restriction
- Query arrays are serialized as comma-joined strings (e.g. `?id=a,b,c`), not repeated params (matches the spec's `explode: false` arrays)
- `/internal/*` tools are opt-in: ITAD documents them as available only for its own services. Keep them gated; the README lists the risks

## Environment variables

Copy `.env.example` to `.env` and populate as needed. `.env` is loaded from the repo root (resolved relative to `src/index.js`, not the cwd); credentials are looked up at request time. Never commit `.env`.

- `ITAD_API_KEY` (recommended) or `ISTHEREANYDEAL_API_KEY` / `APIKEY` / `apikey` — for key-auth endpoints
- `ITAD_OAUTH_TOKEN` or `ISTHEREANYDEAL_OAUTH_TOKEN` — for oauth endpoints (and the deals tools in OAuth mode)
- `ITAD_ENABLE_INTERNAL_TOOLS` — `true`/`1`/`yes`/`on` registers the 8 internal tools. Read once at startup; off by default
- `ITAD_REQUEST_TIMEOUT_MS` — per-request timeout in ms (default 30000). Read once at startup
- `ITAD_CALL_BUDGET` — calls allowed per 5-minute window (default 1000; about 120 suits an account without a verified e-mail). Read once at startup
- `ITAD_CACHE_DIR` — cache folder (default: the OS user cache folder, `itad-mcp-lobster`). Read once at startup. Tests must point it at a temp folder so they never write the user's cache or learned limit

## MCP client config example

```json
{
  "mcpServers": {
    "isthereanydeal": {
      "command": "node",
      "args": ["/path/to/itad-mcp-lobster/src/index.js"],
      "env": {
        "ITAD_API_KEY": "your_api_key"
      }
    }
  }
}
```
