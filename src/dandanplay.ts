import {
  buildGetCacheKey,
  matchCachedResponse,
  putCachedResponse,
  resolveCacheOrigin,
} from "./cache.ts";
import type { ResolvedConfig } from "./env.ts";
import {
  buildCleanUpstreamJsonHeaders,
  fetchWithTimeout,
  isStrictJsonContentType,
  jsonError,
  logUpstreamWarn,
  MAX_CACHEABLE_JSON_BYTES,
  parseBooleanParam,
  parseDeclaredContentLength,
  parseIntParam,
  parsePositiveIntId,
  parseRetryAfterSeconds,
  readLimitedTextBody,
  readUpstreamBoundedBytes,
  wrapStreamWithTimeout,
} from "./http.ts";
import { enforceUpstreamRateLimit } from "./security.ts";

const MAX_MATCH_BODY_BYTES = 8 * 1024;
const MAX_COMMENT_INSPECT_BYTES = 4 * 1024;
const MAX_META_INSPECT_BYTES = 32 * 1024;
const INT64_MAX = 9_223_372_036_854_775_807n;

const CANONICAL_MATCH_MODES: Readonly<Record<string, string>> = {
  hashandfilename: "hashAndFileName",
  filenameonly: "fileNameOnly",
  hashonly: "hashOnly",
};

/**
 * Computes DanDanPlay OpenAPI v2 `X-Signature`:
 *   Base64(SHA-256(UTF8(appId + timestamp + path + appSecret)))
 * Note: `path` MUST be the official API path (e.g. `/api/v2/comment/175290003`) WITHOUT query string.
 */
export async function computeDandanplaySignature(
  appId: string,
  timestampSec: number,
  path: string,
  appSecret: string,
): Promise<string> {
  const raw = `${appId}${timestampSec}${path}${appSecret}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function parseNonNegativeInt64Param(raw: string | null): string | null | "invalid" {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (!/^(?:0|[1-9]\d{0,18})$/.test(trimmed)) return "invalid";
  if (BigInt(trimmed) > INT64_MAX) return "invalid";
  return trimmed;
}

interface ValidatedMatchPayload {
  fileName: string;
  fileHash?: string;
  fileSize?: number;
  videoDuration?: number;
  matchMode?: string;
}

function validateMatchPayload(
  rawText: string,
): { ok: true; payload: ValidatedMatchPayload } | { ok: false; response: Response } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: jsonError(400, "invalid_json", "Request body must be valid JSON"),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonError(400, "invalid_payload", "Match payload must be a JSON object"),
    };
  }

  const obj = parsed as Record<string, unknown>;

  // 1. Normalize matchMode case-insensitively first (treating "" / null as omitted).
  let normalizedMatchMode: string | undefined;
  if (obj.matchMode !== undefined && obj.matchMode !== null) {
    if (typeof obj.matchMode !== "string") {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_match_mode",
          "matchMode must be hashAndFileName, fileNameOnly, or hashOnly",
        ),
      };
    }
    const trimmedMode = obj.matchMode.trim();
    if (trimmedMode !== "") {
      const canonical = CANONICAL_MATCH_MODES[trimmedMode.toLowerCase()];
      if (!canonical) {
        return {
          ok: false,
          response: jsonError(
            400,
            "invalid_match_mode",
            "matchMode must be hashAndFileName, fileNameOnly, or hashOnly",
          ),
        };
      }
      normalizedMatchMode = canonical;
    }
  }

  // 2. Validate fileHash (strictly required 32-hex MD5 when matchMode === "hashOnly").
  let normalizedHash: string | undefined;
  if (obj.fileHash !== undefined && obj.fileHash !== null) {
    if (typeof obj.fileHash !== "string") {
      return {
        ok: false,
        response: jsonError(400, "invalid_file_hash", "fileHash must be a string"),
      };
    }
    const trimmedHash = obj.fileHash.trim();
    if (trimmedHash !== "" && !/^[0-9a-fA-F]{32}$/.test(trimmedHash)) {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_file_hash",
          "fileHash must be empty or a 32-character hexadecimal MD5 string",
        ),
      };
    }
    normalizedHash = trimmedHash.toLowerCase();
  }

  if (normalizedMatchMode === "hashOnly") {
    if (!normalizedHash || !/^[0-9a-f]{32}$/.test(normalizedHash)) {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_file_hash",
          "fileHash must be a 32-character hexadecimal MD5 string when matchMode is hashOnly",
        ),
      };
    }
  }

  // 3. Validate fileName (allowed omitted / null / "" when matchMode === "hashOnly").
  let fileName = "";
  if (normalizedMatchMode === "hashOnly") {
    if (obj.fileName !== undefined && obj.fileName !== null) {
      if (typeof obj.fileName !== "string") {
        return {
          ok: false,
          response: jsonError(400, "invalid_file_name", "fileName must be a string"),
        };
      }
      fileName = obj.fileName.trim();
      if (fileName.length > 512) {
        return {
          ok: false,
          response: jsonError(
            400,
            "invalid_file_name",
            "fileName must be at most 512 characters",
          ),
        };
      }
    }
  } else {
    if (typeof obj.fileName !== "string") {
      return {
        ok: false,
        response: jsonError(400, "invalid_file_name", "fileName must be a non-empty string"),
      };
    }
    fileName = obj.fileName.trim();
    if (fileName.length === 0 || fileName.length > 512) {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_file_name",
          "fileName must be between 1 and 512 characters",
        ),
      };
    }
  }

  const payload: ValidatedMatchPayload = { fileName };
  if (normalizedHash !== undefined) {
    payload.fileHash = normalizedHash;
  }

  if (obj.fileSize !== undefined && obj.fileSize !== null) {
    if (
      typeof obj.fileSize !== "number" ||
      !Number.isSafeInteger(obj.fileSize) ||
      obj.fileSize < 0
    ) {
      return {
        ok: false,
        response: jsonError(400, "invalid_file_size", "fileSize must be a non-negative integer"),
      };
    }
    payload.fileSize = obj.fileSize;
  }

  if (obj.videoDuration !== undefined && obj.videoDuration !== null) {
    if (
      typeof obj.videoDuration !== "number" ||
      !Number.isFinite(obj.videoDuration) ||
      obj.videoDuration < 0
    ) {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_video_duration",
          "videoDuration must be a non-negative number",
        ),
      };
    }
    payload.videoDuration = obj.videoDuration;
  }

  if (normalizedMatchMode !== undefined) {
    payload.matchMode = normalizedMatchMode;
  }

  return { ok: true, payload };
}

async function forwardSignedDandanRequest(params: {
  request: Request;
  method: "GET" | "POST";
  upstreamPath: string;
  normalizedQuery: string;
  bodyText?: string;
  cacheTtlSeconds: number;
  maxInspectBytes: number;
  requestUrl: URL;
  config: ResolvedConfig;
  ctx: ExecutionContext;
  keyId: string;
}): Promise<Response> {
  const {
    request,
    method,
    upstreamPath,
    normalizedQuery,
    bodyText,
    cacheTtlSeconds,
    maxInspectBytes,
    requestUrl,
    config,
    ctx,
    keyId,
  } = params;
  const pathAndQuery = normalizedQuery ? `${upstreamPath}?${normalizedQuery}` : upstreamPath;
  const cacheOrigin = resolveCacheOrigin(requestUrl, config);

  let cacheKey: Request | null = null;
  if (method === "GET" && cacheTtlSeconds > 0) {
    cacheKey = buildGetCacheKey(cacheOrigin, config.cacheVersion, "dandan", pathAndQuery);
    const cached = await matchCachedResponse(config.cacheVersion, cacheKey, cacheTtlSeconds);
    if (cached) return cached;
  }

  const rateLimited = await enforceUpstreamRateLimit(request, config, "dandan", keyId);
  if (rateLimited) return rateLimited;

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await computeDandanplaySignature(
    config.dandanAppId,
    timestamp,
    upstreamPath,
    config.dandanAppSecret,
  );

  const upstreamHeaders = new Headers({
    Accept: "application/json",
    "User-Agent": config.upstreamUserAgent,
    "X-AppId": config.dandanAppId,
    "X-Timestamp": String(timestamp),
    "X-Signature": signature,
  });
  if (bodyText !== undefined) {
    upstreamHeaders.set("Content-Type", "application/json; charset=utf-8");
  }

  const upstreamUrl = `${config.dandanUpstreamOrigin}${pathAndQuery}`;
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
    logUpstreamWarn("dandan", fetched.status, fetched.code);
    return fetched.response;
  }

  const upstreamRes = fetched.response;
  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("dandan", upstreamRes.status, "upstream_redirect_blocked");
    return jsonError(502, "upstream_redirect_blocked", "Upstream returned an unexpected redirect");
  }

  if (upstreamRes.status === 401) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("dandan", 401, "upstream_auth_failed");
    return jsonError(502, "upstream_auth_failed", "Upstream authentication failed");
  }

  if (upstreamRes.status === 403) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("dandan", 403, "upstream_forbidden");
    return jsonError(502, "upstream_forbidden", "Upstream rejected gateway request");
  }

  const isJson = isStrictJsonContentType(upstreamRes.headers.get("Content-Type"));

  if (upstreamRes.status === 429) {
    logUpstreamWarn("dandan", 429, "upstream_rate_limited");
    const retryAfter = parseRetryAfterSeconds(upstreamRes.headers.get("Retry-After")) ?? 5;
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(429, "upstream_rate_limited", "Upstream DanDanPlay API rate limited", {
        retryAfterSeconds: retryAfter,
      });
    }
  } else if (upstreamRes.status >= 500) {
    logUpstreamWarn("dandan", upstreamRes.status, "upstream_error");
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(
        502,
        "upstream_error",
        `Upstream DanDanPlay returned HTTP ${upstreamRes.status}`,
      );
    }
  } else if (upstreamRes.status >= 400) {
    if (!isJson) {
      fetched.clearTimeout();
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("dandan", upstreamRes.status, "upstream_client_error");
      return jsonError(
        upstreamRes.status,
        "upstream_client_error",
        `Upstream DanDanPlay returned HTTP ${upstreamRes.status}`,
      );
    }
  } else if (!isJson) {
    fetched.clearTimeout();
    await upstreamRes.body?.cancel().catch(() => {});
    logUpstreamWarn("dandan", upstreamRes.status, "upstream_invalid_content_type");
    return jsonError(
      502,
      "upstream_invalid_content_type",
      "Upstream DanDanPlay did not return a JSON response",
    );
  }

  const declaredLength = parseDeclaredContentLength(upstreamRes.headers);

  // Inspect small cacheable GET 200 JSON responses for DanDanPlay `{ "success": false }` business errors
  // so error payloads are never cached, without parsing multi-MB comment feeds.
  if (
    method === "GET" &&
    cacheKey !== null &&
    upstreamRes.status === 200 &&
    maxInspectBytes > 0 &&
    (declaredLength === null || declaredLength <= maxInspectBytes)
  ) {
    const peekResult = await readUpstreamBoundedBytes(
      upstreamRes.body,
      maxInspectBytes,
      fetched,
      { cancelOnExceed: false },
    );

    if (peekResult.status === "timeout") {
      fetched.clearTimeout();
      logUpstreamWarn("dandan", 504, "upstream_timeout");
      return jsonError(504, "upstream_timeout", "Upstream request timed out");
    }
    if (peekResult.status === "error") {
      fetched.clearTimeout();
      logUpstreamWarn("dandan", 502, "upstream_read_error");
      return jsonError(502, "upstream_read_error", "Failed to read upstream DanDanPlay response");
    }

    if (peekResult.status === "complete") {
      fetched.clearTimeout();
      let parsed: unknown;
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          peekResult.bytes,
        );
        parsed = JSON.parse(text);
      } catch {
        logUpstreamWarn("dandan", 502, "upstream_invalid_json");
        return jsonError(
          502,
          "upstream_invalid_json",
          "Upstream DanDanPlay returned malformed JSON",
        );
      }

      const isBusinessError =
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).success === false;

      if (isBusinessError) {
        const bypassHeaders = buildCleanUpstreamJsonHeaders(upstreamRes, 0, "BYPASS");
        return new Response(peekResult.bytes, {
          status: 200,
          headers: bypassHeaders,
        });
      }

      const cleanHeaders = buildCleanUpstreamJsonHeaders(upstreamRes, cacheTtlSeconds, "MISS");
      const response = new Response(peekResult.bytes, {
        status: 200,
        headers: cleanHeaders,
      });
      putCachedResponse(ctx, config.cacheVersion, cacheKey, response, cacheTtlSeconds, {
        prebufferedBytes: peekResult.bytes,
        requireJsonFraming: true,
      });
      return response;
    }

    // Exceeded inspect limit: stream remaining body directly under active timeout.
    const allowEdgeCache = declaredLength === null || declaredLength <= MAX_CACHEABLE_JSON_BYTES;
    const cleanHeaders = buildCleanUpstreamJsonHeaders(
      upstreamRes,
      cacheTtlSeconds,
      allowEdgeCache ? "MISS" : "BYPASS",
    );
    const passthrough = wrapStreamWithTimeout(
      { kind: "peeked", chunks: peekResult.chunks, reader: peekResult.reader },
      fetched,
    );
    const response = new Response(passthrough, {
      status: 200,
      headers: cleanHeaders,
    });
    if (allowEdgeCache) {
      putCachedResponse(ctx, config.cacheVersion, cacheKey, response, cacheTtlSeconds, {
        requireJsonFraming: true,
      });
    }
    return response;
  }

  const allowEdgeCache =
    Boolean(cacheKey) &&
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

export async function handleDandanplay(
  request: Request,
  subpath: string,
  url: URL,
  config: ResolvedConfig,
  ctx: ExecutionContext,
  keyId = "",
): Promise<Response> {
  if (!config.dandanAppId || !config.dandanAppSecret) {
    return jsonError(
      503,
      "dandanplay_not_configured",
      "DanDanPlay AppID/AppSecret credentials are not configured",
    );
  }

  const method = request.method.toUpperCase();

  // 1. POST /api/v2/match
  if (subpath === "/api/v2/match") {
    if (method !== "POST") {
      return jsonError(405, "method_not_allowed", "Use POST for /api/v2/match", {
        headers: { Allow: "POST" },
      });
    }
    const bodyRead = await readLimitedTextBody(request, MAX_MATCH_BODY_BYTES);
    if (!bodyRead.ok) return bodyRead.response;

    const validated = validateMatchPayload(bodyRead.text);
    if (!validated.ok) return validated.response;

    return forwardSignedDandanRequest({
      method: "POST",
      upstreamPath: "/api/v2/match",
      normalizedQuery: "",
      bodyText: JSON.stringify(validated.payload),
      cacheTtlSeconds: 0,
      maxInspectBytes: 0,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 2. GET /api/v2/comment/:episodeId
  const commentMatch = /^\/api\/v2\/comment\/([^/]+)$/.exec(subpath);
  if (commentMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/comment/:episodeId", {
        headers: { Allow: "GET" },
      });
    }
    const episodeId = parsePositiveIntId(commentMatch[1]!);
    if (!episodeId) {
      return jsonError(400, "invalid_episode_id", "episodeId must be a positive integer");
    }

    const q = new URLSearchParams();
    const chConvert = parseIntParam(url.searchParams.get("chConvert"), 0, 2);
    if (chConvert === "invalid") {
      return jsonError(400, "invalid_ch_convert", "chConvert must be 0, 1, or 2");
    }
    if (chConvert !== null) q.set("chConvert", String(chConvert));

    const from = parseNonNegativeInt64Param(url.searchParams.get("from"));
    if (from === "invalid") {
      return jsonError(
        400,
        "invalid_from",
        "from must be a non-negative 64-bit integer",
      );
    }
    if (from !== null) q.set("from", from);

    const withRelated = parseBooleanParam(url.searchParams.get("withRelated"));
    if (withRelated === "invalid") {
      return jsonError(400, "invalid_with_related", "withRelated must be true or false");
    }
    if (withRelated !== null) q.set("withRelated", withRelated);

    // Bypass edge cache on high-cardinality non-zero incremental `from` cursors.
    const effectiveCacheTtl =
      from !== null && from !== "0" ? 0 : config.cacheTtl.dandanComment;

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: `/api/v2/comment/${episodeId}`,
      normalizedQuery: q.toString(),
      cacheTtlSeconds: effectiveCacheTtl,
      maxInspectBytes: MAX_COMMENT_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 3. GET /api/v2/search/anime
  if (subpath === "/api/v2/search/anime") {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/search/anime", {
        headers: { Allow: "GET" },
      });
    }
    const keyword = (url.searchParams.get("keyword") ?? "").trim();
    if (keyword.length === 0 || keyword.length > 120) {
      return jsonError(
        400,
        "invalid_keyword",
        "keyword query parameter must be between 1 and 120 characters",
      );
    }

    const q = new URLSearchParams();
    q.set("keyword", keyword);

    const rawType = url.searchParams.get("type");
    if (rawType !== null && rawType.trim() !== "") {
      const animeType = rawType.trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(animeType)) {
        return jsonError(400, "invalid_type", "type query parameter contains invalid characters");
      }
      q.set("type", animeType);
    }

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: "/api/v2/search/anime",
      normalizedQuery: q.toString(),
      cacheTtlSeconds: config.cacheTtl.dandanSearch,
      maxInspectBytes: MAX_META_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 4. GET /api/v2/search/episodes
  if (subpath === "/api/v2/search/episodes") {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/search/episodes", {
        headers: { Allow: "GET" },
      });
    }
    const q = new URLSearchParams();
    const anime = (url.searchParams.get("anime") ?? "").trim();
    const episode = (url.searchParams.get("episode") ?? "").trim();
    const rawTmdb = (url.searchParams.get("tmdbId") ?? "").trim();

    if (anime.length > 120) {
      return jsonError(400, "invalid_anime", "anime query parameter must be at most 120 characters");
    }
    if (episode.length > 64) {
      return jsonError(
        400,
        "invalid_episode",
        "episode query parameter must be at most 64 characters",
      );
    }

    let tmdbId: string | null = null;
    if (rawTmdb !== "") {
      tmdbId = parsePositiveIntId(rawTmdb);
      if (!tmdbId) {
        return jsonError(400, "invalid_tmdb_id", "tmdbId must be a positive integer");
      }
    }

    if (!anime && !tmdbId) {
      return jsonError(
        400,
        "missing_search_param",
        "At least one of anime or tmdbId query parameters is required",
      );
    }

    if (anime) q.set("anime", anime);
    if (episode) q.set("episode", episode);
    if (tmdbId) q.set("tmdbId", tmdbId);

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: "/api/v2/search/episodes",
      normalizedQuery: q.toString(),
      cacheTtlSeconds: config.cacheTtl.dandanMeta,
      maxInspectBytes: MAX_META_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 5. GET /api/v2/bangumi/shin (must check before /api/v2/bangumi/:animeId)
  if (subpath === "/api/v2/bangumi/shin") {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/bangumi/shin", {
        headers: { Allow: "GET" },
      });
    }
    const q = new URLSearchParams();
    const filterAdult = parseBooleanParam(url.searchParams.get("filterAdultContent"));
    if (filterAdult === "invalid") {
      return jsonError(
        400,
        "invalid_filter_adult",
        "filterAdultContent must be true or false",
      );
    }
    if (filterAdult !== null) q.set("filterAdultContent", filterAdult);

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: "/api/v2/bangumi/shin",
      normalizedQuery: q.toString(),
      cacheTtlSeconds: config.cacheTtl.dandanMeta,
      maxInspectBytes: MAX_META_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 6. GET /api/v2/bangumi/:animeId
  const bangumiMatch = /^\/api\/v2\/bangumi\/([^/]+)$/.exec(subpath);
  if (bangumiMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/bangumi/:animeId", {
        headers: { Allow: "GET" },
      });
    }
    const animeId = parsePositiveIntId(bangumiMatch[1]!);
    if (!animeId) {
      return jsonError(400, "invalid_anime_id", "animeId must be a positive integer");
    }

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: `/api/v2/bangumi/${animeId}`,
      normalizedQuery: "",
      cacheTtlSeconds: config.cacheTtl.dandanMeta,
      maxInspectBytes: MAX_META_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  // 7. GET /api/v2/related/:episodeId
  const relatedMatch = /^\/api\/v2\/related\/([^/]+)$/.exec(subpath);
  if (relatedMatch) {
    if (method !== "GET") {
      return jsonError(405, "method_not_allowed", "Use GET for /api/v2/related/:episodeId", {
        headers: { Allow: "GET" },
      });
    }
    const episodeId = parsePositiveIntId(relatedMatch[1]!);
    if (!episodeId) {
      return jsonError(400, "invalid_episode_id", "episodeId must be a positive integer");
    }

    return forwardSignedDandanRequest({
      method: "GET",
      upstreamPath: `/api/v2/related/${episodeId}`,
      normalizedQuery: "",
      cacheTtlSeconds: config.cacheTtl.dandanMeta,
      maxInspectBytes: MAX_META_INSPECT_BYTES,
      request,
      requestUrl: url,
      config,
      ctx,
      keyId,
    });
  }

  return jsonError(404, "route_not_found", "DanDanPlay endpoint is not in the read-only allowlist");
}
