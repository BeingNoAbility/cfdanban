import {
  buildGetCacheKey,
  buildPostCacheKey,
  matchCachedResponse,
  putCachedResponse,
  resolveCacheOrigin,
  sha256Hex,
} from "./cache.ts";
import { isLoopbackHostname, type ResolvedConfig } from "./env.ts";
import {
  buildCleanUpstreamJsonHeaders,
  canonicalJsonStringify,
  fetchWithTimeout,
  isStrictJsonContentType,
  jsonError,
  logUpstreamWarn,
  MAX_CACHEABLE_JSON_BYTES,
  parseDeclaredContentLength,
  parseIntParam,
  parsePositiveIntId,
  parseRetryAfterSeconds,
  readLimitedTextBody,
  readUpstreamBoundedBytes,
  wrapStreamWithTimeout,
} from "./http.ts";
import { validateLainAssetPath } from "./lain.ts";
import { enforceUpstreamRateLimit } from "./security.ts";

const MAX_BGM_SEARCH_BODY_BYTES = 4 * 1024;
const MAX_REWRITE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_RECURSIVE_REWRITE_DEPTH = 64;

const ALLOWED_SEARCH_SORTS = new Set(["match", "heat", "rank", "score"]);

const ALLOWED_V0_FILTER_KEYS = new Set([
  "type",
  "meta_tags",
  "tag",
  "air_date",
  "rating",
  "rating_count",
  "rank",
  "nsfw",
]);

const ALLOWED_P1_FILTER_KEYS = new Set([
  "type",
  "metaTags",
  "tags",
  "tag",
  "date",
  "rating",
  "ratingCount",
  "rank",
  "nsfw",
]);

const STANDALONE_LAIN_URL_RE = /^(?:https?:)?\/\/lain\.bgm\.tv\/([^?#\s]+)(?:\?[^#\s]*)?$/i;
const BBCODE_LAIN_IMG_RE =
  /(\[img\])(\s*)(?:https?:)?\/\/lain\.bgm\.tv\/([^?#\s\[]+)(?:\?[^#\s\[]*)?(\s*)(\[\/img\])/gi;

function validateBangumiSearchBody(
  rawText: string,
  variant: "v0" | "p1",
): { ok: true; sanitized: Record<string, unknown> } | { ok: false; response: Response } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: jsonError(400, "invalid_json", "Search body must be valid JSON"),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonError(400, "invalid_payload", "Search body must be a JSON object"),
    };
  }

  const obj = parsed as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};

  let kw = "";
  if (obj.keyword !== undefined && obj.keyword !== null) {
    if (typeof obj.keyword !== "string") {
      return {
        ok: false,
        response: jsonError(400, "invalid_keyword", "keyword must be a string"),
      };
    }
    kw = obj.keyword.trim();
    if (kw.length > 120) {
      return {
        ok: false,
        response: jsonError(400, "invalid_keyword", "keyword must be at most 120 characters"),
      };
    }
  }
  sanitized.keyword = kw;

  if (obj.sort !== undefined && obj.sort !== null) {
    if (typeof obj.sort !== "string" || !ALLOWED_SEARCH_SORTS.has(obj.sort)) {
      return {
        ok: false,
        response: jsonError(400, "invalid_sort", "sort must be match, heat, rank, or score"),
      };
    }
    sanitized.sort = obj.sort;
  }

  const allowedFilterKeys = variant === "v0" ? ALLOWED_V0_FILTER_KEYS : ALLOWED_P1_FILTER_KEYS;

  if (obj.filter !== undefined && obj.filter !== null) {
    if (typeof obj.filter !== "object" || Array.isArray(obj.filter)) {
      return {
        ok: false,
        response: jsonError(400, "invalid_filter", "filter must be a JSON object"),
      };
    }
    const rawFilter = obj.filter as Record<string, unknown>;
    const cleanFilter: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawFilter)) {
      if (!allowedFilterKeys.has(key)) continue;
      if (value === undefined || value === null) continue;

      if (key === "type") {
        if (!Array.isArray(value)) {
          return {
            ok: false,
            response: jsonError(
              400,
              "invalid_filter_type",
              "filter.type must be an array of integers between 1 and 6",
            ),
          };
        }
        if (value.length === 0) continue;
        if (
          value.length > 8 ||
          !value.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 6)
        ) {
          return {
            ok: false,
            response: jsonError(
              400,
              "invalid_filter_type",
              "filter.type must be an array of integers between 1 and 6",
            ),
          };
        }
        cleanFilter.type = Array.from(new Set(value)).sort((a, b) => a - b);
      } else if (key === "nsfw") {
        if (typeof value !== "boolean") {
          return {
            ok: false,
            response: jsonError(400, "invalid_filter_nsfw", "filter.nsfw must be a boolean"),
          };
        }
        cleanFilter.nsfw = value;
      } else {
        if (
          !Array.isArray(value) ||
          value.length > 16 ||
          !value.every((item) => typeof item === "string" && item.length <= 64)
        ) {
          return {
            ok: false,
            response: jsonError(
              400,
              "invalid_filter_array",
              `filter.${key} must be an array of short strings`,
            ),
          };
        }
        if (value.length === 0) continue;
        cleanFilter[key] = value;
      }
    }
    if (Object.keys(cleanFilter).length > 0) {
      sanitized.filter = cleanFilter;
    }
  }

  if (kw === "" && !sanitized.filter) {
    return {
      ok: false,
      response: jsonError(
        400,
        "empty_search_query",
        "Search body must include keyword or filter",
      ),
    };
  }

  return { ok: true, sanitized };
}

function resolvePublicLainBase(requestUrl: URL, config: ResolvedConfig): string {
  if (config.lainHost) {
    return `https://${config.lainHost}`;
  }
  const normalizedHost = requestUrl.hostname.toLowerCase().replace(/\.$/, "");
  if (isLoopbackHostname(normalizedHost)) {
    return `${requestUrl.protocol}//${requestUrl.host}/bgm/lain`;
  }
  const portSuffix = requestUrl.port ? `:${requestUrl.port}` : "";
  return `https://${normalizedHost}${portSuffix}/bgm/lain`;
}

function rewriteBbcodeLainImages(str: string, publicLainBase: string): string {
  return str.replace(
    BBCODE_LAIN_IMG_RE,
    (
      fullMatch,
      openTag: string,
      leadWs: string,
      rest: string,
      trailWs: string,
      closeTag: string,
    ) => {
      const clean = validateLainAssetPath(rest);
      if (!clean) return fullMatch;
      return `${openTag}${leadWs}${publicLainBase}/${clean}${trailWs}${closeTag}`;
    },
  );
}

function rewriteLainUrlInStringValue(str: string, publicLainBase: string): string {
  const standalone = STANDALONE_LAIN_URL_RE.exec(str);
  if (standalone) {
    const clean = validateLainAssetPath(standalone[1]!);
    return clean ? `${publicLainBase}/${clean}` : str;
  }

  if (!str.includes("[")) {
    return str;
  }

  return rewriteBbcodeLainImages(str, publicLainBase);
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * O(1) framing check verifying the response looks like a complete JSON object `{...}` or array `[...]`.
 */
function hasValidJsonFraming(rawText: string): boolean {
  const len = rawText.length;
  let start = 0;
  while (start < len && isJsonWhitespace(rawText.charCodeAt(start))) start++;
  let end = len - 1;
  while (end >= start && isJsonWhitespace(rawText.charCodeAt(end))) end--;
  if (end <= start) return false;

  const first = rawText.charCodeAt(start);
  const last = rawText.charCodeAt(end);

  if (first === 0x7b /* { */ && last === 0x7d /* } */) {
    let next = start + 1;
    while (next < end && isJsonWhitespace(rawText.charCodeAt(next))) next++;
    const nextCode = rawText.charCodeAt(next);
    return nextCode === 0x7d /* } */ || nextCode === 0x22 /* " */;
  }

  if (first === 0x5b /* [ */ && last === 0x5d /* ] */) {
    let next = start + 1;
    while (next < end && isJsonWhitespace(rawText.charCodeAt(next))) next++;
    const nextCode = rawText.charCodeAt(next);
    return (
      nextCode === 0x5d /* ] */ ||
      nextCode === 0x7b /* { */ ||
      nextCode === 0x5b /* [ */ ||
      nextCode === 0x22 /* " */ ||
      nextCode === 0x2d /* - */ ||
      (nextCode >= 0x30 && nextCode <= 0x39) /* 0-9 */ ||
      nextCode === 0x74 /* t */ ||
      nextCode === 0x66 /* f */ ||
      nextCode === 0x6e /* n */
    );
  }

  return false;
}

function findNextLainHost(text: string, regex: RegExp, fromIndex: number): number {
  regex.lastIndex = fromIndex;
  const match = regex.exec(text);
  return match ? match.index : -1;
}

/**
 * Linear single-pass JSON-string-token scanner that rewrites allowlisted `lain.bgm.tv`
 * standalone URLs and inline BBCode `[img]...[/img]` URLs without full AST `JSON.parse`/`stringify`.
 * Uses a zero-copy case-insensitive `/lain\.bgm\.tv/gi` search (`lastIndex`, never allocating
 * `rawText.toLowerCase()`). Returns `null` if an unterminated or invalid JSON string token is encountered.
 */
export function rewriteLainUrlsInJsonText(
  rawText: string,
  publicLainBase: string,
): string | null {
  if (!hasValidJsonFraming(rawText)) {
    return null;
  }
  const lainHostRe = /lain\.bgm\.tv/gi;
  let nextLain = findNextLainHost(rawText, lainHostRe, 0);
  if (nextLain === -1) {
    return rawText;
  }

  const len = rawText.length;
  const parts: string[] = [];
  let lastCopyIndex = 0;
  let i = rawText.indexOf('"');
  let nextSlash = rawText.indexOf("\\");

  while (i !== -1) {
    let j = rawText.indexOf('"', i + 1);
    let hasEscape = false;

    if (nextSlash !== -1 && nextSlash <= i) {
      nextSlash = rawText.indexOf("\\", i + 1);
    }

    while (j !== -1 && nextSlash !== -1 && nextSlash < j) {
      hasEscape = true;
      const afterEscape = nextSlash + 2;
      if (afterEscape > len) {
        return null;
      }
      if (nextSlash + 1 === j) {
        j = rawText.indexOf('"', afterEscape);
      }
      nextSlash = rawText.indexOf("\\", afterEscape);
    }

    if (j === -1) {
      return null;
    }

    if (nextLain !== -1 && nextLain <= i) {
      nextLain = findNextLainHost(rawText, lainHostRe, i + 1);
    }

    if (nextLain !== -1 && nextLain < j) {
      // Skip object property keys (followed by optional whitespace then `:`).
      let after = j + 1;
      while (after < len && isJsonWhitespace(rawText.charCodeAt(after))) {
        after++;
      }
      const isObjectKey = after < len && rawText.charCodeAt(after) === 0x3a /* : */;

      if (!isObjectKey) {
        let decoded: string;
        if (hasEscape) {
          try {
            decoded = JSON.parse(rawText.slice(i, j + 1)) as string;
          } catch {
            return null;
          }
        } else {
          decoded = rawText.slice(i + 1, j);
        }

        const standalone = STANDALONE_LAIN_URL_RE.exec(decoded);
        let rewritten = decoded;
        if (standalone) {
          const clean = validateLainAssetPath(standalone[1]!);
          if (clean) {
            rewritten = `${publicLainBase}/${clean}`;
          }
        } else if (decoded.includes("[")) {
          rewritten = rewriteBbcodeLainImages(decoded, publicLainBase);
        }

        if (rewritten !== decoded) {
          parts.push(
            rawText.slice(lastCopyIndex, i),
            standalone ? `"${rewritten}"` : JSON.stringify(rewritten),
          );
          lastCopyIndex = j + 1;
        }
      }
      nextLain = findNextLainHost(rawText, lainHostRe, j + 1);
    }

    i = rawText.indexOf('"', j + 1);
  }

  if (parts.length === 0) {
    return rawText;
  }
  parts.push(rawText.slice(lastCopyIndex));
  return parts.join("");
}

/**
 * Recursively rewrites allowlisted `lain.bgm.tv` image URLs in a parsed JSON value.
 * Preserved for direct helper callers; production `REWRITE_BGM_IMAGE_URLS=true` uses
 * `rewriteLainUrlsInJsonText` to stay well within Workers Free-Tier CPU limits.
 */
export function rewriteLainUrlsInJsonValue(
  value: unknown,
  publicLainBase: string,
  depth = 0,
): unknown {
  if (depth > MAX_RECURSIVE_REWRITE_DEPTH) {
    return value;
  }
  if (typeof value === "string") {
    return rewriteLainUrlInStringValue(value, publicLainBase);
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteLainUrlsInJsonValue(item, publicLainBase, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, k, {
        value: rewriteLainUrlsInJsonValue(v, publicLainBase, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

async function forwardBangumiRequest(params: {
  request: Request;
  method: "GET" | "POST";
  upstreamOrigin: string;
  upstreamPath: string;
  normalizedQuery: string;
  bodyText?: string;
  cacheNamespace: string;
  cacheTtlSeconds: number;
  requestUrl: URL;
  config: ResolvedConfig;
  ctx: ExecutionContext;
  keyId: string;
}): Promise<Response> {
  const {
    request,
    method,
    upstreamOrigin,
    upstreamPath,
    normalizedQuery,
    bodyText,
    cacheNamespace,
    cacheTtlSeconds,
    requestUrl,
    config,
    ctx,
    keyId,
  } = params;

  const shouldRewriteImages = config.rewriteBgmImageUrls && config.enableLainProxy;
  const publicLainBase = shouldRewriteImages ? resolvePublicLainBase(requestUrl, config) : "";
  const effectiveNamespace = shouldRewriteImages
    ? `${cacheNamespace}-rw-${(await sha256Hex(publicLainBase)).slice(0, 16)}`
    : cacheNamespace;

  const pathAndQuery = normalizedQuery ? `${upstreamPath}?${normalizedQuery}` : upstreamPath;
  const cacheOrigin = resolveCacheOrigin(requestUrl, config);

  let cacheKey: Request | null = null;
  if (cacheTtlSeconds > 0) {
    cacheKey =
      method === "POST"
        ? await buildPostCacheKey(
            cacheOrigin,
            config.cacheVersion,
            effectiveNamespace,
            pathAndQuery,
            bodyText ?? "",
          )
        : buildGetCacheKey(cacheOrigin, config.cacheVersion, effectiveNamespace, pathAndQuery);

    const cached = await matchCachedResponse(config.cacheVersion, cacheKey, cacheTtlSeconds);
    if (cached) return cached;
  }

  const rateLimited = await enforceUpstreamRateLimit(request, config, "bgm", keyId);
  if (rateLimited) return rateLimited;

  const upstreamHeaders = new Headers({
    Accept: "application/json",
    "User-Agent": config.upstreamUserAgent,
  });
  if (bodyText !== undefined) {
    upstreamHeaders.set("Content-Type", "application/json; charset=utf-8");
  }

  const upstreamUrl = `${upstreamOrigin}${pathAndQuery}`;
  const fetched = await fetchWithTimeout(
    upstreamUrl,
    {
      method,
      headers: upstreamHeaders,
      body: bodyText,
    },
    config.upstreamTimeoutMs,
  );
  if (!fetched.ok) {
    logUpstreamWarn("bgm", fetched.status, fetched.code);
    return fetched.response;
  }

  const upstreamRes = fetched.response;
  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("bgm", upstreamRes.status, "upstream_redirect_blocked");
    return jsonError(502, "upstream_redirect_blocked", "Upstream returned an unexpected redirect");
  }

  if (upstreamRes.status === 401) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("bgm", 401, "upstream_auth_failed");
    return jsonError(502, "upstream_auth_failed", "Upstream authentication failed");
  }

  if (upstreamRes.status === 403) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("bgm", 403, "upstream_forbidden");
    return jsonError(502, "upstream_forbidden", "Upstream rejected gateway request");
  }

  const isJson = isStrictJsonContentType(upstreamRes.headers.get("Content-Type"));

  if (upstreamRes.status === 429) {
    logUpstreamWarn("bgm", 429, "upstream_rate_limited");
    const retryAfter = parseRetryAfterSeconds(upstreamRes.headers.get("Retry-After")) ?? 5;
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(429, "upstream_rate_limited", "Upstream Bangumi API rate limited", {
        retryAfterSeconds: retryAfter,
      });
    }
  } else if (upstreamRes.status >= 500) {
    logUpstreamWarn("bgm", upstreamRes.status, "upstream_error");
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(502, "upstream_error", `Upstream Bangumi returned HTTP ${upstreamRes.status}`);
    }
  } else if (upstreamRes.status >= 400) {
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("bgm", upstreamRes.status, "upstream_client_error");
      return jsonError(
        upstreamRes.status,
        "upstream_client_error",
        `Upstream Bangumi returned HTTP ${upstreamRes.status}`,
      );
    }
  } else if (!isJson) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("bgm", upstreamRes.status, "upstream_invalid_content_type");
    return jsonError(
      502,
      "upstream_invalid_content_type",
      "Upstream Bangumi did not return a JSON response",
    );
  }

  const declaredLength = parseDeclaredContentLength(upstreamRes.headers);

  if (
    shouldRewriteImages &&
    upstreamRes.status === 200 &&
    (declaredLength === null || declaredLength <= MAX_REWRITE_JSON_BYTES)
  ) {
    const readResult = await readUpstreamBoundedBytes(
      upstreamRes.body,
      MAX_REWRITE_JSON_BYTES,
      fetched,
      { cancelOnExceed: false },
    );

    if (readResult.status === "timeout") {
      fetched.clearTimeout();
      logUpstreamWarn("bgm", 504, "upstream_timeout");
      return jsonError(504, "upstream_timeout", "Upstream request timed out");
    }
    if (readResult.status === "error") {
      fetched.clearTimeout();
      logUpstreamWarn("bgm", 502, "upstream_read_error");
      return jsonError(502, "upstream_read_error", "Failed to read upstream Bangumi response");
    }

    if (readResult.status === "complete") {
      fetched.clearTimeout();
      let rawText: string;
      try {
        rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          readResult.bytes,
        );
      } catch {
        logUpstreamWarn("bgm", 502, "upstream_invalid_json");
        return jsonError(502, "upstream_invalid_json", "Upstream Bangumi returned invalid UTF-8");
      }

      const finalBody = rewriteLainUrlsInJsonText(rawText, publicLainBase);
      if (finalBody === null) {
        logUpstreamWarn("bgm", 502, "upstream_invalid_json");
        return jsonError(502, "upstream_invalid_json", "Upstream Bangumi returned malformed JSON");
      }

      const encodedFinal = new TextEncoder().encode(finalBody);
      const allowEdgeCache =
        Boolean(cacheKey) && encodedFinal.byteLength <= MAX_CACHEABLE_JSON_BYTES;
      const cleanHeaders = buildCleanUpstreamJsonHeaders(
        upstreamRes,
        cacheTtlSeconds,
        allowEdgeCache ? "MISS" : "BYPASS",
      );
      const response = new Response(encodedFinal, {
        status: 200,
        headers: cleanHeaders,
      });

      if (cacheKey && allowEdgeCache) {
        putCachedResponse(ctx, config.cacheVersion, cacheKey, response, cacheTtlSeconds, {
          prebufferedBytes: encodedFinal,
          requireJsonFraming: true,
        });
      }
      return response;
    }

    // Exceeded 2 MiB rewrite cap: fall back to unrewritten passthrough stream under active timeout.
    // Do NOT cache unrewritten payload under the `-rw-` rewritten namespace.
    const cleanHeaders = buildCleanUpstreamJsonHeaders(
      upstreamRes,
      cacheTtlSeconds,
      "BYPASS",
    );
    const passthrough = wrapStreamWithTimeout(
      { kind: "peeked", chunks: readResult.chunks, reader: readResult.reader },
      fetched,
    );
    return new Response(passthrough, {
      status: 200,
      headers: cleanHeaders,
    });
  }

  // When shouldRewriteImages is true and declaredLength > MAX_REWRITE_JSON_BYTES, skip edge caching
  // so unrewritten payloads are never stored under the `-rw-` rewritten namespace.
  const allowEdgeCache =
    Boolean(cacheKey) &&
    !shouldRewriteImages &&
    upstreamRes.status === 200 &&
    (declaredLength === null || declaredLength <= MAX_CACHEABLE_JSON_BYTES);

  const cleanHeaders = buildCleanUpstreamJsonHeaders(
    upstreamRes,
    cacheTtlSeconds,
    allowEdgeCache ? "MISS" : "BYPASS",
  );
  const bodyStream = wrapStreamWithTimeout(
    { kind: "body", body: upstreamRes.body },
    fetched,
  );
  const response = new Response(bodyStream, {
    status: upstreamRes.status,
    headers: cleanHeaders,
  });

  if (cacheKey && allowEdgeCache) {
    putCachedResponse(ctx, config.cacheVersion, cacheKey, response, cacheTtlSeconds, {
      requireJsonFraming: true,
    });
  }

  return response;
}

function buildLimitOffsetQuery(
  url: URL,
  maxLimit: number,
  maxOffset: number,
): { ok: true; params: URLSearchParams } | { ok: false; response: Response } {
  const q = new URLSearchParams();
  const limit = parseIntParam(url.searchParams.get("limit"), 1, maxLimit);
  if (limit === "invalid") {
    return {
      ok: false,
      response: jsonError(400, "invalid_limit", `limit must be an integer between 1 and ${maxLimit}`),
    };
  }
  const offset = parseIntParam(url.searchParams.get("offset"), 0, maxOffset);
  if (offset === "invalid") {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_offset",
        `offset must be an integer between 0 and ${maxOffset}`,
      ),
    };
  }
  if (limit !== null) q.set("limit", String(limit));
  if (offset !== null) q.set("offset", String(offset));
  return { ok: true, params: q };
}

export async function handleBangumi(
  request: Request,
  subpath: string,
  url: URL,
  config: ResolvedConfig,
  ctx: ExecutionContext,
  keyId = "",
): Promise<Response> {
  const method = request.method.toUpperCase();

  // ==================== Bangumi Official v0 (`api.bgm.tv`) ====================

  // 1. POST /v0/search/subjects
  if (subpath === "/v0/search/subjects") {
    if (method !== "POST") {
      return jsonError(405, "method_not_allowed", "Use POST for /v0/search/subjects", {
        headers: { Allow: "POST" },
      });
    }
    const pagination = buildLimitOffsetQuery(url, 50, 10_000);
    if (!pagination.ok) return pagination.response;

    const bodyRead = await readLimitedTextBody(request, MAX_BGM_SEARCH_BODY_BYTES);
    if (!bodyRead.ok) return bodyRead.response;

    const validated = validateBangumiSearchBody(bodyRead.text, "v0");
    if (!validated.ok) return validated.response;

    return forwardBangumiRequest({
      method: "POST",
      upstreamOrigin: config.bgmV0UpstreamOrigin,
      upstreamPath: "/v0/search/subjects",
      normalizedQuery: pagination.params.toString(),
      bodyText: canonicalJsonStringify(validated.sanitized),
      cacheNamespace: "bgm-v0",
      cacheTtlSeconds: config.cacheTtl.bgmSearch,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 2. GET /v0/subjects/:subjectId
  const v0SubjectMatch = /^\/v0\/subjects\/([^/]+)$/.exec(subpath);
  if (v0SubjectMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /v0/subjects/:subjectId", {
        headers: { Allow: "GET" },
      });
    }
    const subjectId = parsePositiveIntId(v0SubjectMatch[1]!);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subjectId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmV0UpstreamOrigin,
      upstreamPath: `/v0/subjects/${subjectId}`,
      normalizedQuery: "",
      cacheNamespace: "bgm-v0",
      cacheTtlSeconds: config.cacheTtl.bgmSubject,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 3. GET /v0/subjects/:subjectId/subjects
  const v0RelatedMatch = /^\/v0\/subjects\/([^/]+)\/subjects$/.exec(subpath);
  if (v0RelatedMatch) {
    if (method !== "GET") {
      return jsonError(
        405,
        "method_not_allowed",
        "Use GET for /v0/subjects/:subjectId/subjects",
        { headers: { Allow: "GET" } },
      );
    }
    const subjectId = parsePositiveIntId(v0RelatedMatch[1]!);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subjectId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmV0UpstreamOrigin,
      upstreamPath: `/v0/subjects/${subjectId}/subjects`,
      normalizedQuery: "",
      cacheNamespace: "bgm-v0",
      cacheTtlSeconds: config.cacheTtl.bgmSubject,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 4. GET /v0/episodes?subject_id=...&type=...&limit=...&offset=...
  if (subpath === "/v0/episodes") {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /v0/episodes", {
        headers: { Allow: "GET" },
      });
    }
    const rawSubjectId = (url.searchParams.get("subject_id") ?? "").trim();
    const subjectId = parsePositiveIntId(rawSubjectId);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subject_id query parameter must be a positive integer");
    }

    const pagination = buildLimitOffsetQuery(url, 200, 100_000);
    if (!pagination.ok) return pagination.response;

    const epType = parseIntParam(url.searchParams.get("type"), 0, 6);
    if (epType === "invalid") {
      return jsonError(400, "invalid_episode_type", "type must be an integer between 0 and 6");
    }

    // Build query params in fixed sorted order for deterministic cache keys.
    const q = new URLSearchParams();
    if (pagination.params.has("limit")) q.set("limit", pagination.params.get("limit")!);
    if (pagination.params.has("offset")) q.set("offset", pagination.params.get("offset")!);
    q.set("subject_id", subjectId);
    if (epType !== null) q.set("type", String(epType));

    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmV0UpstreamOrigin,
      upstreamPath: "/v0/episodes",
      normalizedQuery: q.toString(),
      cacheNamespace: "bgm-v0",
      cacheTtlSeconds: config.cacheTtl.bgmEpisodes,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 5. GET /v0/episodes/:episodeId
  const v0EpisodeMatch = /^\/v0\/episodes\/([^/]+)$/.exec(subpath);
  if (v0EpisodeMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /v0/episodes/:episodeId", {
        headers: { Allow: "GET" },
      });
    }
    const episodeId = parsePositiveIntId(v0EpisodeMatch[1]!);
    if (!episodeId) {
      return jsonError(400, "invalid_episode_id", "episodeId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmV0UpstreamOrigin,
      upstreamPath: `/v0/episodes/${episodeId}`,
      normalizedQuery: "",
      cacheNamespace: "bgm-v0",
      cacheTtlSeconds: config.cacheTtl.bgmEpisodes,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // ==================== Bangumi Next p1 (`next.bgm.tv/p1`) ====================

  // 6. POST /p1/search/subjects
  if (subpath === "/p1/search/subjects") {
    if (method !== "POST") {
      return jsonError(405, "method_not_allowed", "Use POST for /p1/search/subjects", {
        headers: { Allow: "POST" },
      });
    }
    const pagination = buildLimitOffsetQuery(url, 100, 10_000);
    if (!pagination.ok) return pagination.response;

    const bodyRead = await readLimitedTextBody(request, MAX_BGM_SEARCH_BODY_BYTES);
    if (!bodyRead.ok) return bodyRead.response;

    const validated = validateBangumiSearchBody(bodyRead.text, "p1");
    if (!validated.ok) return validated.response;

    return forwardBangumiRequest({
      method: "POST",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: "/p1/search/subjects",
      normalizedQuery: pagination.params.toString(),
      bodyText: canonicalJsonStringify(validated.sanitized),
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmSearch,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 7. GET /p1/subjects/:subjectId
  const p1SubjectMatch = /^\/p1\/subjects\/([^/]+)$/.exec(subpath);
  if (p1SubjectMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /p1/subjects/:subjectId", {
        headers: { Allow: "GET" },
      });
    }
    const subjectId = parsePositiveIntId(p1SubjectMatch[1]!);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subjectId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/subjects/${subjectId}`,
      normalizedQuery: "",
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmSubject,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 8. GET /p1/subjects/:subjectId/episodes
  const p1EpisodesMatch = /^\/p1\/subjects\/([^/]+)\/episodes$/.exec(subpath);
  if (p1EpisodesMatch) {
    if (method !== "GET") {
      return jsonError(
        405,
        "method_not_allowed",
        "Use GET for /p1/subjects/:subjectId/episodes",
        { headers: { Allow: "GET" } },
      );
    }
    const subjectId = parsePositiveIntId(p1EpisodesMatch[1]!);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subjectId must be a positive integer");
    }
    const pagination = buildLimitOffsetQuery(url, 1_000, 100_000);
    if (!pagination.ok) return pagination.response;

    const epType = parseIntParam(url.searchParams.get("type"), 0, 6);
    if (epType === "invalid") {
      return jsonError(400, "invalid_episode_type", "type must be an integer between 0 and 6");
    }

    const q = new URLSearchParams();
    if (pagination.params.has("limit")) q.set("limit", pagination.params.get("limit")!);
    if (pagination.params.has("offset")) q.set("offset", pagination.params.get("offset")!);
    if (epType !== null) q.set("type", String(epType));

    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/subjects/${subjectId}/episodes`,
      normalizedQuery: q.toString(),
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmEpisodes,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 9. GET /p1/episodes/:episodeId/comments
  const p1EpCommentsMatch = /^\/p1\/episodes\/([^/]+)\/comments$/.exec(subpath);
  if (p1EpCommentsMatch) {
    if (method !== "GET") {
      return jsonError(
        405,
        "method_not_allowed",
        "Use GET for /p1/episodes/:episodeId/comments",
        { headers: { Allow: "GET" } },
      );
    }
    const episodeId = parsePositiveIntId(p1EpCommentsMatch[1]!);
    if (!episodeId) {
      return jsonError(400, "invalid_episode_id", "episodeId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/episodes/${episodeId}/comments`,
      normalizedQuery: "",
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmComments,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 10. GET /p1/subjects/:subjectId/reviews
  const p1ReviewsMatch = /^\/p1\/subjects\/([^/]+)\/reviews$/.exec(subpath);
  if (p1ReviewsMatch) {
    if (method !== "GET") {
      return jsonError(
        405,
        "method_not_allowed",
        "Use GET for /p1/subjects/:subjectId/reviews",
        { headers: { Allow: "GET" } },
      );
    }
    const subjectId = parsePositiveIntId(p1ReviewsMatch[1]!);
    if (!subjectId) {
      return jsonError(400, "invalid_subject_id", "subjectId must be a positive integer");
    }
    const pagination = buildLimitOffsetQuery(url, 50, 10_000);
    if (!pagination.ok) return pagination.response;

    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/subjects/${subjectId}/reviews`,
      normalizedQuery: pagination.params.toString(),
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmReviews,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 11. GET /p1/blogs/:blogId
  const p1BlogMatch = /^\/p1\/blogs\/([^/]+)$/.exec(subpath);
  if (p1BlogMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /p1/blogs/:blogId", {
        headers: { Allow: "GET" },
      });
    }
    const blogId = parsePositiveIntId(p1BlogMatch[1]!);
    if (!blogId) {
      return jsonError(400, "invalid_blog_id", "blogId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/blogs/${blogId}`,
      normalizedQuery: "",
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmReviews,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 12. GET /p1/blogs/:blogId/comments
  const p1BlogCommentsMatch = /^\/p1\/blogs\/([^/]+)\/comments$/.exec(subpath);
  if (p1BlogCommentsMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /p1/blogs/:blogId/comments", {
        headers: { Allow: "GET" },
      });
    }
    const blogId = parsePositiveIntId(p1BlogCommentsMatch[1]!);
    if (!blogId) {
      return jsonError(400, "invalid_blog_id", "blogId must be a positive integer");
    }
    return forwardBangumiRequest({
      method: "GET",
      upstreamOrigin: config.bgmP1UpstreamOrigin,
      upstreamPath: `/p1/blogs/${blogId}/comments`,
      normalizedQuery: "",
      cacheNamespace: "bgm-p1",
      cacheTtlSeconds: config.cacheTtl.bgmReviews,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  return jsonError(404, "route_not_found", "Bangumi endpoint is not in the read-only allowlist");
}
