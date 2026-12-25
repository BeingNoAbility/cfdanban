import {
  buildGetCacheKey,
  matchCachedResponse,
  putCachedResponse,
  resolveCacheOrigin,
} from "./cache.ts";
import type { ResolvedConfig } from "./env.ts";
import {
  applySecurityHeaders,
  fetchWithTimeout,
  jsonError,
  logUpstreamWarn,
  parseRetryAfterSeconds,
  readUpstreamBoundedBytes,
} from "./http.ts";

const ALLOWED_IMAGE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
]);

const IMAGE_EXTENSION_RE = /\.(?:png|gif|jpg|jpeg|webp|avif)$/i;

// Exact 54 bangumi/img-proxy presets: P = (100|200|400|600|800|1200) in forms P, 0xP, Px0, PxP.
const LAIN_RESIZE_PRESET =
  "(?:(?:100|200|400|600|800|1200)(?:x(?:0|100|200|400|600|800|1200))?|0x(?:100|200|400|600|800|1200))";

const LAIN_SMILES_RE = /^img\/smiles\/[A-Za-z0-9._/-]+$/;
const LAIN_NO_ICON_RE = /^img\/no_icon(?:_[A-Za-z0-9_-]+)?\.[A-Za-z]+$/;
const LAIN_PIC_RE = /^pic\/(?:photo|user|cover|crt|icon)\/[lcmgs]\/[A-Za-z0-9._/-]+$/;
const LAIN_RESIZE_PIC_RE = new RegExp(
  `^r\\/${LAIN_RESIZE_PRESET}\\/pic\\/(?:photo|user|cover|crt|icon)\\/[lcmgs]\\/[A-Za-z0-9._/-]+$`,
);

const LAIN_QUERY_R_RE = /^\d{1,12}$/;
const LAIN_QUERY_HD_RE = /^[01]$/;

/**
 * Validates Bangumi `lain.bgm.tv` relative asset paths strictly to prevent open-proxy / traversal abuse.
 */
export function validateLainAssetPath(rawRelativePath: string): string | null {
  const len = rawRelativePath.length;
  if (len === 0 || len > 512) return null;
  // Reject percent-encoding, backslashes, double slashes, parent/dot traversal, control chars, or whitespace upfront.
  if (/[%\\\s\x00-\x1f\x7f]/.test(rawRelativePath)) return null;
  if (
    rawRelativePath.startsWith("/") ||
    rawRelativePath.endsWith("/") ||
    rawRelativePath.includes("//") ||
    rawRelativePath.includes("..") ||
    rawRelativePath === "." ||
    rawRelativePath.startsWith("./") ||
    rawRelativePath.endsWith("/.") ||
    rawRelativePath.includes("/./")
  ) {
    return null;
  }

  if (!IMAGE_EXTENSION_RE.test(rawRelativePath)) return null;

  const first = rawRelativePath.charCodeAt(0);
  if (first === 0x72 /* r */) {
    return LAIN_RESIZE_PIC_RE.test(rawRelativePath) ? rawRelativePath : null;
  }
  if (first === 0x70 /* p */) {
    return LAIN_PIC_RE.test(rawRelativePath) ? rawRelativePath : null;
  }
  if (first === 0x69 /* i */) {
    return LAIN_SMILES_RE.test(rawRelativePath) || LAIN_NO_ICON_RE.test(rawRelativePath)
      ? rawRelativePath
      : null;
  }

  return null;
}

function validateLainQueryParams(url: URL): Response | null {
  if (url.search === "") return null;

  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (key !== "r" && key !== "hd") {
      return jsonError(
        400,
        "query_not_allowed",
        "Only optional r and hd query parameters are allowed on image routes",
      );
    }
    if (seen.has(key)) {
      return jsonError(
        400,
        "duplicate_query_param",
        `Duplicate query parameter "${key}" is not allowed on image routes`,
      );
    }
    seen.add(key);
  }

  const rValues = url.searchParams.getAll("r");
  if (rValues.length > 1 || (rValues.length === 1 && !LAIN_QUERY_R_RE.test(rValues[0]!))) {
    return jsonError(400, "invalid_query_param", "Query parameter r must be 1 to 12 digits");
  }

  const hdValues = url.searchParams.getAll("hd");
  if (hdValues.length > 1 || (hdValues.length === 1 && !LAIN_QUERY_HD_RE.test(hdValues[0]!))) {
    return jsonError(400, "invalid_query_param", "Query parameter hd must be 0 or 1");
  }

  return null;
}

export async function handleLainImage(
  request: Request,
  rawRelativePath: string,
  url: URL,
  config: ResolvedConfig,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!config.enableLainProxy) {
    return jsonError(404, "lain_proxy_disabled", "Bangumi image proxy is disabled");
  }

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return jsonError(405, "method_not_allowed", "Use GET or HEAD for image proxy routes", {
      headers: { Allow: "GET, HEAD" },
    });
  }

  const queryError = validateLainQueryParams(url);
  if (queryError) return queryError;

  const cleanPath = validateLainAssetPath(rawRelativePath);
  if (!cleanPath) {
    return jsonError(404, "invalid_image_path", "Image path is not in the Bangumi asset allowlist");
  }

  const ttl = config.cacheTtl.bgmImage;
  const cacheOrigin = resolveCacheOrigin(url, config);
  const cacheKey =
    ttl > 0 ? buildGetCacheKey(cacheOrigin, config.cacheVersion, "lain", `/${cleanPath}`) : null;

  if (cacheKey) {
    const cached = await matchCachedResponse(config.cacheVersion, cacheKey, ttl, request);
    if (cached) {
      if (cached.status === 304) {
        return cached;
      }
      if (method === "HEAD") {
        await cached.body?.cancel().catch(() => {});
        return new Response(null, { status: cached.status, headers: cached.headers });
      }
      return cached;
    }
  }

  const upstreamUrl = `${config.bgmLainUpstreamOrigin}/${cleanPath}`;
  const fetched = await fetchWithTimeout(
    upstreamUrl,
    {
      method,
      headers: {
        Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
        "Accept-Encoding": "identity",
        "User-Agent": config.upstreamUserAgent,
      },
      cf: {
        cacheTtlByStatus: { "200-599": -1 },
      },
    },
    config.upstreamTimeoutMs,
  );
  if (!fetched.ok) {
    logUpstreamWarn("lain", fetched.status, fetched.code);
    return fetched.response;
  }

  const upstreamRes = fetched.response;
  try {
    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", upstreamRes.status, "upstream_redirect_blocked");
      return jsonError(502, "upstream_redirect_blocked", "Image upstream redirect blocked");
    }

    if (upstreamRes.status === 401) {
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", 401, "upstream_auth_failed");
      return jsonError(502, "upstream_auth_failed", "Upstream authentication failed");
    }

    if (upstreamRes.status === 403) {
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", 403, "upstream_forbidden");
      return jsonError(502, "upstream_forbidden", "Upstream rejected gateway request");
    }

    if (upstreamRes.status === 404) {
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(404, "image_not_found", "Image not found on upstream");
    }

    if (upstreamRes.status === 429) {
      const retryAfter = parseRetryAfterSeconds(upstreamRes.headers.get("Retry-After")) ?? 5;
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", 429, "upstream_rate_limited");
      return jsonError(429, "upstream_rate_limited", "Image upstream rate limited", {
        retryAfterSeconds: retryAfter,
      });
    }

    if (upstreamRes.status !== 200) {
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", upstreamRes.status, "upstream_error");
      return jsonError(502, "upstream_error", `Image upstream returned HTTP ${upstreamRes.status}`);
    }

    const rawContentType = (upstreamRes.headers.get("Content-Type") ?? "")
      .split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (!rawContentType || !ALLOWED_IMAGE_CONTENT_TYPES.has(rawContentType)) {
      await upstreamRes.body?.cancel().catch(() => {});
      logUpstreamWarn("lain", 502, "invalid_image_mime");
      return jsonError(
        502,
        "invalid_image_mime",
        "Upstream did not return an allowed image MIME type",
      );
    }

    const hasContentEncoding = upstreamRes.headers.has("Content-Encoding");
    let declaredLength: number | null = null;
    if (!hasContentEncoding) {
      const contentLengthHeader = upstreamRes.headers.get("Content-Length")?.trim();
      if (contentLengthHeader) {
        if (!/^\d+$/.test(contentLengthHeader)) {
          await upstreamRes.body?.cancel().catch(() => {});
          logUpstreamWarn("lain", 502, "invalid_content_length");
          return jsonError(
            502,
            "invalid_content_length",
            "Upstream returned invalid Content-Length",
          );
        }
        const parsedLength = Number.parseInt(contentLengthHeader, 10);
        if (!Number.isSafeInteger(parsedLength) || parsedLength > config.maxImageBytes) {
          await upstreamRes.body?.cancel().catch(() => {});
          logUpstreamWarn("lain", 502, "image_too_large");
          return jsonError(502, "image_too_large", "Upstream image exceeds maximum allowed size");
        }
        declaredLength = parsedLength;
      }
    }

    const headers = applySecurityHeaders(new Headers());
    headers.set("Content-Type", rawContentType);
    headers.set("X-Cache", cacheKey && method === "GET" ? "MISS" : "BYPASS");
    if (ttl > 0) {
      headers.set("Cache-Control", `private, max-age=${ttl}`);
    } else {
      headers.set("Cache-Control", "no-store");
    }
    const etag = upstreamRes.headers.get("ETag");
    if (etag) headers.set("ETag", etag);
    const lastModified = upstreamRes.headers.get("Last-Modified");
    if (lastModified) headers.set("Last-Modified", lastModified);

    if (method === "HEAD") {
      if (declaredLength !== null) {
        headers.set("Content-Length", String(declaredLength));
      }
      await upstreamRes.body?.cancel().catch(() => {});
      return new Response(null, { status: 200, headers });
    }

    const readResult = await readUpstreamBoundedBytes(
      upstreamRes.body,
      config.maxImageBytes,
      fetched,
      {
        preallocLength: declaredLength,
        cancelOnExceed: true,
      },
    );

    if (readResult.status === "exceeded") {
      logUpstreamWarn("lain", 502, "image_too_large");
      return jsonError(502, "image_too_large", "Upstream image exceeds maximum allowed size");
    }
    if (readResult.status === "timeout") {
      logUpstreamWarn("lain", 504, "upstream_timeout");
      return jsonError(504, "upstream_timeout", "Upstream request timed out");
    }
    if (readResult.status === "error") {
      logUpstreamWarn("lain", 502, "upstream_read_error");
      return jsonError(502, "upstream_read_error", "Failed to read upstream image body");
    }

    const imageBytes = readResult.bytes;
    headers.set("Content-Length", String(imageBytes.byteLength));

    const response = new Response(imageBytes, { status: 200, headers });
    if (cacheKey) {
      putCachedResponse(ctx, config.cacheVersion, cacheKey, response, ttl, {
        maxCacheBytes: config.maxImageBytes,
        prebufferedBytes: imageBytes,
      });
    }
    return response;
  } finally {
    fetched.clearTimeout();
  }
}
