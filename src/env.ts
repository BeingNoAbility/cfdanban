export interface Env {
  // Required secrets (set via `wrangler secret put` or `.dev.vars`)
  GATEWAY_API_KEYS?: string;
  DANDAN_APP_ID?: string;
  DANDAN_APP_SECRET?: string;

  // Optional Cloudflare Workers Rate Limiting binding (`[[ratelimits]]`; no-op when unbound)
  UPSTREAM_RATE_LIMITER?: RateLimit;

  // Optional configuration vars (from `wrangler.toml`)
  UPSTREAM_USER_AGENT?: string;
  DANDAN_UPSTREAM_ORIGIN?: string;
  BGM_V0_UPSTREAM_ORIGIN?: string;
  BGM_P1_UPSTREAM_ORIGIN?: string;
  BGM_LAIN_UPSTREAM_ORIGIN?: string;

  ENABLE_LAIN_PROXY?: string;
  REWRITE_BGM_IMAGE_URLS?: string;
  ALLOW_PUBLIC_HEALTH?: string;
  RATE_LIMIT_SCOPE?: string;

  DANDAN_HOST?: string;
  BGM_HOST?: string;
  LAIN_HOST?: string;
  CACHE_ORIGIN?: string;

  UPSTREAM_TIMEOUT_MS?: string;
  MAX_IMAGE_BYTES?: string;

  CACHE_VERSION?: string;
  CACHE_TTL_DANDAN_COMMENT?: string;
  CACHE_TTL_DANDAN_SEARCH?: string;
  CACHE_TTL_DANDAN_META?: string;
  CACHE_TTL_BGM_SUBJECT?: string;
  CACHE_TTL_BGM_EPISODES?: string;
  CACHE_TTL_BGM_SEARCH?: string;
  CACHE_TTL_BGM_COMMENTS?: string;
  CACHE_TTL_BGM_REVIEWS?: string;
  CACHE_TTL_BGM_IMAGE?: string;
}

export interface CacheTtlConfig {
  dandanComment: number;
  dandanSearch: number;
  dandanMeta: number;
  bgmSubject: number;
  bgmEpisodes: number;
  bgmSearch: number;
  bgmComments: number;
  bgmReviews: number;
  bgmImage: number;
}

export type RateLimitScope = "ip" | "key";

export interface ResolvedConfig {
  gatewayApiKeys: string[];
  dandanAppId: string;
  dandanAppSecret: string;

  upstreamUserAgent: string;
  dandanUpstreamOrigin: string;
  bgmV0UpstreamOrigin: string;
  bgmP1UpstreamOrigin: string;
  bgmLainUpstreamOrigin: string;

  enableLainProxy: boolean;
  rewriteBgmImageUrls: boolean;
  allowPublicHealth: boolean;
  rateLimitScope: RateLimitScope;

  dandanHost: string;
  bgmHost: string;
  lainHost: string;
  cacheOrigin: string;

  upstreamTimeoutMs: number;
  maxImageBytes: number;

  cacheVersion: string;
  cacheTtl: CacheTtlConfig;
  upstreamRateLimiter?: RateLimit;
}

const DEFAULT_USER_AGENT = "cfdanban/1.0.0 (+https://github.com/BeingNoAbility/cfdanban)";
const MAX_CACHE_TTL_SECONDS = 30 * 24 * 3600; // 30 days

/**
 * Returns true strictly for local loopback hostnames (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

/**
 * Parses an upstream or cache origin URL, enforcing `https:` except for local loopback hosts.
 */
function parseOrigin(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return fallback;
    }
    if (parsed.protocol === "https:") {
      return `${parsed.protocol}//${parsed.host}`;
    }
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return fallback;
}

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Parses an optional hostname binding (e.g. `dandan.example.com` or `https://dandan.example.com:443/`),
 * stripping scheme, port, path, and any trailing FQDN dot.
 */
function parseHost(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    if (parsed.username || parsed.password) {
      return "";
    }
    return parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

function parseKeyList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of raw.split(/[,\r\n]+/)) {
    const key = part.trim();
    if (key.length > 0 && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function parseCacheVersion(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (/^[A-Za-z0-9._-]{1,32}$/.test(trimmed)) {
    return trimmed;
  }
  return "v1";
}

function parseRateLimitScope(raw: string | undefined): RateLimitScope {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "key" ? "key" : "ip";
}

export function resolveConfig(env: Env): ResolvedConfig {
  return {
    gatewayApiKeys: parseKeyList(env.GATEWAY_API_KEYS),
    dandanAppId: (env.DANDAN_APP_ID ?? "").trim(),
    dandanAppSecret: (env.DANDAN_APP_SECRET ?? "").trim(),

    upstreamUserAgent: (env.UPSTREAM_USER_AGENT ?? "").trim() || DEFAULT_USER_AGENT,
    dandanUpstreamOrigin: parseOrigin(env.DANDAN_UPSTREAM_ORIGIN, "https://api.dandanplay.net"),
    bgmV0UpstreamOrigin: parseOrigin(env.BGM_V0_UPSTREAM_ORIGIN, "https://api.bgm.tv"),
    bgmP1UpstreamOrigin: parseOrigin(env.BGM_P1_UPSTREAM_ORIGIN, "https://next.bgm.tv"),
    bgmLainUpstreamOrigin: parseOrigin(env.BGM_LAIN_UPSTREAM_ORIGIN, "https://lain.bgm.tv"),

    enableLainProxy: parseBool(env.ENABLE_LAIN_PROXY, false),
    rewriteBgmImageUrls: parseBool(env.REWRITE_BGM_IMAGE_URLS, false),
    allowPublicHealth: parseBool(env.ALLOW_PUBLIC_HEALTH, false),
    rateLimitScope: parseRateLimitScope(env.RATE_LIMIT_SCOPE),

    dandanHost: parseHost(env.DANDAN_HOST),
    bgmHost: parseHost(env.BGM_HOST),
    lainHost: parseHost(env.LAIN_HOST),
    cacheOrigin: parseOrigin(env.CACHE_ORIGIN, ""),

    upstreamTimeoutMs: parseClampedInt(env.UPSTREAM_TIMEOUT_MS, 10_000, 1_000, 30_000),
    maxImageBytes: parseClampedInt(env.MAX_IMAGE_BYTES, 4 * 1024 * 1024, 64 * 1024, 8 * 1024 * 1024),

    cacheVersion: parseCacheVersion(env.CACHE_VERSION),
    cacheTtl: {
      dandanComment: parseClampedInt(env.CACHE_TTL_DANDAN_COMMENT, 21_600, 0, MAX_CACHE_TTL_SECONDS),
      dandanSearch: parseClampedInt(env.CACHE_TTL_DANDAN_SEARCH, 3_600, 0, MAX_CACHE_TTL_SECONDS),
      dandanMeta: parseClampedInt(env.CACHE_TTL_DANDAN_META, 21_600, 0, MAX_CACHE_TTL_SECONDS),
      bgmSubject: parseClampedInt(env.CACHE_TTL_BGM_SUBJECT, 43_200, 0, MAX_CACHE_TTL_SECONDS),
      bgmEpisodes: parseClampedInt(env.CACHE_TTL_BGM_EPISODES, 3_600, 0, MAX_CACHE_TTL_SECONDS),
      bgmSearch: parseClampedInt(env.CACHE_TTL_BGM_SEARCH, 1_800, 0, MAX_CACHE_TTL_SECONDS),
      bgmComments: parseClampedInt(env.CACHE_TTL_BGM_COMMENTS, 300, 0, MAX_CACHE_TTL_SECONDS),
      bgmReviews: parseClampedInt(env.CACHE_TTL_BGM_REVIEWS, 600, 0, MAX_CACHE_TTL_SECONDS),
      bgmImage: parseClampedInt(env.CACHE_TTL_BGM_IMAGE, 604_800, 0, MAX_CACHE_TTL_SECONDS),
    },
    upstreamRateLimiter: env.UPSTREAM_RATE_LIMITER,
  };
}
