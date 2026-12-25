import { isLoopbackHostname, type ResolvedConfig } from "./env.ts";
import {
  applySecurityHeaders,
  MAX_CACHEABLE_JSON_BYTES,
  parseDeclaredContentLength,
  sanitizeErrorMessage,
} from "./http.ts";

const MAX_IF_NONE_MATCH_BYTES = 256;
const MAX_IF_MODIFIED_SINCE_BYTES = 64;

async function openEdgeCache(cacheVersion: string): Promise<Cache | null> {
  const g = globalThis as unknown as {
    caches?: {
      open?: (cacheName: string) => Promise<Cache>;
      default?: Cache;
    };
  };
  if (typeof g.caches?.open === "function") {
    return await g.caches.open(`cfdanban-${cacheVersion}`);
  }
  return g.caches?.default ?? null;
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Resolves a single canonical same-zone origin for synthetic Cache API keys:
 * 1. Explicit `CACHE_ORIGIN` (if configured)
 * 2. Configured primary custom hostname (`DANDAN_HOST` / `BGM_HOST` / `LAIN_HOST`) over HTTPS
 * 3. Active request hostname over HTTPS (or loopback `protocol//host` for local dev/tests)
 */
export function resolveCacheOrigin(requestUrl: URL, config: ResolvedConfig): string {
  if (config.cacheOrigin) {
    return config.cacheOrigin;
  }
  const primaryHost = config.dandanHost || config.bgmHost || config.lainHost;
  if (primaryHost) {
    return `https://${primaryHost}`;
  }
  const normalizedHost = requestUrl.hostname.toLowerCase().replace(/\.$/, "");
  if (isLoopbackHostname(normalizedHost)) {
    return `${requestUrl.protocol}//${requestUrl.host}`;
  }
  return `https://${normalizedHost}`;
}

/**
 * Builds an auth-free synthetic GET cache key URL on the zone's canonical origin so multiple
 * authorized clients share the same edge cache entry while unauthenticated callers stay blocked.
 */
export function buildGetCacheKey(
  cacheOrigin: string,
  cacheVersion: string,
  namespace: string,
  normalizedPathAndQuery: string,
): Request {
  const suffix = normalizedPathAndQuery.startsWith("/")
    ? normalizedPathAndQuery
    : `/${normalizedPathAndQuery}`;
  return new Request(`${cacheOrigin}/__cfdanban_cache/${cacheVersion}/${namespace}${suffix}`, {
    method: "GET",
  });
}

/**
 * Builds a synthetic GET cache key for canonicalized read-only POST search endpoints.
 */
export async function buildPostCacheKey(
  cacheOrigin: string,
  cacheVersion: string,
  namespace: string,
  normalizedPathAndQuery: string,
  canonicalBody: string,
): Promise<Request> {
  const hash = await sha256Hex(`${normalizedPathAndQuery}\n${canonicalBody}`);
  return new Request(
    `${cacheOrigin}/__cfdanban_cache/${cacheVersion}/${namespace}/post/${hash}`,
    { method: "GET" },
  );
}

function parseAgeSeconds(rawAge: string | null): number {
  if (!rawAge) return 0;
  const trimmed = rawAge.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function buildConditionalLookupRequest(cacheKey: Request, conditionalRequest?: Request): Request {
  if (!conditionalRequest) return cacheKey;
  const encoder = new TextEncoder();
  const lookupHeaders = new Headers();
  let hasConditional = false;

  const ifNoneMatch = conditionalRequest.headers.get("If-None-Match");
  if (ifNoneMatch && encoder.encode(ifNoneMatch).byteLength <= MAX_IF_NONE_MATCH_BYTES) {
    lookupHeaders.set("If-None-Match", ifNoneMatch);
    hasConditional = true;
  }

  const ifModifiedSince = conditionalRequest.headers.get("If-Modified-Since");
  if (
    ifModifiedSince &&
    encoder.encode(ifModifiedSince).byteLength <= MAX_IF_MODIFIED_SINCE_BYTES
  ) {
    lookupHeaders.set("If-Modified-Since", ifModifiedSince);
    hasConditional = true;
  }

  if (!hasConditional) return cacheKey;
  return new Request(cacheKey.url, { method: "GET", headers: lookupHeaders });
}

export async function matchCachedResponse(
  cacheVersion: string,
  cacheKey: Request,
  clientCacheTtlSeconds: number,
  conditionalRequest?: Request,
): Promise<Response | null> {
  if (clientCacheTtlSeconds <= 0) return null;

  try {
    const cache = await openEdgeCache(cacheVersion);
    if (!cache) return null;

    const lookupRequest = buildConditionalLookupRequest(cacheKey, conditionalRequest);
    const cached = await cache.match(lookupRequest);
    if (!cached) return null;

    const age = parseAgeSeconds(cached.headers.get("Age"));
    if (age >= clientCacheTtlSeconds) {
      await cached.body?.cancel().catch(() => {});
      return null;
    }

    const remainingTtl = clientCacheTtlSeconds - age;
    const headers = applySecurityHeaders(new Headers(cached.headers));
    headers.delete("Set-Cookie");
    headers.delete("Age");
    headers.set("X-Cache", "HIT");
    headers.set("Cache-Control", `private, max-age=${remainingTtl}`);

    if (cached.status === 304) {
      await cached.body?.cancel().catch(() => {});
      return new Response(null, {
        status: 304,
        statusText: cached.statusText || "Not Modified",
        headers,
      });
    }

    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  } catch (err) {
    console.warn("[cfdanban] cache.match failed", { error: sanitizeErrorMessage(err) });
    return null;
  }
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * O(1) JSON framing guard on raw UTF-8 bytes so truncated or empty bodies
 * (e.g. from silent premature upstream EOF) are never committed to edge cache.
 */
export function hasValidJsonByteFraming(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  let start = 0;
  while (start < len && isAsciiWhitespace(bytes[start]!)) start++;
  let end = len - 1;
  while (end >= start && isAsciiWhitespace(bytes[end]!)) end--;
  if (end <= start) return false;

  const first = bytes[start]!;
  const last = bytes[end]!;

  if (first === 0x7b /* { */ && last === 0x7d /* } */) {
    let next = start + 1;
    while (next < end && isAsciiWhitespace(bytes[next]!)) next++;
    const nextCode = bytes[next]!;
    return nextCode === 0x7d /* } */ || nextCode === 0x22 /* " */;
  }

  if (first === 0x5b /* [ */ && last === 0x5d /* ] */) {
    let next = start + 1;
    while (next < end && isAsciiWhitespace(bytes[next]!)) next++;
    const nextCode = bytes[next]!;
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

export interface PutCacheOptions {
  maxCacheBytes?: number;
  /** Already-verified complete body bytes — skips `response.clone()` and stream buffering. */
  prebufferedBytes?: Uint8Array;
  /** When true, requires O(1) `{...}` / `[...]` JSON framing before committing to cache. */
  requireJsonFraming?: boolean;
}

function buildCacheableHeaders(
  sourceHeaders: Headers,
  ttlSeconds: number,
  byteLength: number,
): Headers {
  const headers = applySecurityHeaders(new Headers(sourceHeaders));
  headers.delete("Set-Cookie");
  headers.delete("X-Cache");
  headers.delete("Strict-Transport-Security");
  headers.delete("Content-Encoding");
  headers.set("Content-Length", String(byteLength));
  headers.set("Cache-Control", `public, max-age=${ttlSeconds}`);
  return headers;
}

async function readClonedBodyBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        // Fire-and-forget cancel avoids WHATWG ReadableStream.tee() cancel deadlock while client reads.
        void reader.cancel("cache_size_limit_exceeded").catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    console.warn("[cfdanban] cache.put skipped due to stream error", {
      error: sanitizeErrorMessage(err),
    });
    return null;
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function putCachedResponse(
  ctx: ExecutionContext,
  cacheVersion: string,
  cacheKey: Request,
  response: Response,
  ttlSeconds: number,
  options: PutCacheOptions = {},
): void {
  if (ttlSeconds <= 0 || response.status !== 200) return;

  const maxCacheBytes = options.maxCacheBytes ?? MAX_CACHEABLE_JSON_BYTES;
  const requireJsonFraming = options.requireJsonFraming ?? false;

  if (options.prebufferedBytes !== undefined) {
    const bytes = options.prebufferedBytes;
    if (bytes.byteLength > maxCacheBytes) return;
    if (requireJsonFraming && !hasValidJsonByteFraming(bytes)) return;

    const headers = buildCacheableHeaders(response.headers, ttlSeconds, bytes.byteLength);
    const cacheable = new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });

    ctx.waitUntil(
      (async () => {
        try {
          const cache = await openEdgeCache(cacheVersion);
          if (!cache) return;
          await cache.put(cacheKey, cacheable);
        } catch (err) {
          console.warn("[cfdanban] cache.put failed", { error: sanitizeErrorMessage(err) });
        }
      })(),
    );
    return;
  }

  const declaredLength = parseDeclaredContentLength(response.headers);
  if (declaredLength !== null && declaredLength > maxCacheBytes) {
    return;
  }

  let cloned: Response;
  try {
    cloned = response.clone();
  } catch (err) {
    console.warn("[cfdanban] cache.put clone failed", { error: sanitizeErrorMessage(err) });
    return;
  }

  const clonedHeaders = new Headers(cloned.headers);
  const clonedStatus = cloned.status;
  const clonedStatusText = cloned.statusText;

  // Never pass a live teed ReadableStream directly into cache.put(): in workerd, mid-stream
  // aborts/timeouts can commit truncated partial bodies. Buffer & verify completely first.
  ctx.waitUntil(
    (async () => {
      try {
        const bytes = await readClonedBodyBounded(cloned.body, maxCacheBytes);
        if (bytes === null) return;
        if (requireJsonFraming && !hasValidJsonByteFraming(bytes)) {
          return;
        }

        const cache = await openEdgeCache(cacheVersion);
        if (!cache) return;

        const headers = buildCacheableHeaders(clonedHeaders, ttlSeconds, bytes.byteLength);
        const cacheable = new Response(bytes, {
          status: clonedStatus,
          statusText: clonedStatusText,
          headers,
        });
        await cache.put(cacheKey, cacheable);
      } catch (err) {
        console.warn("[cfdanban] cache.put failed", { error: sanitizeErrorMessage(err) });
      }
    })(),
  );
}
