import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import * as esbuild from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface UpstreamCounter {
  hits: Record<string, number>;
  lastAcceptEncoding: Record<string, string | undefined>;
}

describe("Real workerd (Miniflare 5) runtime integration suite", () => {
  let upstreamServer: http.Server;
  let upstreamOrigin: string;
  let mf: Miniflare;
  let mfOptionA: Miniflare;
  let mfRateLimited: Miniflare;
  let bundledScript: string;

  const counter: UpstreamCounter = {
    hits: {},
    lastAcceptEncoding: {},
  };

  let chunkedOversizeMode: "oversize" | "valid" = "oversize";
  let dandanBusinessErrorOnce = true;
  let bgmStallOnce = true;
  let bgmResetOnce = true;
  let bgmTruncatedEofOnce = true;
  let dandanCommentStallOnce = true;
  let gzipped9MiBPayload: Buffer;

  const authHeaders = { Authorization: "Bearer workerd-test-key" };

  beforeAll(async () => {
    // Bundle actual Worker entrypoint src/index.ts for real workerd execution
    const built = await esbuild.build({
      entryPoints: [path.resolve("src/index.ts")],
      bundle: true,
      format: "esm",
      target: "es2022",
      write: false,
    });
    bundledScript = built.outputFiles[0]!.text;
    // Pre-build a 9 MiB JSON response compressed with gzip (< 10 KiB on wire, > 8 MiB decoded)
    gzipped9MiBPayload = zlib.gzipSync(
      Buffer.from(`{"id":2003,"pad":"${"a".repeat(9 * 1024 * 1024)}"}`),
    );

    upstreamServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = `${req.method} ${reqUrl.pathname}`;
      counter.hits[key] = (counter.hits[key] ?? 0) + 1;
      counter.lastAcceptEncoding[key] = req.headers["accept-encoding"];

      // 1. Chunked oversized image (C-01 P0 repro)
      if (reqUrl.pathname === "/pic/photo/l/a/chunked-limit.jpg") {
        if (chunkedOversizeMode === "oversize") {
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          res.write(Buffer.alloc(40_000, 0xaa));
          setTimeout(() => {
            res.write(Buffer.alloc(40_000, 0xbb));
            res.end();
          }, 15);
          return;
        }
        const okBytes = Buffer.alloc(1024, 0x55);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": String(okBytes.length),
          ETag: '"valid-after-oversize"',
        });
        res.end(req.method === "HEAD" ? undefined : okBytes);
        return;
      }

      // 2. Gzipped image ignoring Accept-Encoding: identity (C-03 repro)
      if (reqUrl.pathname === "/pic/photo/l/a/gzipped-10k.png") {
        const raw = Buffer.alloc(10_000, 0x41);
        const gz = zlib.gzipSync(raw);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip",
          "Content-Length": String(gz.length),
        });
        res.end(req.method === "HEAD" ? undefined : gz);
        return;
      }

      // 3. Gzip bomb: compressed 60 B <= 64 KiB, decompressed 80 KiB > 64 KiB (C-01 + C-03)
      if (reqUrl.pathname === "/pic/photo/l/a/gzip-bomb.png") {
        const raw = Buffer.alloc(80_000, 0x42);
        const gz = zlib.gzipSync(raw);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Encoding": "gzip",
          "Content-Length": String(gz.length),
        });
        res.end(req.method === "HEAD" ? undefined : gz);
        return;
      }

      // 4. Stalled image body (headers immediate, body stalls past 1000 ms timeout) (C-12)
      if (reqUrl.pathname === "/pic/photo/l/a/stalled.jpg") {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.write(Buffer.alloc(512, 0x11));
        const timer = setTimeout(() => {
          res.end(Buffer.alloc(512, 0x22));
        }, 2_500);
        res.on("close", () => clearTimeout(timer));
        return;
      }

      // 5. Normal cacheable image with ETag & Last-Modified (C-04, C-08, C-14)
      if (reqUrl.pathname === "/img/smiles/tv/01.gif") {
        const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
        res.writeHead(200, {
          "Content-Type": "image/gif",
          "Content-Length": String(gif.length),
          ETag: '"gif-v1"',
          "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
        });
        res.end(req.method === "HEAD" ? undefined : gif);
        return;
      }

      // 6. DanDanPlay 200 {"success": false} once, then valid 200 (C-02)
      if (reqUrl.pathname === "/api/v2/search/anime") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        if (dandanBusinessErrorOnce) {
          dandanBusinessErrorOnce = false;
          res.end(JSON.stringify({ success: false, errorCode: 1001, errorMessage: "busy" }));
        } else {
          res.end(JSON.stringify({ success: true, animes: [{ animeId: 17529 }] }));
        }
        return;
      }

      // 7. Non-JSON 200, MIME confusion 200, and non-JSON 404 (C-02)
      if (reqUrl.pathname === "/v0/subjects/1001") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body>WAF Challenge</body></html>");
        return;
      }
      if (reqUrl.pathname === "/v0/subjects/1002") {
        res.writeHead(200, { "Content-Type": "text/html; profile=json" });
        res.end("<script>alert(1)</script>");
        return;
      }
      if (reqUrl.pathname === "/v0/subjects/1003") {
        res.writeHead(404, { "Content-Type": "text/html" });
        res.end("<html>404 Not Found</html>");
        return;
      }

      // 8. Bangumi p1 comments with standalone + BBCode lain URLs (C-06)
      if (reqUrl.pathname === "/p1/episodes/1670640/comments") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: 1,
              content:
                "wow [img]https://lain.bgm.tv/pic/photo/l/89/20/905741_IhKxi.jpg[/img]",
              user: {
                avatar: {
                  small:
                    "https://lain.bgm.tv/r/200/pic/user/l/000/12/34/123456.jpg?r=1700000000&hd=1",
                },
              },
            },
          ]),
        );
        return;
      }

      // 9. Bangumi p1 malformed JSON in rewrite mode (C-02, C-06)
      if (reqUrl.pathname === "/p1/episodes/1670641/comments") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"broken": "unterminated');
        return;
      }

      // 10. Bangumi p1 body-stall timeout in rewrite mode (C-12)
      if (reqUrl.pathname === "/p1/episodes/1670642/comments") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('[{"id":1,');
        const timer = setTimeout(() => {
          res.end('"done":true}]');
        }, 2_500);
        res.on("close", () => clearTimeout(timer));
        return;
      }

      // 11. Option A Bangumi passthrough mid-body stall -> recovery (V-SEC-1 / V-EDGE-1)
      if (reqUrl.pathname === "/v0/subjects/2001") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (bgmStallOnce) {
          bgmStallOnce = false;
          res.write('{"id":2001,"partial":');
          const timer = setTimeout(() => {
            res.end('"late"}');
          }, 2_500);
          res.on("close", () => clearTimeout(timer));
        } else {
          res.end(JSON.stringify({ id: 2001, name: "Recovered" }));
        }
        return;
      }

      // 12. Option A Bangumi mid-body TCP socket reset -> recovery (V-EDGE-1)
      if (reqUrl.pathname === "/v0/subjects/2002") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (bgmResetOnce) {
          bgmResetOnce = false;
          res.write('{"id":2002,"broken":', () => {
            req.socket.destroy();
          });
        } else {
          res.end(JSON.stringify({ id: 2002, name: "RecoveredAfterReset" }));
        }
        return;
      }

      // 13. Option A Bangumi gzipped > 8 MiB JSON (9 MiB decoded, tiny gzip wire size) (V-SEC-1 / V-EDGE-1)
      if (reqUrl.pathname === "/v0/subjects/2003") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "Content-Length": String(gzipped9MiBPayload.length),
        });
        res.end(gzipped9MiBPayload);
        return;
      }

      // 14. Option A Bangumi silent premature EOF truncated JSON -> recovery (V-SEC-1 / V-EDGE-1)
      if (reqUrl.pathname === "/v0/subjects/2004") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (bgmTruncatedEofOnce) {
          bgmTruncatedEofOnce = false;
          res.end('{"id":2004,"truncated":');
        } else {
          res.end(JSON.stringify({ id: 2004, name: "RecoveredAfterEof" }));
        }
        return;
      }

      // 15. DanDanPlay > 4 KiB comment mid-body stall -> recovery (V-EDGE-1)
      if (reqUrl.pathname === "/api/v2/comment/2001") {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (dandanCommentStallOnce) {
          dandanCommentStallOnce = false;
          res.write(`{"count":99,"pad":"${"x".repeat(5_000)}","partial":`);
          const timer = setTimeout(() => {
            res.end('"late"}');
          }, 2_500);
          res.on("close", () => clearTimeout(timer));
        } else {
          res.end(JSON.stringify({ count: 1, comments: [{ cid: 1, p: "1,1,1", m: "ok" }] }));
        }
        return;
      }

      // 16. Simple JSON endpoints for real workerd ratelimits integration test
      if (
        reqUrl.pathname === "/api/v2/match" ||
        reqUrl.pathname === "/api/v2/bangumi/3001" ||
        reqUrl.pathname === "/v0/subjects/3001"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: reqUrl.pathname }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = upstreamServer.address() as AddressInfo;
    upstreamOrigin = `http://127.0.0.1:${addr.port}`;

    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        compatibilityDate: "2025-04-01",
        script: bundledScript,
        bindings: {
          GATEWAY_API_KEYS: "workerd-test-key",
          DANDAN_APP_ID: "uvuapp",
          DANDAN_APP_SECRET: "secret123",
          UPSTREAM_USER_AGENT: "cfdanban-workerd-test/1.0.0",
          DANDAN_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_V0_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_P1_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_LAIN_UPSTREAM_ORIGIN: upstreamOrigin,
          ENABLE_LAIN_PROXY: "true",
          REWRITE_BGM_IMAGE_URLS: "true",
          ALLOW_PUBLIC_HEALTH: "false",
          UPSTREAM_TIMEOUT_MS: "1000",
          MAX_IMAGE_BYTES: "65536",
          CACHE_VERSION: "workerd-v1",
          CACHE_TTL_BGM_IMAGE: "3600",
          CACHE_TTL_BGM_COMMENTS: "300",
          CACHE_TTL_DANDAN_SEARCH: "300",
          CACHE_TTL_BGM_SUBJECT: "300",
        },
      }),
    );

    // Second worker running default Option A (REWRITE_BGM_IMAGE_URLS="false") for streaming passthrough checks
    mfOptionA = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        compatibilityDate: "2025-04-01",
        script: bundledScript,
        bindings: {
          GATEWAY_API_KEYS: "workerd-test-key",
          DANDAN_APP_ID: "uvuapp",
          DANDAN_APP_SECRET: "secret123",
          UPSTREAM_USER_AGENT: "cfdanban-workerd-test/1.0.0",
          DANDAN_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_V0_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_P1_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_LAIN_UPSTREAM_ORIGIN: upstreamOrigin,
          ENABLE_LAIN_PROXY: "true",
          REWRITE_BGM_IMAGE_URLS: "false",
          ALLOW_PUBLIC_HEALTH: "false",
          UPSTREAM_TIMEOUT_MS: "1000",
          MAX_IMAGE_BYTES: "65536",
          CACHE_VERSION: "workerd-opt-a",
          CACHE_TTL_BGM_SUBJECT: "3600",
          CACHE_TTL_DANDAN_COMMENT: "3600",
        },
      }),
    );

    // Third worker with real Miniflare 5 `ratelimits` binding (`UPSTREAM_RATE_LIMITER`: limit 2 / 60s)
    mfRateLimited = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        compatibilityDate: "2025-04-01",
        script: bundledScript,
        ratelimits: {
          UPSTREAM_RATE_LIMITER: {
            namespace_id: "1001",
            simple: { limit: 2, period: 60 },
          },
        },
        bindings: {
          GATEWAY_API_KEYS: "workerd-test-key,workerd-test-key-2",
          DANDAN_APP_ID: "uvuapp",
          DANDAN_APP_SECRET: "secret123",
          UPSTREAM_USER_AGENT: "cfdanban-workerd-test/1.0.0",
          DANDAN_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_V0_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_P1_UPSTREAM_ORIGIN: upstreamOrigin,
          BGM_LAIN_UPSTREAM_ORIGIN: upstreamOrigin,
          ENABLE_LAIN_PROXY: "true",
          REWRITE_BGM_IMAGE_URLS: "false",
          ALLOW_PUBLIC_HEALTH: "false",
          UPSTREAM_TIMEOUT_MS: "2000",
          MAX_IMAGE_BYTES: "65536",
          CACHE_VERSION: "workerd-rl",
          CACHE_TTL_DANDAN_META: "3600",
          CACHE_TTL_BGM_SUBJECT: "3600",
          CACHE_TTL_BGM_IMAGE: "3600",
        },
      }),
    );
  }, 20_000);

  afterAll(async () => {
    if (mfRateLimited) {
      await mfRateLimited.dispose();
    }
    if (mfOptionA) {
      await mfOptionA.dispose();
    }
    if (mf) {
      await mf.dispose();
    }
    if (upstreamServer) {
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
  });

  beforeEach(() => {
    for (const k of Object.keys(counter.hits)) {
      delete counter.hits[k];
    }
    for (const k of Object.keys(counter.lastAcceptEncoding)) {
      delete counter.lastAcceptEncoding[k];
    }
  });

  it("C-01 P0: rejects oversized chunked image cleanly with 502 and never poisons workerd Cache API", async () => {
    chunkedOversizeMode = "oversize";
    const rFail = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/chunked-limit.jpg",
      { headers: authHeaders },
    );
    expect(rFail.status).toBe(502);
    expect(((await rFail.json()) as { error: { code: string } }).error.code).toBe(
      "image_too_large",
    );

    // Subsequent valid fetch must NOT hit any poisoned/truncated cache entry!
    chunkedOversizeMode = "valid";
    const rOk = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/chunked-limit.jpg",
      { headers: authHeaders },
    );
    expect(rOk.status).toBe(200);
    expect(rOk.headers.get("X-Cache")).toBe("MISS");
    expect(rOk.headers.get("Content-Length")).toBe("1024");
    expect((await rOk.arrayBuffer()).byteLength).toBe(1024);

    // Next request hits valid cached image
    const rHit = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/chunked-limit.jpg",
      { headers: authHeaders },
    );
    expect(rHit.status).toBe(200);
    expect(rHit.headers.get("X-Cache")).toBe("HIT");
    expect((await rHit.arrayBuffer()).byteLength).toBe(1024);
  });

  it("C-03: handles upstream gzipped HEAD/GET Content-Length and blocks gzip bombs cleanly with 502 uncached", async () => {
    const rHead = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/gzipped-10k.png",
      { method: "HEAD", headers: authHeaders },
    );
    expect(rHead.status).toBe(200);
    // Compressed Content-Length (46) must NOT be forwarded on HEAD
    expect(rHead.headers.get("Content-Length")).toBeNull();

    const rGet = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/gzipped-10k.png",
      { headers: authHeaders },
    );
    expect(rGet.status).toBe(200);
    expect(rGet.headers.get("Content-Length")).toBe("10000");
    expect((await rGet.arrayBuffer()).byteLength).toBe(10_000);

    // Gzip bomb (compressed < 100 B, decompressed 80 KiB > 64 KiB limit) -> 502 image_too_large
    const rBomb = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/pic/photo/l/a/gzip-bomb.png",
      { headers: authHeaders },
    );
    expect(rBomb.status).toBe(502);
    expect(((await rBomb.json()) as { error: { code: string } }).error.code).toBe(
      "image_too_large",
    );
  });

  it("C-04 & C-14: real workerd named Cache API caches query-stripped images, serves warm HEAD, and evaluates If-None-Match / If-Modified-Since -> 304", async () => {
    const rMiss = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/img/smiles/tv/01.gif?r=1700000000&hd=1",
      { headers: authHeaders },
    );
    expect(rMiss.status).toBe(200);
    expect(rMiss.headers.get("X-Cache")).toBe("MISS");
    expect(rMiss.headers.get("ETag")).toBe('"gif-v1"');
    expect(rMiss.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect((await rMiss.arrayBuffer()).byteLength).toBe(8);

    // Conditional If-None-Match -> 304 Not Modified directly from workerd Cache API
    const r304Inm = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/img/smiles/tv/01.gif",
      { headers: { ...authHeaders, "If-None-Match": '"gif-v1"' } },
    );
    expect(r304Inm.status).toBe(304);
    expect(r304Inm.headers.get("X-Cache")).toBe("HIT");
    expect(r304Inm.headers.get("Cache-Control")).toContain("private");
    expect(r304Inm.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect((await r304Inm.arrayBuffer()).byteLength).toBe(0);

    // Conditional If-Modified-Since -> 304 Not Modified
    const r304Ims = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/img/smiles/tv/01.gif",
      { headers: { ...authHeaders, "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT" } },
    );
    expect(r304Ims.status).toBe(304);
    expect(r304Ims.headers.get("X-Cache")).toBe("HIT");

    // Warm-cache HEAD -> 200 HIT, empty body, zero extra upstream call
    const rWarmHead = await mf.dispatchFetch(
      "https://gw.example.com/bgm/lain/img/smiles/tv/01.gif",
      { method: "HEAD", headers: authHeaders },
    );
    expect(rWarmHead.status).toBe(200);
    expect(rWarmHead.headers.get("X-Cache")).toBe("HIT");
    expect((await rWarmHead.arrayBuffer()).byteLength).toBe(0);

    expect(counter.hits["GET /img/smiles/tv/01.gif"]).toBe(1);
    expect(counter.hits["HEAD /img/smiles/tv/01.gif"]).toBeUndefined();
  });

  it("C-02, C-05, C-06: enforces HTTPS, blocks non-JSON/MIME-confusion/malformed-JSON/success:false cache poisoning, and rewrites BBCode", async () => {
    // Non-loopback http:// rejected with 403
    const rHttp = await mf.dispatchFetch("http://gw.example.com/health", { headers: authHeaders });
    expect(rHttp.status).toBe(403);

    // Non-JSON 200 HTML -> 502 uncached
    const rHtml200 = await mf.dispatchFetch("https://gw.example.com/bgm/v0/subjects/1001", {
      headers: authHeaders,
    });
    expect(rHtml200.status).toBe(502);

    // MIME confusion 200 `text/html; profile=json` -> 502 uncached
    const rMime = await mf.dispatchFetch("https://gw.example.com/bgm/v0/subjects/1002", {
      headers: authHeaders,
    });
    expect(rMime.status).toBe(502);

    // Non-JSON 404 HTML -> preserves 404 JSON error
    const r404 = await mf.dispatchFetch("https://gw.example.com/bgm/v0/subjects/1003", {
      headers: authHeaders,
    });
    expect(r404.status).toBe(404);
    expect(((await r404.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_client_error",
    );

    // DanDanPlay 200 {success:false} is NOT cached; retry hits upstream and caches real response
    dandanBusinessErrorOnce = true;
    const rDdErr = await mf.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/search/anime?keyword=frieren",
      { headers: authHeaders },
    );
    expect(rDdErr.status).toBe(200);
    expect(rDdErr.headers.get("X-Cache")).toBe("BYPASS");
    expect(rDdErr.headers.get("Cache-Control")).toBe("no-store");
    expect(await rDdErr.json()).toMatchObject({ success: false });

    const rDdOk = await mf.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/search/anime?keyword=frieren",
      { headers: authHeaders },
    );
    expect(rDdOk.status).toBe(200);
    expect(rDdOk.headers.get("X-Cache")).toBe("MISS");
    expect(await rDdOk.json()).toMatchObject({ success: true });

    const rDdHit = await mf.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/search/anime?keyword=frieren",
      { headers: authHeaders },
    );
    expect(rDdHit.status).toBe(200);
    expect(rDdHit.headers.get("X-Cache")).toBe("HIT");
    expect(counter.hits["GET /api/v2/search/anime"]).toBe(2);

    // Bangumi rewrite mode rewrites standalone avatar + BBCode [img] and caches cleanly
    const rRw = await mf.dispatchFetch(
      "https://gw.example.com/bgm/p1/episodes/1670640/comments",
      { headers: authHeaders },
    );
    expect(rRw.status).toBe(200);
    expect(rRw.headers.get("X-Cache")).toBe("MISS");
    expect(await rRw.json()).toEqual([
      {
        id: 1,
        content:
          "wow [img]https://gw.example.com/bgm/lain/pic/photo/l/89/20/905741_IhKxi.jpg[/img]",
        user: {
          avatar: {
            small: "https://gw.example.com/bgm/lain/r/200/pic/user/l/000/12/34/123456.jpg",
          },
        },
      },
    ]);

    // Malformed JSON in rewrite mode -> 502 uncached
    const rBadJson = await mf.dispatchFetch(
      "https://gw.example.com/bgm/p1/episodes/1670641/comments",
      { headers: authHeaders },
    );
    expect(rBadJson.status).toBe(502);
  });

  it("C-12: enforces active body-read timeout in real workerd for stalled image and JSON streams", async () => {
    const t0 = Date.now();
    const [rImgStall, rJsonStall] = await Promise.all([
      mf.dispatchFetch("https://gw.example.com/bgm/lain/pic/photo/l/a/stalled.jpg", {
        headers: authHeaders,
      }),
      mf.dispatchFetch("https://gw.example.com/bgm/p1/episodes/1670642/comments", {
        headers: authHeaders,
      }),
    ]);
    const elapsed = Date.now() - t0;

    expect(rImgStall.status).toBe(504);
    expect(((await rImgStall.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_timeout",
    );
    expect(rJsonStall.status).toBe(504);
    expect(((await rJsonStall.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_timeout",
    );
    expect(elapsed).toBeLessThan(2_200);
  });

  it("V-SEC-1 / V-EDGE-1: passthrough JSON mid-body timeout, TCP reset, silent EOF, and >4 KiB DanDanPlay stall NEVER poison workerd Cache API, and gzipped >8 MiB skips cache", async () => {
    bgmStallOnce = true;
    bgmResetOnce = true;
    bgmTruncatedEofOnce = true;
    dandanCommentStallOnce = true;

    // Run both 1s stall tests concurrently + socket reset + silent premature EOF
    const [stallErr, ddStallErr, resetErr] = await Promise.all([
      mfOptionA
        .dispatchFetch("https://gw.example.com/bgm/v0/subjects/2001", { headers: authHeaders })
        .then((r) => r.text())
        .then(() => null)
        .catch((e: unknown) => e),
      mfOptionA
        .dispatchFetch("https://gw.example.com/dandan/api/v2/comment/2001", { headers: authHeaders })
        .then((r) => r.text())
        .then(() => null)
        .catch((e: unknown) => e),
      mfOptionA
        .dispatchFetch("https://gw.example.com/bgm/v0/subjects/2002", { headers: authHeaders })
        .then((r) => r.text())
        .then(() => null)
        .catch((e: unknown) => e),
    ]);

    // Streams aborted cleanly on timeout / socket reset
    expect(stallErr).not.toBeNull();
    expect(ddStallErr).not.toBeNull();
    expect(resetErr).not.toBeNull();

    // Silent premature EOF returns partial text once, but JSON byte framing guard prevents caching it
    const rTrunc = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2004", {
      headers: authHeaders,
    });
    expect(await rTrunc.text()).toBe('{"id":2004,"truncated":');

    // Allow background waitUntil cleanup to settle
    await new Promise((r) => setTimeout(r, 50));

    // After recovery, EVERY route must get MISS + fresh valid JSON (zero poisoned cache entries!), then HIT!
    const rRecStall = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2001", {
      headers: authHeaders,
    });
    expect(rRecStall.status).toBe(200);
    expect(rRecStall.headers.get("X-Cache")).toBe("MISS");
    expect(await rRecStall.json()).toEqual({ id: 2001, name: "Recovered" });

    const rRecStallHit = await mfOptionA.dispatchFetch(
      "https://gw.example.com/bgm/v0/subjects/2001",
      { headers: authHeaders },
    );
    expect(rRecStallHit.headers.get("X-Cache")).toBe("HIT");
    expect(await rRecStallHit.json()).toEqual({ id: 2001, name: "Recovered" });

    const rRecReset = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2002", {
      headers: authHeaders,
    });
    expect(rRecReset.status).toBe(200);
    expect(rRecReset.headers.get("X-Cache")).toBe("MISS");
    expect(await rRecReset.json()).toEqual({ id: 2002, name: "RecoveredAfterReset" });

    const rRecEof = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2004", {
      headers: authHeaders,
    });
    expect(rRecEof.status).toBe(200);
    expect(rRecEof.headers.get("X-Cache")).toBe("MISS");
    expect(await rRecEof.json()).toEqual({ id: 2004, name: "RecoveredAfterEof" });

    const rRecDd = await mfOptionA.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/comment/2001",
      { headers: authHeaders },
    );
    expect(rRecDd.status).toBe(200);
    expect(rRecDd.headers.get("X-Cache")).toBe("MISS");
    expect(await rRecDd.json()).toEqual({
      count: 1,
      comments: [{ cid: 1, p: "1,1,1", m: "ok" }],
    });

    // Gzipped 9 MiB JSON (> 8 MiB MAX_CACHEABLE_JSON_BYTES): streams cleanly to client but skips edge cache!
    const rGz1 = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2003", {
      headers: authHeaders,
    });
    expect(rGz1.status).toBe(200);
    const gz1Text = await rGz1.text();
    expect(gz1Text.length).toBeGreaterThan(8 * 1024 * 1024);

    await new Promise((r) => setTimeout(r, 50));

    const rGz2 = await mfOptionA.dispatchFetch("https://gw.example.com/bgm/v0/subjects/2003", {
      headers: authHeaders,
    });
    expect(rGz2.status).toBe(200);
    expect(rGz2.headers.get("X-Cache")).toBe("MISS");
    expect((await rGz2.text()).length).toBe(gz1Text.length);
    expect(counter.hits["GET /v0/subjects/2003"]).toBe(2);
  }, 15_000);

  it("enforces optional UPSTREAM_RATE_LIMITER (native workerd ratelimits binding) on cold API misses only with per-IP isolation", async () => {
    const ip1Headers = { ...authHeaders, "CF-Connecting-IP": "203.0.113.10" };
    const ip2Headers = { ...authHeaders, "CF-Connecting-IP": "198.51.100.20" };

    // 1st cold dandan miss from IP 1 (cacheable GET) -> 200 MISS
    const r1 = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/bangumi/3001",
      { headers: ip1Headers },
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Cache")).toBe("MISS");

    // 2nd cold dandan miss from IP 1 (uncached POST /match) -> 200 BYPASS
    const r2 = await mfRateLimited.dispatchFetch("https://gw.example.com/dandan/api/v2/match", {
      method: "POST",
      headers: { ...ip1Headers, "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "Frieren - 01.mkv" }),
    });
    expect(r2.status).toBe(200);

    // 3rd cold dandan miss from IP 1 -> 429 gateway_rate_limited, Retry-After: 5, zero extra upstream hit!
    const r3 = await mfRateLimited.dispatchFetch("https://gw.example.com/dandan/api/v2/match", {
      method: "POST",
      headers: { ...ip1Headers, "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
    });
    expect(r3.status).toBe(429);
    expect(r3.headers.get("Retry-After")).toBe("5");
    expect(r3.headers.get("Cache-Control")).toBe("no-store");
    expect(r3.headers.get("X-Cache")).toBe("BYPASS");
    expect(r3.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(await r3.json()).toEqual({
      error: {
        code: "gateway_rate_limited",
        message: "Gateway upstream rate limit exceeded",
        retryAfterSeconds: 5,
      },
    });
    expect(counter.hits["POST /api/v2/match"]).toBe(1);

    // Same API key from a DIFFERENT CF-Connecting-IP (IP 2) has its own isolated bucket under default RATE_LIMIT_SCOPE="ip"
    const rIp2 = await mfRateLimited.dispatchFetch("https://gw.example.com/dandan/api/v2/match", {
      method: "POST",
      headers: { ...ip2Headers, "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
    });
    expect(rIp2.status).toBe(200);
    expect(counter.hits["POST /api/v2/match"]).toBe(2);

    // IP 1 stays rate-limited (429) while IP 2 succeeded
    const rIp1StillLimited = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/match",
      {
        method: "POST",
        headers: { ...ip1Headers, "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "Frieren - 03.mkv" }),
      },
    );
    expect(rIp1StillLimited.status).toBe(429);
    expect(counter.hits["POST /api/v2/match"]).toBe(2);

    // Cached dandan HIT from IP 1 still succeeds while IP 1's dandan bucket is exhausted
    const rHit = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/bangumi/3001",
      { headers: ip1Headers },
    );
    expect(rHit.status).toBe(200);
    expect(rHit.headers.get("X-Cache")).toBe("HIT");
    expect(counter.hits["GET /api/v2/bangumi/3001"]).toBe(1);

    // Independent bgm bucket from IP 1 still returns 200
    const rBgm = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/bgm/v0/subjects/3001",
      { headers: ip1Headers },
    );
    expect(rBgm.status).toBe(200);
    expect(rBgm.headers.get("X-Cache")).toBe("MISS");

    // Excluded /bgm/lain/* cold miss from IP 1 still returns 200
    const rLain = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/bgm/lain/img/smiles/tv/01.gif",
      { headers: ip1Headers },
    );
    expect(rLain.status).toBe(200);
    expect(rLain.headers.get("X-Cache")).toBe("MISS");

    // Second client key from IP 1 has its own isolated dandan bucket
    const rKey2 = await mfRateLimited.dispatchFetch(
      "https://gw.example.com/dandan/api/v2/match",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer workerd-test-key-2",
          "CF-Connecting-IP": "203.0.113.10",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: "Frieren - 02.mkv" }),
      },
    );
    expect(rKey2.status).toBe(200);
    expect(counter.hits["POST /api/v2/match"]).toBe(3);
  });
});
