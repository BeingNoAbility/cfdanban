import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { validateLainAssetPath } from "../src/lain.ts";
import {
  createMockCtx,
  createTestEnv,
  installMockEdgeCache,
  type MockCacheStorage,
} from "./helpers.ts";

describe("Bangumi lain.bgm.tv strict image proxy", () => {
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

  it("validates exact 54 bangumi/img-proxy presets, widened asset paths, and blocks traversal/non-image extensions", () => {
    const allowed = [
      "img/smiles/tv/01.gif",
      "img/no_icon.jpg",
      "img/no_icon_subject.png",
      "pic/photo/l/89/20/905741_IhKxi.jpg",
      "pic/user/s/icon.jpg",
      "pic/cover/c/ab/cd/1.JPG",
      "pic/crt/l/ab/cd/1.jpg",
      "pic/icon/m/000/00/01/1.png",
      "r/100/pic/user/l/000/12/34/123456.jpg",
      "r/200/pic/user/l/000/12/34/123456.jpg",
      "r/200x200/pic/cover/l/ab/cd/1.webp",
      "r/0x600/pic/cover/l/ab/cd/1.jpg",
      "r/400x0/pic/crt/m/ab/cd/1.jpg",
      "r/1200x1200/pic/icon/l/ab/cd/1.avif",
    ];
    for (const p of allowed) {
      expect(validateLainAssetPath(p)).toBe(p);
    }

    const rejected = [
      "",
      "../etc/passwd",
      "pic/photo/l/../../secret.jpg",
      "pic/photo/l/%2e%2e/secret.jpg",
      "pic/photo/l/xss.svg",
      "pic/photo/l/page.html",
      "unknown/folder/pic.png",
      "pic/photo/l/a//b.jpg",
      "pic\\photo\\l\\a.jpg",
      // Non-preset resize dimensions rejected to prevent cache-miss amplification
      "r/0x0/pic/cover/l/a/b.jpg",
      "r/150/pic/cover/l/a/b.jpg",
      "r/200x300/pic/cover/l/a/b.jpg",
      "r/9999x9999/pic/cover/l/a/b.jpg",
      "r/100X100/pic/cover/l/a/b.jpg",
      "img/no_icon_.jpg",
      "img/no_icon/evil.jpg",
    ];
    for (const p of rejected) {
      expect(validateLainAssetPath(p)).toBeNull();
    }
  });

  it("buffers bounded image, strips ?r&hd params, sends Accept-Encoding: identity & cf bypass, and handles warm HEAD + 304", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let lastInit: RequestInit<RequestInitCfProperties> | undefined;
    fetchSpy.mockImplementation(async (url: string, init?: RequestInit<RequestInitCfProperties>) => {
      lastInit = init;
      // Query params ?r=&hd= must be stripped before fetching upstream
      expect(url).toBe("https://lain.bgm.tv/img/smiles/tv/01.gif");
      const reqHeaders = new Headers(init?.headers);
      expect(reqHeaders.get("Accept-Encoding")).toBe("identity");
      expect(init?.cf).toEqual({ cacheTtlByStatus: { "200-599": -1 } });
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "image/gif",
            "Content-Length": String(pngBytes.length),
            ETag: '"img-v1"',
            "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
          },
        });
      }
      return new Response(pngBytes, {
        status: 200,
        headers: {
          "Content-Type": "image/gif",
          "Content-Length": String(pngBytes.length),
          ETag: '"img-v1"',
          "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
        },
      });
    });

    const env = createTestEnv();

    // HEAD first: must NOT write empty body into GET cache
    const ctxHead = createMockCtx();
    const rHead = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxHead,
    );
    await ctxHead.flush();
    expect(rHead.status).toBe(200);
    expect(rHead.headers.get("Content-Length")).toBe(String(pngBytes.length));
    expect(cache.size()).toBe(0);

    // GET with real Bangumi avatar query params ?r=...&hd=1 populates query-free cache entry
    const ctx1 = createMockCtx();
    const r1 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif?r=1700000000&hd=1", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctx1,
    );
    const bytes1 = new Uint8Array(await r1.arrayBuffer());
    await ctx1.flush();
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Cache")).toBe("MISS");
    expect(r1.headers.get("Content-Length")).toBe(String(pngBytes.length));
    expect(bytes1).toEqual(pngBytes);
    expect(cache.size()).toBe(1);
    expect(cache.keys()[0]).not.toContain("?");
    expect(lastInit?.cf).toEqual({ cacheTtlByStatus: { "200-599": -1 } });

    // Second GET without query params hits the exact same cache entry
    const r2 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { "X-API-Key": "android-key-beta" },
      }),
      env,
      createMockCtx(),
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Cache")).toBe("HIT");
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(pngBytes);

    // Warm-cache HEAD returns 200 HIT with empty body and zero upstream fetch
    const rWarmHead = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rWarmHead.status).toBe(200);
    expect(rWarmHead.headers.get("X-Cache")).toBe("HIT");
    expect((await rWarmHead.arrayBuffer()).byteLength).toBe(0);

    // Conditional If-None-Match -> 304 Not Modified (post-auth, with security headers & Cache-Control: private)
    const r304Etag = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "If-None-Match": '"img-v1"',
        },
      }),
      env,
      createMockCtx(),
    );
    expect(r304Etag.status).toBe(304);
    expect(r304Etag.headers.get("X-Cache")).toBe("HIT");
    expect(r304Etag.headers.get("Cache-Control")).toContain("private");
    expect(r304Etag.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(r304Etag.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect((await r304Etag.arrayBuffer()).byteLength).toBe(0);

    // Conditional If-Modified-Since -> 304 Not Modified
    const r304Ims = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
        },
      }),
      env,
      createMockCtx(),
    );
    expect(r304Ims.status).toBe(304);
    expect(r304Ims.headers.get("X-Cache")).toBe("HIT");

    // Oversized If-None-Match (> 256 bytes) is ignored rather than forwarded to cache.match
    const rOversizedInm = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: {
          Authorization: "Bearer desktop-key-alpha",
          "If-None-Match": `"${"x".repeat(260)}"`,
        },
      }),
      env,
      createMockCtx(),
    );
    expect(rOversizedInm.status).toBe(200);
    expect(rOversizedInm.headers.get("X-Cache")).toBe("HIT");

    // Unauthenticated conditional request still fails with 401 before touching cache
    const rUnauth304 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { "If-None-Match": '"img-v1"' },
      }),
      env,
      createMockCtx(),
    );
    expect(rUnauth304.status).toBe(401);

    expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 cold HEAD + 1 cold GET only
  });

  it("ignores compressed upstream Content-Length on HEAD and emits exact decoded length on GET", async () => {
    const decodedBytes = new Uint8Array(10_000).fill(0xab);
    fetchSpy.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Encoding": "gzip",
            "Content-Length": "46",
          },
        });
      }
      return new Response(decodedBytes, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip",
          "Content-Length": "46",
        },
      });
    });

    const env = createTestEnv();

    const rHead = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/pic/photo/l/a/gzipped.png", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rHead.status).toBe(200);
    expect(rHead.headers.get("Content-Length")).toBeNull();

    const ctxGet = createMockCtx();
    const rGet = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/pic/photo/l/a/gzipped.png", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxGet,
    );
    await ctxGet.flush();
    expect(rGet.status).toBe(200);
    expect(rGet.headers.get("Content-Length")).toBe("10000");
    expect((await rGet.arrayBuffer()).byteLength).toBe(10_000);
  });

  it("blocks invalid/duplicate query params, SVG/HTML MIME, redirects, 429 rate limits, oversized streams (502 uncached), and body stalls (504)", async () => {
    const env = createTestEnv({ MAX_IMAGE_BYTES: "65536", UPSTREAM_TIMEOUT_MS: "1000" });

    // Unknown, invalid, and duplicate query parameters rejected with 400
    for (const qs of [
      "?bust=1",
      "?r=abc",
      "?r=1234567890123",
      "?hd=2",
      "?r=1&r=2",
      "?hd=0&hd=1",
    ]) {
      const rQuery = await worker.fetch(
        new Request(`https://gw.example.com/bgm/lain/img/smiles/tv/01.gif${qs}`, {
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(rQuery.status).toBe(400);
    }

    // SVG MIME blocked
    fetchSpy.mockResolvedValueOnce(
      new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml" } }),
    );
    const rSvg = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rSvg.status).toBe(502);

    // Redirect blocked
    fetchSpy.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: "https://internal.local/secret" } }),
    );
    const rRedir = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rRedir.status).toBe(502);

    // Upstream 429 preserved with clamped Retry-After (C-19)
    fetchSpy.mockResolvedValueOnce(
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "0", "Content-Type": "text/plain" },
      }),
    );
    const r429 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r429.status).toBe(429);
    expect(r429.headers.get("Retry-After")).toBe("1");
    expect(((await r429.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_rate_limited",
    );

    // Declared Content-Length > MAX_IMAGE_BYTES blocked
    fetchSpy.mockResolvedValueOnce(
      new Response(new Uint8Array(10), {
        status: 200,
        headers: { "Content-Type": "image/jpeg", "Content-Length": "999999" },
      }),
    );
    const rTooLarge = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/pic/photo/l/a/b.jpg", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rTooLarge.status).toBe(502);
    expect(((await rTooLarge.json()) as { error: { code: string } }).error.code).toBe(
      "image_too_large",
    );

    // Undeclared chunked stream exceeding MAX_IMAGE_BYTES cleanly returns 502 image_too_large and NEVER caches (C-01)
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40_000));
        controller.enqueue(new Uint8Array(40_000));
        controller.close();
      },
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(bigStream, {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      }),
    );
    const ctxChunk = createMockCtx();
    const rChunk = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/pic/photo/l/a/chunked.jpg", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxChunk,
    );
    await ctxChunk.flush();
    expect(rChunk.status).toBe(502);
    expect(((await rChunk.json()) as { error: { code: string } }).error.code).toBe(
      "image_too_large",
    );
    expect(cache.size()).toBe(0);

    // Body-stall timeout during GET /bgm/lain/* returns 504 upstream_timeout and never caches (C-12)
    vi.useFakeTimers();
    let markImageFetchEntered!: () => void;
    const imageFetchEntered = new Promise<void>((r) => {
      markImageFetchEntered = r;
    });
    const stalledImage = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    fetchSpy.mockImplementationOnce(async () => {
      markImageFetchEntered();
      return new Response(stalledImage, {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    });
    const ctxStall = createMockCtx();
    const pStall = worker.fetch(
      new Request("https://gw.example.com/bgm/lain/pic/photo/l/a/stalled.jpg", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      ctxStall,
    );
    await imageFetchEntered;
    await vi.advanceTimersByTimeAsync(1_000);
    const rStall = await pStall;
    await ctxStall.flush();
    expect(rStall.status).toBe(504);
    expect(((await rStall.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_timeout",
    );
    expect(cache.size()).toBe(0);
  });

  it("returns 404 when ENABLE_LAIN_PROXY is disabled", async () => {
    const res = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ ENABLE_LAIN_PROXY: "false" }),
      createMockCtx(),
    );
    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("maps upstream lain 401/403 to 502 upstream_auth_failed / upstream_forbidden with sanitized logs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = createTestEnv({ ENABLE_LAIN_PROXY: "true" });

    fetchSpy.mockResolvedValueOnce(new Response("unauth", { status: 401 }));
    const r401 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif?r=999", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r401.status).toBe(502);
    expect(((await r401.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_auth_failed",
    );

    fetchSpy.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    const r403 = await worker.fetch(
      new Request("https://gw.example.com/bgm/lain/img/smiles/tv/01.gif?r=999", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(r403.status).toBe(502);
    expect(((await r403.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_forbidden",
    );

    expect(warnSpy).toHaveBeenCalledWith("[cfdanban] upstream issue", {
      service: "lain",
      status: 401,
      code: "upstream_auth_failed",
    });
    expect(warnSpy).toHaveBeenCalledWith("[cfdanban] upstream issue", {
      service: "lain",
      status: 403,
      code: "upstream_forbidden",
    });
    warnSpy.mockRestore();
  });
});
