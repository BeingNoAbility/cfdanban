import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeDandanplaySignature } from "../src/dandanplay.ts";
import worker from "../src/index.ts";
import {
  createMockCtx,
  createTestEnv,
  installMockEdgeCache,
  type MockCacheStorage,
} from "./helpers.ts";

describe("DanDanPlay v2 signed mirror", () => {
  let cache: MockCacheStorage;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cache = installMockEdgeCache();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("signs POST /dandan/api/v2/match with server secrets and never caches", async () => {
    let capturedUrl = "";
    let capturedHeaders: Headers | null = null;
    let capturedBody = "";

    fetchSpy.mockImplementation(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedHeaders = new Headers(init?.headers);
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ isMatched: true, matches: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const ctx = createMockCtx();
    const res = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          fileName: "Frieren - 01.mkv",
          fileHash: "A".repeat(32),
          fileSize: 123456789,
          matchMode: "hashAndFileName",
          extraJunk: "should-be-dropped",
        }),
      }),
      createTestEnv(),
      ctx,
    );
    await ctx.flush();

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache")).toBe("BYPASS");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(cache.size()).toBe(0);
    expect(capturedUrl).toBe("https://api.dandanplay.net/api/v2/match");
    expect(capturedHeaders!.get("X-AppId")).toBe("uvuapp");
    expect(capturedHeaders!.get("Authorization")).toBeNull();

    const ts = Number(capturedHeaders!.get("X-Timestamp"));
    const expectedSig = await computeDandanplaySignature("uvuapp", ts, "/api/v2/match", "secret123");
    expect(capturedHeaders!.get("X-Signature")).toBe(expectedSig);

    const parsedSent = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedSent).toEqual({
      fileName: "Frieren - 01.mkv",
      fileHash: "a".repeat(32),
      fileSize: 123456789,
      matchMode: "hashAndFileName",
    });
  });

  it("normalizes matchMode case-insensitively and supports hashOnly with omitted/empty fileName", async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    fetchSpy.mockImplementation(async (_url: string, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? "")) as Record<string, unknown>);
      return new Response(JSON.stringify({ isMatched: true, matches: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();

    // PascalCase HashOnly with omitted fileName -> forwards fileName: "" & matchMode: "hashOnly"
    const rHashOnly = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          matchMode: "HashOnly",
          fileHash: "B".repeat(32),
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rHashOnly.status).toBe(200);

    // PascalCase FileNameOnly & empty/null matchMode
    const rFileNameOnly = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          matchMode: "FileNameOnly",
          fileName: "Frieren - 02.mkv",
          fileHash: "",
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rFileNameOnly.status).toBe(200);

    const rEmptyMode = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          matchMode: "",
          fileName: "Frieren - 03.mkv",
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rEmptyMode.status).toBe(200);

    expect(sentPayloads).toEqual([
      { fileName: "", fileHash: "b".repeat(32), matchMode: "hashOnly" },
      { fileName: "Frieren - 02.mkv", fileHash: "", matchMode: "fileNameOnly" },
      { fileName: "Frieren - 03.mkv" },
    ]);

    // hashOnly WITHOUT a valid 32-hex fileHash must fail with 400
    for (const badBody of [
      { matchMode: "hashOnly" },
      { matchMode: "hashOnly", fileHash: "" },
      { matchMode: "HashOnly", fileHash: "not-md5" },
      { matchMode: "bogus", fileName: "a.mkv" },
      { fileName: "", matchMode: "fileNameOnly" },
      { fileName: "a.mkv", fileSize: -1 },
      { fileName: "a.mkv", videoDuration: -5 },
    ]) {
      const badRes = await worker.fetch(
        new Request("https://gw.example.com/dandan/api/v2/match", {
          method: "POST",
          headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
          body: JSON.stringify(badBody),
        }),
        env,
        createMockCtx(),
      );
      expect(badRes.status).toBe(400);
    }
  });

  it("signs comment path without query, uses named cache on canonical origin, and serves edge cache HIT", async () => {
    const upstreamUrls: string[] = [];
    fetchSpy.mockImplementation(async (url: string, init?: RequestInit) => {
      upstreamUrls.push(url);
      const headers = new Headers(init?.headers);
      const ts = Number(headers.get("X-Timestamp"));
      const expected = await computeDandanplaySignature(
        "uvuapp",
        ts,
        "/api/v2/comment/175290003",
        "secret123",
      );
      expect(headers.get("X-Signature")).toBe(expected);
      return new Response(
        JSON.stringify({ count: 1, comments: [{ cid: 1, p: "1,1,16777215", m: "hi" }] }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });

    const env = createTestEnv({ CACHE_ORIGIN: "https://cache-zone.example.com" });
    const ctx1 = createMockCtx();
    const r1 = await worker.fetch(
      new Request(
        "https://gw.example.com/dandan/api/v2/comment/175290003?withRelated=true&chConvert=1&junk=cachebust1",
        { headers: { Authorization: "Bearer desktop-key-alpha" } },
      ),
      env,
      ctx1,
    );
    await ctx1.flush();

    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Cache")).toBe("MISS");
    expect(upstreamUrls[0]).toBe(
      "https://api.dandanplay.net/api/v2/comment/175290003?chConvert=1&withRelated=true",
    );

    // Uses isolated named cache `cfdanban-v1` on canonical same-zone origin (never fake .internal domain)
    expect(cache.cacheNames()).toEqual(["cfdanban-v1"]);
    expect(cache.defaultCache.size()).toBe(0);
    expect(cache.keys()[0]).toBe(
      "https://cache-zone.example.com/__cfdanban_cache/v1/dandan/api/v2/comment/175290003?chConvert=1&withRelated=true",
    );

    // Second request with different key, reversed param order, and different junk query still hits cache!
    const ctx2 = createMockCtx();
    const r2 = await worker.fetch(
      new Request(
        "https://gw.example.com/dandan/api/v2/comment/175290003?chConvert=1&withRelated=true&junk=cachebust2",
        { headers: { Authorization: "Bearer android-key-beta" } },
      ),
      env,
      ctx2,
    );
    await ctx2.flush();

    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Cache")).toBe("HIT");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const json2 = (await r2.json()) as { count: number };
    expect(json2.count).toBe(1);
  });

  it("accepts int64 `from` cursors on comment route and bypasses edge cache for non-zero `from`", async () => {
    const called: string[] = [];
    fetchSpy.mockImplementation(async (url: string) => {
      called.push(url);
      return new Response(JSON.stringify({ count: 0, comments: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();

    // 64-bit max int64 cursor accepted and bypasses cache
    const ctxInt64 = createMockCtx();
    const rInt64 = await worker.fetch(
      new Request(
        "https://gw.example.com/dandan/api/v2/comment/175290003?from=9223372036854775807",
        { headers: { Authorization: "Bearer desktop-key-alpha" } },
      ),
      env,
      ctxInt64,
    );
    await ctxInt64.flush();
    expect(rInt64.status).toBe(200);
    expect(rInt64.headers.get("X-Cache")).toBe("BYPASS");
    expect(rInt64.headers.get("Cache-Control")).toBe("no-store");
    expect(cache.size()).toBe(0);
    expect(called[0]).toBe(
      "https://api.dandanplay.net/api/v2/comment/175290003?from=9223372036854775807",
    );

    // from=0 remains cacheable
    const ctxZero = createMockCtx();
    const rZero = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/comment/175290003?from=0", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxZero,
    );
    await ctxZero.flush();
    expect(rZero.status).toBe(200);
    expect(rZero.headers.get("X-Cache")).toBe("MISS");
    expect(cache.size()).toBe(1);

    // Overflow (> int64 max), negative, and leading zeros rejected with 400
    for (const badFrom of ["9223372036854775808", "-1", "00", "0123", "abc"]) {
      const bad = await worker.fetch(
        new Request(
          `https://gw.example.com/dandan/api/v2/comment/175290003?from=${badFrom}`,
          { headers: { Authorization: "Bearer desktop-key-alpha" } },
        ),
        env,
        createMockCtx(),
      );
      expect(bad.status).toBe(400);
    }
  });

  it("never caches DanDanPlay 200 {success:false} business errors and skips inspection on large comment bodies", async () => {
    const env = createTestEnv();

    // Small 200 {"success": false} business error -> BYPASS, no-store, uncached
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, errorCode: 1001, errorMessage: "rate limit" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const ctxErr = createMockCtx();
    const rErr = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/search/anime?keyword=frieren", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxErr,
    );
    await ctxErr.flush();
    expect(rErr.status).toBe(200);
    expect(rErr.headers.get("X-Cache")).toBe("BYPASS");
    expect(rErr.headers.get("Cache-Control")).toBe("no-store");
    expect(cache.size()).toBe(0);
    expect(await rErr.json()).toEqual({
      success: false,
      errorCode: 1001,
      errorMessage: "rate limit",
    });

    // Large (> 4 KiB) chunked comment feed streams cleanly without failing inspection and caches
    const bigCommentsPayload = JSON.stringify({
      count: 200,
      comments: Array.from({ length: 200 }, (_, i) => ({
        cid: i + 1,
        p: "1.0,1,16777215",
        m: "comment-payload-padding-text",
      })),
    });
    expect(bigCommentsPayload.length).toBeGreaterThan(4096);
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(bigCommentsPayload);
        controller.enqueue(bytes.slice(0, 2048));
        controller.enqueue(bytes.slice(2048));
        controller.close();
      },
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(chunkedStream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const ctxBig = createMockCtx();
    const rBig = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/comment/175290003", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxBig,
    );
    expect(rBig.status).toBe(200);
    expect(rBig.headers.get("X-Cache")).toBe("MISS");
    const parsedBig = (await rBig.json()) as { count: number };
    await ctxBig.flush();
    expect(parsedBig.count).toBe(200);
    expect(cache.size()).toBe(1);

    // JSON response declaring Content-Length > 8 MiB skips edge caching
    cache.clear();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ count: 1, comments: [] }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(9 * 1024 * 1024),
        },
      }),
    );
    const ctxHuge = createMockCtx();
    const rHuge = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/comment/175290004", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxHuge,
    );
    await rHuge.text();
    await ctxHuge.flush();
    expect(rHuge.status).toBe(200);
    expect(rHuge.headers.get("X-Cache")).toBe("BYPASS");
    expect(cache.size()).toBe(0);
  });

  it("validates strict JSON MIME types and handles non-JSON 200/4xx/5xx/429 cleanly", async () => {
    const env = createTestEnv();

    // 200 text/html -> 502 uncached
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>WAF Challenge</html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
    const ctx1 = createMockCtx();
    const rHtml200 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctx1,
    );
    await ctx1.flush();
    expect(rHtml200.status).toBe(502);
    expect(cache.size()).toBe(0);

    // 200 MIME confusion `text/html; profile=json` -> 502 uncached
    fetchSpy.mockResolvedValueOnce(
      new Response("<script>alert(1)</script>", {
        status: 200,
        headers: { "Content-Type": "text/html; profile=json" },
      }),
    );
    const rMimeConfusion = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rMimeConfusion.status).toBe(502);

    // 200 structured JSON MIME `application/problem+json` -> accepted and normalized to literal application/json
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/vnd.api+json; profile=v2" },
      }),
    );
    const rStructured = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17530", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rStructured.status).toBe(200);
    expect(rStructured.headers.get("Content-Type")).toBe("application/json; charset=utf-8");

    // 404 text/html -> preserves 404 status wrapped in jsonError (never 502, never raw HTML)
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>404 Not Found</html>", {
        status: 404,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const r404Html = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/999999", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r404Html.status).toBe(404);
    expect(r404Html.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(((await r404Html.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_client_error",
    );

    // 500 text/html -> 502 upstream_error
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>500</html>", { status: 500, headers: { "Content-Type": "text/html" } }),
    );
    const r500Html = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/999998", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r500Html.status).toBe(502);

    // 429 application/json -> preserves JSON body + Retry-After + no-store
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, errorMessage: "slow down" }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "0" },
      }),
    );
    const r429Json = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/999997", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r429Json.status).toBe(429);
    expect(r429Json.headers.get("Retry-After")).toBe("1"); // Retry-After: 0 clamps to 1, not 5
    expect(r429Json.headers.get("Cache-Control")).toBe("no-store");
    expect(await r429Json.json()).toEqual({ success: false, errorMessage: "slow down" });
  });

  it("handles Cache API match/put rejections gracefully and enforces Age staleness", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const env = createTestEnv({ CACHE_TTL_DANDAN_META: "60" });
    const namedCache = await cache.open("cfdanban-v1");
    namedCache.failNextMatchError = new Error("cache read unavailable");
    namedCache.failNextPutError = new Error("cache write unavailable");

    const ctxFail = createMockCtx();
    const rFail = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxFail,
    );
    await ctxFail.flush();
    expect(rFail.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // Seed cache entry and test Age remaining max-age & stale eviction (C-24)
    const ctxSeed = createMockCtx();
    await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxSeed,
    );
    await ctxSeed.flush();

    const key = namedCache.keys()[0]!;
    namedCache.setAge(key, 25);
    const rFresh = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rFresh.headers.get("X-Cache")).toBe("HIT");
    expect(rFresh.headers.get("Age")).toBeNull();
    expect(rFresh.headers.get("Cache-Control")).toBe("private, max-age=35");

    // Age >= ttl -> treated as stale/MISS
    namedCache.setAge(key, 60);
    const ctxStale = createMockCtx();
    const rStale = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxStale,
    );
    await ctxStale.flush();
    expect(rStale.headers.get("X-Cache")).toBe("MISS");
  });

  it("supports search/anime, search/episodes (tmdbId & anime), bangumi/:id, related/:id, bangumi/shin", async () => {
    const calledPaths: string[] = [];
    fetchSpy.mockImplementation(async (url: string) => {
      calledPaths.push(url);
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();
    const routes = [
      "/dandan/api/v2/search/anime?keyword=%E8%8A%99%E8%8E%89%E8%8E%B2&type=tvseries",
      "/dandan/api/v2/search/episodes?tmdbId=209867",
      "/dandan/api/v2/search/episodes?anime=Frieren&episode=1",
      "/dandan/api/v2/bangumi/17529",
      "/dandan/api/v2/related/175290003",
      "/dandan/api/v2/bangumi/shin?filterAdultContent=true",
    ];

    for (const path of routes) {
      const ctx = createMockCtx();
      const res = await worker.fetch(
        new Request(`https://gw.example.com${path}`, {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        ctx,
      );
      await ctx.flush();
      expect(res.status).toBe(200);
    }

    expect(calledPaths).toEqual([
      "https://api.dandanplay.net/api/v2/search/anime?keyword=%E8%8A%99%E8%8E%89%E8%8E%B2&type=tvseries",
      "https://api.dandanplay.net/api/v2/search/episodes?tmdbId=209867",
      "https://api.dandanplay.net/api/v2/search/episodes?anime=Frieren&episode=1",
      "https://api.dandanplay.net/api/v2/bangumi/17529",
      "https://api.dandanplay.net/api/v2/related/175290003",
      "https://api.dandanplay.net/api/v2/bangumi/shin?filterAdultContent=true",
    ]);
  });

  it("blocks disallowed routes (login, extcomment, write endpoints) and wrong HTTP methods", async () => {
    const env = createTestEnv();

    const notFoundCases = [
      { method: "POST", path: "/dandan/api/v2/login" },
      { method: "GET", path: "/dandan/api/v2/extcomment?url=https://example.com" },
      { method: "GET", path: "/dandan/api/v2/favorite" },
    ];
    for (const c of notFoundCases) {
      const res = await worker.fetch(
        new Request(`https://gw.example.com${c.path}`, {
          method: c.method,
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(404);
    }

    // POST to read-only comment endpoint must return 405
    const postComment = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/comment/175290003", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha" },
        body: "{}",
      }),
      env,
      createMockCtx(),
    );
    expect(postComment.status).toBe(405);
    expect(postComment.headers.get("Allow")).toBe("GET");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects oversized /api/v2/match body (both declared Content-Length and chunked stream) with 413", async () => {
    const env = createTestEnv();
    const hugeBody = JSON.stringify({ fileName: "x".repeat(9000) });

    const r1 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Type": "application/json",
          "Content-Length": String(hugeBody.length),
        },
        body: hugeBody,
      }),
      env,
      createMockCtx(),
    );
    expect(r1.status).toBe(413);

    // Chunked stream without Content-Length header
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(hugeBody);
        controller.enqueue(bytes.slice(0, 4096));
        controller.enqueue(bytes.slice(4096));
        controller.close();
      },
    });
    const r2 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/match", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Type": "application/json",
        },
        body: stream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
        duplex: "half",
      }),
      env,
      createMockCtx(),
    );
    expect(r2.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 503 for /dandan when DANDAN_APP_SECRET is missing while /bgm continues working", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 400602 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const env = createTestEnv({ DANDAN_APP_SECRET: "" });
    const dandanRes = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(dandanRes.status).toBe(503);

    const bgmRes = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(bgmRes.status).toBe(200);
  });

  it("preserves Retry-After (including 0 and past HTTP-date -> 1s) on upstream 429 and blocks redirects", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "12", "Content-Type": "text/plain" },
      }),
    );
    const res429 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      createMockCtx(),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("Retry-After")).toBe("12");
    const body429 = (await res429.json()) as { error: { retryAfterSeconds: number } };
    expect(body429.error.retryAfterSeconds).toBe(12);

    // Past HTTP-date -> clamps to 1s (not 5s fallback)
    fetchSpy.mockResolvedValueOnce(
      new Response("Too many requests", {
        status: 429,
        headers: {
          "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT",
          "Content-Type": "text/plain",
        },
      }),
    );
    const resPast = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      createMockCtx(),
    );
    expect(resPast.status).toBe(429);
    expect(resPast.headers.get("Retry-After")).toBe("1");

    fetchSpy.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: "https://evil.example" } }),
    );
    const res302 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      createMockCtx(),
    );
    expect(res302.status).toBe(502);
  });

  it("maps upstream network failure to 502 and header/body timeouts to 504 with fake timers", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));
    const res502 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      createMockCtx(),
    );
    expect(res502.status).toBe(502);
    expect(((await res502.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_unreachable",
    );

    vi.useFakeTimers();

    // Header stall timeout rejecting with string abort reason ("upstream_timeout")
    let markHeaderFetchEntered!: () => void;
    const headerFetchEntered = new Promise<void>((r) => {
      markHeaderFetchEntered = r;
    });
    fetchSpy.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          markHeaderFetchEntered();
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? "upstream_timeout");
          });
        }),
    );
    const pHeaderTimeout = worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ UPSTREAM_TIMEOUT_MS: "1000" }),
      createMockCtx(),
    );
    await headerFetchEntered;
    await vi.advanceTimersByTimeAsync(1_000);
    const res504 = await pHeaderTimeout;
    expect(res504.status).toBe(504);
    expect(((await res504.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_timeout",
    );

    // Body stall timeout during small-body peek (C-12)
    let markBodyFetchEntered!: () => void;
    const bodyFetchEntered = new Promise<void>((r) => {
      markBodyFetchEntered = r;
    });
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      },
    });
    fetchSpy.mockImplementationOnce(async () => {
      markBodyFetchEntered();
      return new Response(stalledStream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const pBodyTimeout = worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ UPSTREAM_TIMEOUT_MS: "1000" }),
      createMockCtx(),
    );
    await bodyFetchEntered;
    await vi.advanceTimersByTimeAsync(1_000);
    const resBody504 = await pBodyTimeout;
    expect(resBody504.status).toBe(504);
    expect(((await resBody504.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_timeout",
    );
  });

  it("streams passthrough responses containing zero-byte chunks without stalling (V-EDGE-3)", async () => {
    const bigPayload = JSON.stringify({
      count: 100,
      comments: Array.from({ length: 100 }, (_, i) => ({
        cid: i + 1,
        p: "1.0,1,16777215",
        m: "zero-byte-chunk-padding-payload-text",
      })),
    });
    const encoded = new TextEncoder().encode(bigPayload);
    expect(encoded.byteLength).toBeGreaterThan(4096);

    const streamWithEmptyChunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, 4200));
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(encoded.slice(4200));
        controller.close();
      },
    });

    fetchSpy.mockResolvedValueOnce(
      new Response(streamWithEmptyChunks, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const ctx = createMockCtx();
    const res = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/comment/175290099", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv(),
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { count: number };
    await ctx.flush();
    expect(body.count).toBe(100);
    expect(cache.size()).toBe(1);
  });

  it("maps upstream 401/403 to 502 while preserving 400/404/422, and emits strictly sanitized upstream warnings", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = createTestEnv({
      GATEWAY_API_KEYS: "secret-gateway-token-999",
      DANDAN_APP_SECRET: "secret-dandan-app-888",
    });

    // Upstream 401 JSON -> 502 upstream_auth_failed
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "sensitive-upstream-body-leak" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const r401 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/search/anime?keyword=secret_query_word", {
        headers: { Authorization: "Bearer secret-gateway-token-999" },
      }),
      env,
      createMockCtx(),
    );
    expect(r401.status).toBe(502);
    expect(((await r401.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_auth_failed",
    );

    // Upstream 403 HTML -> 502 upstream_forbidden
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>Forbidden upstream body</html>", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const r403 = await worker.fetch(
      new Request("https://gw.example.com/dandan/api/v2/search/anime?keyword=secret_query_word", {
        headers: { Authorization: "Bearer secret-gateway-token-999" },
      }),
      env,
      createMockCtx(),
    );
    expect(r403.status).toBe(502);
    expect(((await r403.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_forbidden",
    );

    // Upstream 400 / 404 / 422 JSON stay passed through intact (not mapped to 502)
    for (const status of [400, 404, 422]) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ errorCode: status, errorMessage: "client err" }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const res = await worker.fetch(
        new Request("https://gw.example.com/dandan/api/v2/bangumi/17529", {
          headers: { Authorization: "Bearer secret-gateway-token-999" },
        }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ errorCode: status, errorMessage: "client err" });
    }

    // Verify logged warnings only contain `{ service, status, code }` — zero secrets, queries, or bodies
    expect(warnSpy).toHaveBeenCalledWith("[cfdanban] upstream issue", {
      service: "dandan",
      status: 401,
      code: "upstream_auth_failed",
    });
    expect(warnSpy).toHaveBeenCalledWith("[cfdanban] upstream issue", {
      service: "dandan",
      status: 403,
      code: "upstream_forbidden",
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain("secret-gateway-token-999");
    expect(serialized).not.toContain("secret-dandan-app-888");
    expect(serialized).not.toContain("secret_query_word");
    expect(serialized).not.toContain("sensitive-upstream-body-leak");
    expect(serialized).not.toContain("Forbidden upstream body");
  });
});
