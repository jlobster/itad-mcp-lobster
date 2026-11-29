// HTTP transport for the ITAD API, with the call budget applied to every request.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { parseRetryAfter } from "./budget.js";

export const ITAD_BASE_URL = "https://api.isthereanydeal.com";

export class ItadHttpError extends Error {
  constructor(message, { status, retryAfterSeconds }) {
    super(message);
    this.name = "ItadHttpError";
    this.code = status === 429 ? "RATE_LIMITED" : "ITAD_HTTP_ERROR";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function appendQueryParam(params, key, value) {
  if (value === undefined || value === null) {
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return;
    }

    // The spec's arrays are `explode: false`: one comma-joined value.
    params.set(key, value.join(","));
    return;
  }

  params.set(key, String(value));
}

/**
 * @param {object} options
 * @param {import("./budget.js").CallBudget} options.budget
 * @param {number} options.timeoutMs
 * @param {string} [options.baseUrl]
 */
export function createItadClient({ budget, timeoutMs, baseUrl = ITAD_BASE_URL }) {
  /**
   * Sends one request. Checks and records the call budget first; on a 429, tells the budget.
   * @param {string} path
   * @param {{ method?: string, query?: object, body?: any, headers?: object, onSend?: () => void }} options
   */
  async function request(path, options = {}) {
    const { method = "GET", query = {}, body, headers = {}, onSend } = options;
    const params = new URLSearchParams();

    for (const [key, value] of Object.entries(query)) {
      appendQueryParam(params, key, value);
    }

    const url = `${baseUrl}${path}${params.toString() ? `?${params.toString()}` : ""}`;
    const requestInit = {
      method,
      headers: { ...headers },
    };
    let bodyText;

    if (body !== undefined) {
      bodyText = JSON.stringify(body);
      requestInit.headers["Content-Type"] = "application/json";
      requestInit.headers["Content-Length"] = Buffer.byteLength(bodyText).toString();
      requestInit.body = bodyText;
    }

    // Refuse locally rather than spend a call ITAD would answer with 429. Every sent call counts,
    // whatever the answer, so it is recorded before sending.
    budget.ensureAvailable(1);
    budget.recordCall();
    onSend?.();

    let status;
    let statusText;
    let rawText;
    let retryAfter;

    if ((method === "GET" || method === "HEAD") && bodyText !== undefined) {
      // Some ITAD GET endpoints take a body (internal/exfgls/v1 requires one; deals/v2 accepts one).
      // WHATWG fetch rejects GET/HEAD with a body, so we fall back to raw node:http(s) requests.
      const requestFn = url.startsWith("https:") ? httpsRequest : httpRequest;
      const rawResponse = await new Promise((resolve, reject) => {
        const req = requestFn(url, { method, headers: requestInit.headers, timeout: timeoutMs }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? "",
              rawText: Buffer.concat(chunks).toString("utf8"),
              retryAfter: res.headers["retry-after"],
            });
          });
        });

        req.on("timeout", () => req.destroy(new Error(`ITAD API request timed out after ${timeoutMs} ms`)));
        req.on("error", reject);
        req.write(bodyText);
        req.end();
      });

      status = rawResponse.status;
      statusText = rawResponse.statusText;
      rawText = rawResponse.rawText;
      retryAfter = rawResponse.retryAfter;
    } else {
      let response;
      try {
        response = await fetch(url, { ...requestInit, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") {
          throw new Error(`ITAD API request timed out after ${timeoutMs} ms`);
        }
        throw error;
      }
      status = response.status;
      statusText = response.statusText;
      rawText = await response.text();
      retryAfter = response.headers.get("retry-after") ?? undefined;
    }

    let parsed;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = rawText;
    }

    if (status < 200 || status >= 300) {
      const detail = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
      // On 429 ITAD sends Retry-After (seconds or an HTTP date); surface it so the caller can back off.
      let retryHint = "";
      let retryAfterSeconds = null;
      if (status === 429) {
        retryAfterSeconds = parseRetryAfter(retryAfter);
        budget.record429(retryAfterSeconds);
        const value = retryAfter ? String(retryAfter).trim() : "";
        const when = !value
          ? "the current rate-limit window ends (no Retry-After header sent)"
          : /^\d+$/.test(value)
            ? `${value} seconds`
            : value;
        retryHint = ` Rate limited by ITAD; retry after ${when}. Further calls are refused locally until then.`;
      }
      throw new ItadHttpError(`ITAD API request failed (${status} ${statusText}):${retryHint} ${detail}`, {
        status,
        retryAfterSeconds,
      });
    }

    return parsed;
  }

  return { request };
}
