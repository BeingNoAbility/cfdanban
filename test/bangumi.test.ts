import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rewriteLainUrlsInJsonText, rewriteLainUrlsInJsonValue } from "../src/bangumi.ts";
import worker from "../src/index.ts";
import {
  createMockCtx,
  createTestEnv,
  installMockEdgeCache,
  type MockCacheStorage,
} from "./helpers.ts";

describe("Bangumi v0 & Next p1 official mirror", () => {
  let cache: MockCacheStorage;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cache = installMockEdgeCache();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("mirrors POST /bgm/v0/search/subjects with full v0 filter keys (incl. rating_count) and canonical POST caching", async () => {
    const bodies: string[] = [];
    fetchSpy.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.bgm.tv/v0/search/subjects?limit=20&offset=0");
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ data: [{ id: 400602, type: 2 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();
    const ctx1 = createMockCtx();
    const r1 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects?limit=20&offset=0", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          keyword: "芙莉莲",
          sort: "match",
          filter: {
            type: [6, 2],
            rating_count: [">=200"],
            air_date: [">=2023-09-01"],
            meta_tags: ["TV"],
            nsfw: null,
          },
        }),
      }),
      env,
      ctx1,
    );
    await ctx1.flush();
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Cache")).toBe("MISS");
    expect(JSON.parse(bodies[0]!)).toEqual({
      filter: {
        air_date: [">=2023-09-01"],
        meta_tags: ["TV"],
        rating_count: [">=200"],
        type: [2, 6],
      },
      keyword: "芙莉莲",
      sort: "match",
    });

    // Reordered JSON keys & type array hit the exact same canonical POST cache entry!
    const ctx2 = createMockCtx();
    const r2 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects?offset=0&limit=20", {
        method: "POST",
        headers: {
          "X-API-Key": "android-key-beta",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filter: {
            type: [2, 6],
            rating_count: [">=200"],
            meta_tags: ["TV"],
            air_date: [">=2023-09-01"],
          },
          sort: "match",
          keyword: "芙莉莲",
        }),
      }),
      env,
      ctx2,
    );
    await ctx2.flush();
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Cache")).toBe("HIT");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("supports p1 camelCase filter keys, preserves keyword:'' on filter-only search, omits null & empty filter.type:[]", async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    fetchSpy.mockImplementation(async (url: string, init?: RequestInit) => {
      sent.push({
        url,
        body: JSON.parse(String(init?.body ?? "")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();

    // p1 camelCase filter keys + filter-only keyword: "" + limit=100 (C-09, C-10, C-18)
    const rP1 = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/search/subjects?limit=100&offset=0", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          keyword: "",
          sort: null,
          filter: {
            type: [2],
            date: [">=2024-01-01"],
            metaTags: ["TV"],
            tags: ["奇幻"],
            tag: ["冒险"],
            ratingCount: [">=100"],
            nsfw: null,
            // v0-only key should be ignored on p1
            air_date: [">=1999-01-01"],
          },
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rP1.status).toBe(200);
    expect(sent[0]).toEqual({
      url: "https://next.bgm.tv/p1/search/subjects?limit=100&offset=0",
      body: {
        filter: {
          date: [">=2024-01-01"],
          metaTags: ["TV"],
          ratingCount: [">=100"],
          tag: ["冒险"],
          tags: ["奇幻"],
          type: [2],
        },
        keyword: "",
      },
    });

    // Explicit null keyword + filter.type: [] omitted when keyword present
    const rNulls = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          keyword: "Frieren",
          filter: { type: [], nsfw: null },
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rNulls.status).toBe(200);
    expect(sent[1]!.body).toEqual({ keyword: "Frieren" });

    // Omitted keyword with filter still emits keyword: "" for v0
    const rFilterOnly = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({
          keyword: null,
          filter: { type: [2], tag: ["原创"] },
        }),
      }),
      env,
      createMockCtx(),
    );
    expect(rFilterOnly.status).toBe(200);
    expect(sent[2]!.body).toEqual({
      filter: { tag: ["原创"], type: [2] },
      keyword: "",
    });

    // Empty keyword + empty filter.type: [] or all-null filters -> 400 empty_search_query
    for (const badPayload of [
      { keyword: "", filter: { type: [] } },
      { keyword: null, filter: { nsfw: null } },
      { keyword: "   " },
    ]) {
      const bad = await worker.fetch(
        new Request("https://gw.example.com/bgm/v0/search/subjects", {
          method: "POST",
          headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
          body: JSON.stringify(badPayload),
        }),
        env,
        createMockCtx(),
      );
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: { code: string } }).error.code).toBe(
        "empty_search_query",
      );
    }

    // p1 search limit=101 rejected; v0 search limit=51 rejected
    const badP1Limit = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/search/subjects?limit=101", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "Frieren" }),
      }),
      env,
      createMockCtx(),
    );
    expect(badP1Limit.status).toBe(400);

    const badV0Limit = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects?limit=51", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "Frieren" }),
      }),
      env,
      createMockCtx(),
    );
    expect(badV0Limit.status).toBe(400);
  });

  it("mirrors all whitelisted Bangumi v0 and Next p1 read-only endpoints including p1 episodes limit=1000", async () => {
    const called: string[] = [];
    fetchSpy.mockImplementation(async (url: string) => {
      called.push(url);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const env = createTestEnv();
    const requests: Request[] = [
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/v0/subjects/400602/subjects", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request(
        "https://gw.example.com/bgm/v0/episodes?subject_id=400602&type=0&limit=100&offset=0",
        { headers: { Authorization: "Bearer desktop-key-alpha" } },
      ),
      new Request("https://gw.example.com/bgm/v0/episodes/1670640", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/search/subjects?limit=10&offset=0", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "Frieren", filter: { type: [2] } }),
      }),
      new Request("https://gw.example.com/bgm/p1/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/subjects/400602/episodes?limit=1000&offset=0", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/subjects/400602/reviews?limit=20&offset=0", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/blogs/5001", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      new Request("https://gw.example.com/bgm/p1/blogs/5001/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
    ];

    for (const req of requests) {
      const ctx = createMockCtx();
      const res = await worker.fetch(req, env, ctx);
      await ctx.flush();
      expect(res.status).toBe(200);
    }

    expect(called).toEqual([
      "https://api.bgm.tv/v0/subjects/400602",
      "https://api.bgm.tv/v0/subjects/400602/subjects",
      "https://api.bgm.tv/v0/episodes?limit=100&offset=0&subject_id=400602&type=0",
      "https://api.bgm.tv/v0/episodes/1670640",
      "https://next.bgm.tv/p1/search/subjects?limit=10&offset=0",
      "https://next.bgm.tv/p1/subjects/400602",
      "https://next.bgm.tv/p1/subjects/400602/episodes?limit=1000&offset=0",
      "https://next.bgm.tv/p1/episodes/1670640/comments",
      "https://next.bgm.tv/p1/subjects/400602/reviews?limit=20&offset=0",
      "https://next.bgm.tv/p1/blogs/5001",
      "https://next.bgm.tv/p1/blogs/5001/comments",
    ]);

    // p1 episodes limit=1001 rejected
    const badEpLimit = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/subjects/400602/episodes?limit=1001", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(badEpLimit.status).toBe(400);
  });

  it("rewrites standalone URLs, escaped slashes, and BBCode [img] via linear scanner while isolating cache by publicLainBase", async () => {
    const sampleComments = [
      {
        id: 1,
        mainID: 1670640,
        content:
          "nice [img]https://lain.bgm.tv/pic/photo/l/89/20/905741_IhKxi.jpg[/img] prose https://lain.bgm.tv/pic/photo/l/a/b.jpg bad [img]https://lain.bgm.tv/pic/photo/l/../secret.jpg[/img]",
        user: {
          avatar: {
            small: "https://lain.bgm.tv/r/100/pic/user/l/000/12/34/123456.jpg?r=1700000000&hd=1",
            medium: "//lain.bgm.tv/pic/user/m/icon.jpg",
            noIcon: "https://lain.bgm.tv/img/no_icon.jpg",
            noIconSubj: "https://lain.bgm.tv/img/no_icon_subject.png",
            crt: "https://lain.bgm.tv/r/0x600/pic/crt/l/ab/cd/1.jpg",
            badPreset: "https://lain.bgm.tv/r/150/pic/user/l/1.jpg",
            traversal: "https://lain.bgm.tv/pic/user/l/../evil.jpg",
          },
          website: "https://example.com/not-lain.jpg",
        },
      },
    ];
    // Include escaped forward slashes like PHP/Go JSON serializers emit
    const rawEscapedPayload = JSON.stringify(sampleComments).replace(
      "https://lain.bgm.tv/img/no_icon.jpg",
      "https:\\/\\/lain.bgm.tv\\/img\\/no_icon.jpg",
    );

    fetchSpy.mockImplementation(async () =>
      new Response(rawEscapedPayload, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    // Default Option A: untouched official JSON
    const rDefault = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ REWRITE_BGM_IMAGE_URLS: "false" }),
      createMockCtx(),
    );
    const defaultJson = (await rDefault.json()) as typeof sampleComments;
    expect(defaultJson[0]!.user.avatar.small).toBe(
      "https://lain.bgm.tv/r/100/pic/user/l/000/12/34/123456.jpg?r=1700000000&hd=1",
    );

    // Optional rewrite mode enabled (single-domain)
    const ctxRw1 = createMockCtx();
    const rRewritten = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ REWRITE_BGM_IMAGE_URLS: "true" }),
      ctxRw1,
    );
    await ctxRw1.flush();
    const rewrittenJson = (await rRewritten.json()) as typeof sampleComments;
    expect(rewrittenJson[0]!.user.avatar.small).toBe(
      "https://gw.example.com/bgm/lain/r/100/pic/user/l/000/12/34/123456.jpg",
    );
    expect(rewrittenJson[0]!.user.avatar.medium).toBe(
      "https://gw.example.com/bgm/lain/pic/user/m/icon.jpg",
    );
    expect(rewrittenJson[0]!.user.avatar.noIcon).toBe(
      "https://gw.example.com/bgm/lain/img/no_icon.jpg",
    );
    expect(rewrittenJson[0]!.user.avatar.noIconSubj).toBe(
      "https://gw.example.com/bgm/lain/img/no_icon_subject.png",
    );
    expect(rewrittenJson[0]!.user.avatar.crt).toBe(
      "https://gw.example.com/bgm/lain/r/0x600/pic/crt/l/ab/cd/1.jpg",
    );
    // Disallowed preset & traversal remain untouched (never rewritten into broken/unsafe paths)
    expect(rewrittenJson[0]!.user.avatar.badPreset).toBe(
      "https://lain.bgm.tv/r/150/pic/user/l/1.jpg",
    );
    expect(rewrittenJson[0]!.user.avatar.traversal).toBe(
      "https://lain.bgm.tv/pic/user/l/../evil.jpg",
    );
    expect(rewrittenJson[0]!.user.website).toBe("https://example.com/not-lain.jpg");
    // BBCode [img] rewritten, prose URL and traversal [img] untouched!
    expect(rewrittenJson[0]!.content).toBe(
      "nice [img]https://gw.example.com/bgm/lain/pic/photo/l/89/20/905741_IhKxi.jpg[/img] prose https://lain.bgm.tv/pic/photo/l/a/b.jpg bad [img]https://lain.bgm.tv/pic/photo/l/../secret.jpg[/img]",
    );

    // Toggling LAIN_HOST uses a distinct hashed effectiveNamespace (never hits stale single-domain entry)
    const ctxRw2 = createMockCtx();
    const rWithLainHost = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ REWRITE_BGM_IMAGE_URLS: "true", LAIN_HOST: "lain.example.com" }),
      ctxRw2,
    );
    await ctxRw2.flush();
    expect(rWithLainHost.headers.get("X-Cache")).toBe("MISS");
    const lainHostJson = (await rWithLainHost.json()) as typeof sampleComments;
    expect(lainHostJson[0]!.user.avatar.small).toBe(
      "https://lain.example.com/r/100/pic/user/l/000/12/34/123456.jpg",
    );

    // Direct unit helpers preserve prototype safety & skip object keys
    const protoRaw =
      '{"__proto__":{"polluted":true},"https://lain.bgm.tv/img/no_icon.jpg":"https://lain.bgm.tv/img/no_icon.jpg"}';
    const scanned = rewriteLainUrlsInJsonText(protoRaw, "https://lain.example.com");
    expect(scanned).toBe(
      '{"__proto__":{"polluted":true},"https://lain.bgm.tv/img/no_icon.jpg":"https://lain.example.com/img/no_icon.jpg"}',
    );
    const valRewritten = rewriteLainUrlsInJsonValue(
      JSON.parse(protoRaw),
      "https://lain.example.com",
    ) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(valRewritten["https://lain.bgm.tv/img/no_icon.jpg"]).toBe(
      "https://lain.example.com/img/no_icon.jpg",
    );
  });

  it("rejects malformed JSON and non-JSON 200 in rewrite mode with 502 uncached, and passes through >2 MiB unrewritten", async () => {
    const env = createTestEnv({ REWRITE_BGM_IMAGE_URLS: "true" });

    // Malformed JSON variants -> 502 uncached
    for (const badBody of [
      "<html>error</html>",
      "{invalid}",
      '{"url":"https://lain.bgm.tv/img/no_icon.jpg"',
      '{"url":"https://lain.bgm.tv/img/no_icon.jpg\\x"}',
    ]) {
      fetchSpy.mockResolvedValueOnce(
        new Response(badBody, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const ctx = createMockCtx();
      const res = await worker.fetch(
        new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        ctx,
      );
      await ctx.flush();
      expect(res.status).toBe(502);
      expect(cache.size()).toBe(0);
    }

    // Non-JSON 404 preserves 404 status cleanly
    fetchSpy.mockResolvedValueOnce(
      new Response("<html>Not Found</html>", {
        status: 404,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const res404 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/99999999", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(res404.status).toBe(404);
    expect(((await res404.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_client_error",
    );

    // Payload > 2 MiB in rewrite mode (both chunked and declared Content-Length) falls back to
    // unrewritten passthrough with X-Cache: BYPASS and is NEVER cached under `-rw-`.
    const over2MiB = JSON.stringify({
      avatar: "https://lain.bgm.tv/img/no_icon.jpg",
      pad: "a".repeat(2 * 1024 * 1024 + 1024),
    });
    const over2MiBBytes = new TextEncoder().encode(over2MiB);
    const rwEnv = createTestEnv({
      ENABLE_LAIN_PROXY: "true",
      REWRITE_BGM_IMAGE_URLS: "true",
    });

    cache.clear();
    fetchSpy.mockResolvedValueOnce(
      new Response(over2MiB, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const ctxLargeChunked = createMockCtx();
    const resLargeChunked = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670641/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      rwEnv,
      ctxLargeChunked,
    );
    expect(resLargeChunked.status).toBe(200);
    expect(resLargeChunked.headers.get("X-Cache")).toBe("BYPASS");
    const largeChunkedParsed = (await resLargeChunked.json()) as { avatar: string };
    await ctxLargeChunked.flush();
    expect(largeChunkedParsed.avatar).toBe("https://lain.bgm.tv/img/no_icon.jpg");
    expect(cache.size()).toBe(0);

    // Same > 2 MiB guard when upstream declares Content-Length > 2 MiB (<= 8 MiB)
    fetchSpy.mockResolvedValueOnce(
      new Response(over2MiBBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(over2MiBBytes.byteLength),
        },
      }),
    );
    const ctxLargeDeclared = createMockCtx();
    const resLargeDeclared = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670642/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      rwEnv,
      ctxLargeDeclared,
    );
    expect(resLargeDeclared.status).toBe(200);
    expect(resLargeDeclared.headers.get("X-Cache")).toBe("BYPASS");
    const largeDeclaredParsed = (await resLargeDeclared.json()) as { avatar: string };
    await ctxLargeDeclared.flush();
    expect(largeDeclaredParsed.avatar).toBe("https://lain.bgm.tv/img/no_icon.jpg");
    expect(cache.size()).toBe(0);
  });

  it("blocks private/account/write Bangumi endpoints and oversized search bodies", async () => {
    const env = createTestEnv();

    for (const path of ["/bgm/v0/me", "/bgm/v0/users/alice/collections", "/bgm/p1/login"]) {
      const res = await worker.fetch(
        new Request(`https://gw.example.com${path}`, {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(404);
    }

    const writeComment = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha" },
        body: JSON.stringify({ content: "spam" }),
      }),
      env,
      createMockCtx(),
    );
    expect(writeComment.status).toBe(405);

    const hugeSearch = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/search/subjects", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha", "Content-Type": "application/json" },
        body: JSON.stringify({ keyword: "a".repeat(5000) }),
      }),
      env,
      createMockCtx(),
    );
    expect(hugeSearch.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rewrites uppercase/mixed-case LAIN.BGM.TV standalone & BBCode URLs without allocating lowercase copies", async () => {
    const rawUpperPayload = JSON.stringify([
      {
        id: 1,
        content: "look [img]https://LAIN.BGM.TV/pic/photo/l/a/b.jpg[/img] ok",
        user: {
          avatar: {
            small: "HTTPS://LAIN.BGM.TV/pic/user/s/icon.jpg?r=123&hd=1",
            medium: "//Lain.Bgm.Tv/img/no_icon.jpg",
          },
        },
      },
    ]);

    const directRewritten = rewriteLainUrlsInJsonText(
      rawUpperPayload,
      "https://gw.example.com/bgm/lain",
    );
    expect(directRewritten).not.toBeNull();
    expect(JSON.parse(directRewritten!)).toEqual([
      {
        id: 1,
        content: "look [img]https://gw.example.com/bgm/lain/pic/photo/l/a/b.jpg[/img] ok",
        user: {
          avatar: {
            small: "https://gw.example.com/bgm/lain/pic/user/s/icon.jpg",
            medium: "https://gw.example.com/bgm/lain/img/no_icon.jpg",
          },
        },
      },
    ]);

    fetchSpy.mockResolvedValueOnce(
      new Response(rawUpperPayload, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const res = await worker.fetch(
      new Request("https://gw.example.com/bgm/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ ENABLE_LAIN_PROXY: "true", REWRITE_BGM_IMAGE_URLS: "true" }),
      createMockCtx(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(directRewritten!));
  });

  it("maps upstream Bangumi 401/403 to 502 while preserving 400/404/422", async () => {
    const env = createTestEnv();

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ title: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const r401 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r401.status).toBe(502);
    expect(((await r401.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_auth_failed",
    );

    fetchSpy.mockResolvedValueOnce(
      new Response("<html>CF WAF 403</html>", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const r403 = await worker.fetch(
      new Request("https://gw.example.com/bgm/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r403.status).toBe(502);
    expect(((await r403.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_forbidden",
    );

    for (const status of [400, 404, 422]) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ title: `status-${status}` }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const res = await worker.fetch(
        new Request("https://gw.example.com/bgm/v0/subjects/400602", {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ title: `status-${status}` });
    }
  });
});
