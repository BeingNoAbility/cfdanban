import type { ResolvedConfig } from "./env.ts";
import { jsonError, sanitizeErrorMessage } from "./http.ts";

const MAX_API_KEY_BYTES = 512;
const MAX_CACHED_KEY_HASHES = 64;
const GATEWAY_RATE_LIMIT_RETRY_AFTER_SECONDS = 5;

const candidateKeyHashCache = new Map<string, Uint8Array>();

export type RateLimitBucket = "dandan" | "bgm";

export interface AuthSuccess {
  ok: true;
  scheme: "bearer" | "x-api-key";
  /** Non-reversible 16-hex-char SHA-256 fingerprint of the authenticated client credential. */
  keyId: string;
}

export interface AuthFailure {
  ok: false;
  response: Response;
}

export type AuthResult = AuthSuccess | AuthFailure;

/**
 * Extension point for future Layer-2 authentication (e.g., Turnstile-minted device JWTs).
 */
export type CustomTokenVerifier = (
  token: string,
  request: Request,
  config: ResolvedConfig,
) => Promise<boolean>;

/**
 * Reject browser cross-origin and web-page requests before authentication or upstream fetches.
 * Native clients (Go net/http, Android Ktor/OkHttp, curl) do not send `Origin` or `Sec-Fetch-*`.
 */
export function blockBrowserRequests(request: Request): Response | null {
  if (request.method === "OPTIONS") {
    return jsonError(403, "cors_not_allowed", "CORS preflight requests are not permitted");
  }

  if (request.headers.has("Origin")) {
    return jsonError(403, "browser_origin_blocked", "Browser origin requests are not permitted");
  }

  if (
    request.headers.has("Sec-Fetch-Mode") ||
    request.headers.has("Sec-Fetch-Site") ||
    request.headers.has("Sec-Fetch-Dest") ||
    request.headers.has("Sec-Fetch-User")
  ) {
    return jsonError(403, "browser_fetch_blocked", "Direct browser requests are not permitted");
  }

  return null;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

/**
 * Isolate-level bounded SHA-256 cache for configured `GATEWAY_API_KEYS` so warm requests hash
 * only the incoming client credential once while still scanning every candidate in constant time.
 */
async function getCachedCandidateKeyHash(candidate: string): Promise<Uint8Array> {
  const cached = candidateKeyHashCache.get(candidate);
  if (cached) return cached;
  const hash = await sha256Bytes(candidate);
  if (candidateKeyHashCache.size >= MAX_CACHED_KEY_HASHES) {
    const oldest = candidateKeyHashCache.keys().next().value;
    if (oldest !== undefined) {
      candidateKeyHashCache.delete(oldest);
    }
  }
  candidateKeyHashCache.set(candidate, hash);
  return hash;
}

function bytesToHexPrefix(bytes: Uint8Array, byteCount: number): string {
  const len = Math.min(byteCount, bytes.length);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeBytesEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Constant-time comparison via SHA-256 pre-hashing (eliminates length leakage) + full XOR scan.
 */
export async function constantTimeStringEquals(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return constantTimeBytesEquals(hashA, hashB);
}

function extractClientCredential(
  request: Request,
):
  | { ok: true; key: string; scheme: "bearer" | "x-api-key" }
  | { ok: false; code: string; message: string } {
  const authHeader = request.headers.get("Authorization")?.trim() ?? "";
  const xApiKey = request.headers.get("X-API-Key")?.trim() ?? "";

  let bearerKey = "";
  if (authHeader !== "") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (!match || !match[1]) {
      return {
        ok: false,
        code: "invalid_auth_header",
        message: "Authorization header must use Bearer <token> format",
      };
    }
    bearerKey = match[1];
  }

  if (bearerKey && xApiKey) {
    if (bearerKey !== xApiKey) {
      return {
        ok: false,
        code: "conflicting_credentials",
        message: "Authorization and X-API-Key headers do not match",
      };
    }
    return { ok: true, key: bearerKey, scheme: "bearer" };
  }

  if (bearerKey) {
    return { ok: true, key: bearerKey, scheme: "bearer" };
  }

  if (xApiKey) {
    return { ok: true, key: xApiKey, scheme: "x-api-key" };
  }

  return {
    ok: false,
    code: "missing_credentials",
    message: "Missing Authorization Bearer token or X-API-Key header",
  };
}

export async function authenticateRequest(
  request: Request,
  config: ResolvedConfig,
  customVerifier?: CustomTokenVerifier,
): Promise<AuthResult> {
  if (config.gatewayApiKeys.length === 0) {
    return {
      ok: false,
      response: jsonError(
        503,
        "gateway_not_configured",
        "Gateway API keys are not configured on the server",
      ),
    };
  }

  const extracted = extractClientCredential(request);
  if (!extracted.ok) {
    return {
      ok: false,
      response: jsonError(401, extracted.code, extracted.message, {
        headers: { "WWW-Authenticate": 'Bearer realm="cfdanban"' },
      }),
    };
  }

  const keyBytes = new TextEncoder().encode(extracted.key);
  if (keyBytes.byteLength > MAX_API_KEY_BYTES) {
    return {
      ok: false,
      response: jsonError(401, "invalid_api_key", "Invalid gateway API key", {
        headers: { "WWW-Authenticate": 'Bearer realm="cfdanban"' },
      }),
    };
  }

  // Hash client credential once, then compare against all cached candidate hashes without early
  // return so key position cannot leak via timing.
  const keyHash = new Uint8Array(await crypto.subtle.digest("SHA-256", keyBytes));
  let matched = false;
  for (const candidate of config.gatewayApiKeys) {
    const candidateHash = await getCachedCandidateKeyHash(candidate);
    if (constantTimeBytesEquals(keyHash, candidateHash)) {
      matched = true;
    }
  }

  if (!matched && customVerifier) {
    matched = await customVerifier(extracted.key, request, config);
  }

  if (!matched) {
    return {
      ok: false,
      response: jsonError(401, "invalid_api_key", "Invalid gateway API key", {
        headers: { "WWW-Authenticate": 'Bearer realm="cfdanban"' },
      }),
    };
  }

  return { ok: true, scheme: extracted.scheme, keyId: bytesToHexPrefix(keyHash, 8) };
}

/**
 * Builds the non-reversible rate-limit subject identifier for `enforceUpstreamRateLimit`.
 * - `rateLimitScope === "ip"` (default): `${keyId}:${ipHash}` where `ipHash` is the first
 *   16 hex chars of SHA-256(CF-Connecting-IP) (or `"local"` when absent in local tests).
 *   Prevents one noisy client sharing a public key from exhausting the bucket for other users.
 * - `rateLimitScope === "key"`: `${keyId}` (shared per-key bucket).
 */
export async function resolveRateLimitSubject(
  request: Request,
  config: ResolvedConfig,
  keyId: string,
): Promise<string> {
  if (config.rateLimitScope === "key") {
    return keyId;
  }
  const rawIp = request.headers.get("CF-Connecting-IP")?.trim() ?? "";
  if (!rawIp) {
    return `${keyId}:local`;
  }
  const ipHash = bytesToHexPrefix(await sha256Bytes(rawIp), 8);
  return `${keyId}:${ipHash}`;
}

/**
 * Optional upstream cache-MISS rate limiter backed by Cloudflare Workers `[[ratelimits]]`.
 * - Clean no-op when `UPSTREAM_RATE_LIMITER` is unbound.
 * - Lazily resolves `${bucket}:${rateLimitSubject}` (hashing `CF-Connecting-IP` only on actual
 *   cache MISSes when the binding is present; never passes raw API keys or raw IPs) and invokes
 *   `.limit()` strictly as an RPC method.
 * - Returns `429` with fixed `Retry-After: 5` (< 15s client severe circuit-breaker threshold).
 * - Fails open with a sanitized warning if the binding throws.
 */
export async function enforceUpstreamRateLimit(
  request: Request,
  config: ResolvedConfig,
  bucket: RateLimitBucket,
  keyId: string,
): Promise<Response | null> {
  const limiter = config.upstreamRateLimiter;
  if (!limiter || typeof limiter.limit !== "function") {
    return null;
  }

  try {
    const rateLimitSubject = await resolveRateLimitSubject(request, config, keyId);
    // Invoke strictly as a method on the RPC binding (never destructure `limit`).
    const outcome = await limiter.limit({ key: `${bucket}:${rateLimitSubject}` });
    if (!outcome?.success) {
      return jsonError(
        429,
        "gateway_rate_limited",
        "Gateway upstream rate limit exceeded",
        { retryAfterSeconds: GATEWAY_RATE_LIMIT_RETRY_AFTER_SECONDS },
      );
    }
    return null;
  } catch (err) {
    console.warn("[cfdanban] rate limiter error", {
      bucket,
      error: sanitizeErrorMessage(err),
    });
    return null;
  }
}
