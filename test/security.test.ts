import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, type Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { routeRequest } from "../src/router.ts";
import { constantTimeStringEquals } from "../src/security.ts";
import { createMockCtx, createTestEnv, installMockEdgeCache } from "./helpers.ts";

describe("Security guards & multi-key authentication", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    installMockEdgeCache();
    fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ id: 400602, name: "Frieren" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("constantTimeStringEquals handles equal, unequal, and different-length strings", async () => {
    expect(await constantTimeStringEquals("secret-a", "secret-a")).toBe(true);
    expect(await constantTimeStringEquals("secret-a", "secret-b")).toBe(false);
    expect(await constantTimeStringEquals("short", "much-longer-secret")).toBe(false);
    expect(await constantTimeStringEquals("", "")).toBe(true);
  });

  it("blocks CORS preflight OPTIONS and never returns Access-Control-Allow-Origin", async () => {
    const ctx = createMockCtx();
    const res = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        method: "OPTIONS",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      ctx,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks browser Origin and all Sec-Fetch-* headers (Mode/Site/Dest/User) even with valid API key", async () => {
    const env = createTestEnv();
    const browserHeadersList: Record<string, string>[] = [
      { Authorization: "Bearer desktop-key-alpha", Origin: "https://pirate-anime.example" },
      { Authorization: "Bearer desktop-key-alpha", "Sec-Fetch-Mode": "cors" },
      { Authorization: "Bearer desktop-key-alpha", "Sec-Fetch-Site": "cross-site" },
      { Authorization: "Bearer desktop-key-alpha", "Sec-Fetch-Dest": "image" },
      { Authorization: "Bearer desktop-key-alpha", "Sec-Fetch-User": "?1" },
    ];

    for (const headers of browserHeadersList) {
      const res = await worker.fetch(
        new Request("https://gw.example.com/bgm/v0/subjects/400602", { headers }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects cleartext http:// on non-loopback hosts, allows loopback, and emits HSTS only on HTTPS", async () => {
    const env = createTestEnv();

    const httpBlocked = await worker.fetch(
      new Request("http://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(httpBlocked.status).toBe(403);
    expect(((await httpBlocked.json()) as { error: { code: string } }).error.code).toBe(
      "https_required",
    );
    expect(httpBlocked.headers.get("Strict-Transport-Security")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Lookalike hostname is still rejected
    const httpLookalike = await worker.fetch(
      new Request("http://localhost.evil.com/health", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(httpLookalike.status).toBe(403);

    // Loopback hosts allowed for local dev without emitting HSTS
    for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) {
      const localRes = await worker.fetch(
        new Request(`http://${host}/health`, {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(localRes.status).toBe(200);
      expect(localRes.headers.get("Strict-Transport-Security")).toBeNull();
    }

    // HTTPS emits HSTS, CSP, and CORP
    const httpsRes = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(httpsRes.status).toBe(200);
    expect(httpsRes.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(httpsRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(httpsRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  });

  it("fails closed with 503 when GATEWAY_API_KEYS is not configured", async () => {
    const res = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer anything" },
      }),
      createTestEnv({ GATEWAY_API_KEYS: "" }),
      createMockCtx(),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("gateway_not_configured");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects missing, malformed, wrong, conflicting, or oversized (>512B) credentials with 401", async () => {
    const env = createTestEnv();
    const badHeaderCases: Record<string, string>[] = [
      {},
      { Authorization: "Basic dXNlcjpwYXNz" },
      { Authorization: "Bearer wrong-key" },
      { "X-API-Key": "wrong-key" },
      { Authorization: "Bearer desktop-key-alpha", "X-API-Key": "android-key-beta" },
      { Authorization: `Bearer ${"k".repeat(513)}` },
      { "X-API-Key": "k".repeat(513) },
    ];

    for (const headers of badHeaderCases) {
      const res = await worker.fetch(
        new Request("https://gw.example.com/bgm/v0/subjects/400602", { headers }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("caches candidate GATEWAY_API_KEYS SHA-256 hashes across warm requests while hashing client key once", async () => {
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    const env = createTestEnv({
      GATEWAY_API_KEYS: "warm-cache-key-1,warm-cache-key-2,warm-cache-key-3",
    });

    // Cold call: 1 hash for client credential + 3 hashes to populate candidate cache = 4
    const r1 = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer warm-cache-key-2" },
      }),
      env,
      createMockCtx(),
    );
    expect(r1.status).toBe(200);
    expect(digestSpy).toHaveBeenCalledTimes(4);

    // Warm call with another valid key: ONLY 1 hash (client credential); all 3 candidates hit cache
    digestSpy.mockClear();
    const r2 = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer warm-cache-key-3" },
      }),
      env,
      createMockCtx(),
    );
    expect(r2.status).toBe(200);
    expect(digestSpy).toHaveBeenCalledTimes(1);

    // Warm call with wrong key: STILL only 1 hash and cleanly rejected with 401
    digestSpy.mockClear();
    const rBad = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer warm-cache-wrong" },
      }),
      env,
      createMockCtx(),
    );
    expect(rBad.status).toBe(401);
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });

  it("accepts Bearer or X-API-Key across multiple configured keys and supports rotation", async () => {
    const env = createTestEnv({ GATEWAY_API_KEYS: "key-v1, key-v2\nkey-v3" });

    const validHeaderCases: Record<string, string>[] = [
      { Authorization: "Bearer key-v1" },
      { "X-API-Key": "key-v2" },
      { Authorization: "Bearer key-v3", "X-API-Key": "key-v3" },
    ];
    for (const headers of validHeaderCases) {
      const res = await worker.fetch(
        new Request("https://gw.example.com/bgm/v0/subjects/400602", { headers }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(200);
    }

    // Revoke key-v1 while keeping key-v2 active
    const rotatedEnv = createTestEnv({ GATEWAY_API_KEYS: "key-v2" });
    const revokedRes = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer key-v1" },
      }),
      rotatedEnv,
      createMockCtx(),
    );
    expect(revokedRes.status).toBe(401);
  });

  it("supports customVerifier fallback hook on routeRequest", async () => {
    const cfg = resolveConfig(createTestEnv({ GATEWAY_API_KEYS: "static-key" }));

    const allowVerifier = vi.fn(async (token: string) => token === "turnstile-jwt-ok");
    const okRes = await routeRequest(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer turnstile-jwt-ok" },
      }),
      cfg,
      createMockCtx(),
      allowVerifier,
    );
    expect(okRes.status).toBe(200);
    expect(allowVerifier).toHaveBeenCalledTimes(1);

    const denyRes = await routeRequest(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer bad-jwt" },
      }),
      cfg,
      createMockCtx(),
      allowVerifier,
    );
    expect(denyRes.status).toBe(401);
  });

  it("strips client auth and cookies before forwarding to upstream", async () => {
    let seenHeaders: Headers | null = null;
    fetchSpy.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ id: 400602 }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": "upstream_sess=leak",
        },
      });
    });

    const res = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "X-API-Key": "desktop-key-alpha",
          Cookie: "client_cookie=secret",
          Referer: "https://internal.local/page",
        },
      }),
      createTestEnv(),
      createMockCtx(),
    );

    expect(res.status).toBe(200);
    expect(seenHeaders!.get("Authorization")).toBeNull();
    expect(seenHeaders!.get("X-API-Key")).toBeNull();
    expect(seenHeaders!.get("Cookie")).toBeNull();
    expect(seenHeaders!.get("Referer")).toBeNull();
    expect(seenHeaders!.get("User-Agent")).toBe("cfdanban-test/1.0.0");
    // Response also strips upstream Set-Cookie and sets security headers
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  });

  it("rejects invalid Content-Length, invalid UTF-8, and broken request body streams", async () => {
    const env = createTestEnv();

    // Non-numeric Content-Length -> 400
    const badCl = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Length": "not-a-number",
        },
        body: "{}",
      }),
      env,
      createMockCtx(),
    );
    expect(badCl.status).toBe(400);
    expect(((await badCl.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_content_length",
    );

    // Invalid UTF-8 bytes -> 400 invalid_utf8
    const badUtf8 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Type": "application/json",
        },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
      env,
      createMockCtx(),
    );
    expect(badUtf8.status).toBe(400);
    expect(((await badUtf8.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_utf8",
    );

    // Failing request body stream -> 400 invalid_body
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("client reset"));
      },
    });
    const badStream = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha" },
        body: brokenStream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
        duplex: "half",
      }),
      env,
      createMockCtx(),
    );
    expect(badStream.status).toBe(400);
    expect(((await badStream.json()) as { error: { code: string } }).error.code).toBe(
      "invalid_body",
    );
  });

  it("handles unexpected worker exceptions with 500, HSTS, and sanitized error logs", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenEnv = {
      get GATEWAY_API_KEYS() {
        throw new Error("boom_config_fault");
      },
    } as unknown as Env;

    const res = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: {
          Authorization: "Bearer super-secret-key-do-not-log",
          "X-API-Key": "super-secret-key-do-not-log",
        },
      }),
      brokenEnv,
      createMockCtx(),
    );

    expect(res.status).toBe(500);
    expect(res.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("internal_error");
    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errSpy.mock.calls[0]);
    expect(logged).toContain("boom_config_fault");
    expect(logged).not.toContain("super-secret-key-do-not-log");
  });

  it("wires optional UPSTREAM_RATE_LIMITER on cache-MISS API routes only, isolates buckets/keys, and fails open safely", async () => {
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.startsWith("https://lain.bgm.tv/")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "image/png", "Content-Length": "3" },
        });
      }
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    // 1. Unbound limiter -> complete no-op
    const rUnbound = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      createMockCtx(),
    );
    expect(rUnbound.status).toBe(200);

    // 2. Bound limiter verifying RPC method `this` binding, bucket/key isolation, and HIT/non-API exemptions
    installMockEdgeCache();
    fetchSpy.mockClear();

    const calls: string[] = [];
    const counts = new Map<string, number>();
    const limiter: RateLimit = {
      async limit(this: unknown, opts: RateLimitOptions): Promise<RateLimitOutcome> {
        // Must be called as a method on the RPC binding (never destructured)
        expect(this).toBe(limiter);
        calls.push(opts.key);
        const next = (counts.get(opts.key) ?? 0) + 1;
        counts.set(opts.key, next);
        return { success: next <= 2 };
      },
    };

    const env = createTestEnv({ UPSTREAM_RATE_LIMITER: limiter });

    // Non-upstream & excluded routes must NEVER invoke .limit()
    for (const req of [
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/dandan", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      // Invalid input (400 / 405 / 413) must NEVER burn rate limit quota
      new Request("https://gw.example.com/dandan/api/v2/bangumi/not-an-id", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/dandan/api/v2/comment/17529", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha" },
        body: "{}",
      }),
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Length": "99999",
        },
        body: "{}",
      }),
    ]) {
      const ctx = createMockCtx();
      await worker.fetch(req, env, ctx);
      await ctx.flush();
    }
    expect(calls).toEqual([]);

    // 2 cold dandan misses (1 GET + 1 POST /match) succeed; cache HIT on GET does NOT call .limit()
    const ctxDd1 = createMockCtx();
    const rDd1 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxDd1,
    );
    await ctxDd1.flush();
    expect(rDd1.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^dandan:[0-9a-f]{16}:local$/);
    expect(calls[0]).not.toContain("desktop-key-alpha");

    // Warm cache HIT on GET /dandan/api/v2/bangumi/17529 -> does NOT call .limit()
    const rDdHit = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rDdHit.status).toBe(200);
    expect(rDdHit.headers.get("X-Cache")).toBe("HIT");
    expect(calls).toHaveLength(1);

    // 2nd cold dandan call (POST /api/v2/match) allowed
    const rMatch1 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "Frieren - 01.mkv" }),
      }),
      env,
      createMockCtx(),
    );
    expect(rMatch1.status).toBe(200);
    expect(calls).toHaveLength(2);

    // 3rd cold dandan call -> 429 gateway_rate_limited with Retry-After: 5 and ZERO upstream fetch
    const fetchCountBeforeDeny = fetchSpy.mock.calls.length;
    const rDenied = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
      }),
      env,
      createMockCtx(),
    );
    expect(rDenied.status).toBe(429);
    expect(rDenied.headers.get("Retry-After")).toBe("5");
    expect(rDenied.headers.get("Cache-Control")).toBe("no-store");
    expect(rDenied.headers.get("X-Cache")).toBe("BYPASS");
    expect(rDenied.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(await rDenied.json()).toEqual({
      error: {
        code: "gateway_rate_limited",
        message: "Gateway upstream rate limit exceeded",
        retryAfterSeconds: 5,
      },
    });
    expect(fetchSpy.mock.calls.length).toBe(fetchCountBeforeDeny);

    // Same shared API key from a DIFFERENT client IP (CF-Connecting-IP) gets its own isolated bucket!
    const rDiffIp = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "CF-Connecting-IP": "203.0.113.42",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
      }),
      env,
      createMockCtx(),
    );
    expect(rDiffIp.status).toBe(200);
    const diffIpCall = calls[calls.length - 1]!;
    expect(diffIpCall).toMatch(/^dandan:[0-9a-f]{16}:[0-9a-f]{16}$/);
    expect(diffIpCall).not.toContain("203.0.113.42");
    expect(diffIpCall).not.toBe(calls[0]);

    // Separate API key (android-key-beta) has its own isolated dandan bucket
    const rOtherKey = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { "X-API-Key": "android-key-beta", "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
      }),
      env,
      createMockCtx(),
    );
    expect(rOtherKey.status).toBe(200);
    const otherKeyCall = calls[calls.length - 1]!;
    expect(otherKeyCall).toMatch(/^dandan:[0-9a-f]{16}:local$/);
    expect(otherKeyCall).not.toBe(calls[0]);
    expect(otherKeyCall).not.toContain("android-key-beta");

    // Explicit RATE_LIMIT_SCOPE="key" uses shared per-key bucket `${bucket}:${keyId}`
    const keyScopeCalls: string[] = [];
    const keyScopeEnv = createTestEnv({
      RATE_LIMIT_SCOPE: "key",
      UPSTREAM_RATE_LIMITER: {
        async limit({ key }) {
          keyScopeCalls.push(key);
          return { success: true };
        },
      },
    });
    const rKeyScope = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "CF-Connecting-IP": "198.51.100.7",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
      }),
      keyScopeEnv,
      createMockCtx(),
    );
    expect(rKeyScope.status).toBe(200);
    expect(keyScopeCalls).toHaveLength(1);
    expect(keyScopeCalls[0]).toMatch(/^dandan:[0-9a-f]{16}$/);

    // Separate bgm bucket for desktop-key-alpha still works, and cached POST search bypasses .limit()
    const ctxBgm1 = createMockCtx();
    const rBgm1 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects?limit=10", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "Frieren" }),
      }),
      env,
      ctxBgm1,
    );
    await ctxBgm1.flush();
    expect(rBgm1.status).toBe(200);
    expect(calls[calls.length - 1]).toMatch(/^bgm:[0-9a-f]{16}:local$/);

    const callsBeforePostHit = calls.length;
    const rBgmHit = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects?limit=10", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "Frieren" }),
      }),
      env,
      createMockCtx(),
    );
    expect(rBgmHit.status).toBe(200);
    expect(rBgmHit.headers.get("X-Cache")).toBe("HIT");
    expect(calls.length).toBe(callsBeforePostHit);

    // 3. Throwing limiter fails open (200) and logs sanitized console.warn without key or keyId
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenLimiter: RateLimit = {
      async limit() {
        throw new Error("ratelimit_rpc_unavailable");
      },
    };
    const rFailOpen = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "Frieren - 03.mkv" }),
      }),
      createTestEnv({ UPSTREAM_RATE_LIMITER: brokenLimiter }),
      createMockCtx(),
    );
    expect(rFailOpen.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnLog = JSON.stringify(warnSpy.mock.calls[0]);
    const keyId = calls[0]!.split(":")[1]!;
    expect(warnLog).toContain("ratelimit_rpc_unavailable");
    expect(warnLog).toContain("dandan");
    expect(warnLog).not.toContain("desktop-key-alpha");
    expect(warnLog).not.toContain(keyId);
  });

  it("lazily hashes CF-Connecting-IP only on cache MISS when UPSTREAM_RATE_LIMITER is bound", async () => {
    installMockEdgeCache();
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ id: 400602 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const limiter: RateLimit = {
      async limit() {
        return { success: true };
      },
    };
    const env = createTestEnv({
      GATEWAY_API_KEYS: "lazy-ip-key-alpha,lazy-ip-key-beta",
      UPSTREAM_RATE_LIMITER: limiter,
    });
    // Warm the isolate-level candidate key hash cache so digest counts measure per-request work cleanly
    await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer lazy-ip-key-alpha" },
      }),
      env,
      createMockCtx(),
    );

    const digestSpy = vi.spyOn(crypto.subtle, "digest");

    // 1. Validation error (400) -> 1 client key digest ONLY (ZERO IP hash)
    digestSpy.mockClear();
    const rBad = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/not-an-id", {
        headers: {
          Authorization: "Bearer lazy-ip-key-alpha",
          "CF-Connecting-IP": "203.0.113.55",
        },
      }),
      env,
      createMockCtx(),
    );
    expect(rBad.status).toBe(400);
    expect(digestSpy).toHaveBeenCalledTimes(1);

    // 2. Cold cache MISS -> 1 client key digest + 1 lazy IP hash = 2 digests
    digestSpy.mockClear();
    const ctxMiss = createMockCtx();
    const rMiss = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: {
          Authorization: "Bearer lazy-ip-key-alpha",
          "CF-Connecting-IP": "203.0.113.55",
        },
      }),
      env,
      ctxMiss,
    );
    await ctxMiss.flush();
    expect(rMiss.status).toBe(200);
    expect(rMiss.headers.get("X-Cache")).toBe("MISS");
    expect(digestSpy).toHaveBeenCalledTimes(2);

    // 3. Warm cache HIT -> 1 client key digest ONLY (ZERO IP hash!)
    digestSpy.mockClear();
    const rHit = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: {
          Authorization: "Bearer lazy-ip-key-alpha",
          "CF-Connecting-IP": "203.0.113.55",
        },
      }),
      env,
      createMockCtx(),
    );
    expect(rHit.status).toBe(200);
    expect(rHit.headers.get("X-Cache")).toBe("HIT");
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });
});
