import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { createMockCtx, createTestEnv, installMockEdgeCache } from "./helpers.ts";

describe("Routing, health probes & optional subdomain dispatch", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    installMockEdgeCache();
    fetchSpy = vi.fn(async (url: string) => {
      if (url.startsWith("https://lain.bgm.tv/")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "image/png", "Content-Length": "3" },
        });
      }
      return new Response(JSON.stringify({ ok: true, upstream: url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("protects /health (auth before 405 method check) and supports optional public minimal health", async () => {
    const env = createTestEnv();

    const resUnauth = await worker.fetch(
      new Request("https://gw.example.com/health"),
      env,
      createMockCtx(),
    );
    expect(resUnauth.status).toBe(401);

    // Non-public /health must authenticate BEFORE checking method (401, not 405)
    const resUnauthPost = await worker.fetch(
      new Request("https://gw.example.com/health", { method: "POST" }),
      env,
      createMockCtx(),
    );
    expect(resUnauthPost.status).toBe(401);

    // Authenticated POST /health -> 405
    const resAuthPost = await worker.fetch(
      new Request("https://gw.example.com/health", {
        method: "POST",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(resAuthPost.status).toBe(405);
    expect(resAuthPost.headers.get("Allow")).toBe("GET, HEAD");

    const resAuth = await worker.fetch(
      new Request("https://gw.example.com/health", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(resAuth.status).toBe(200);
    expect(await resAuth.json()).toEqual({
      ok: true,
      service: "cfdanban",
      routes: { dandan: true, bgm: true, lain: true },
    });

    const publicEnv = createTestEnv({ ALLOW_PUBLIC_HEALTH: "true" });
    const resPublic = await worker.fetch(
      new Request("https://gw.example.com/health"),
      publicEnv,
      createMockCtx(),
    );
    expect(resPublic.status).toBe(200);
    expect(await resPublic.json()).toEqual({ ok: true });

    const resPublicPost = await worker.fetch(
      new Request("https://gw.example.com/health", { method: "POST" }),
      publicEnv,
      createMockCtx(),
    );
    expect(resPublicPost.status).toBe(405);
  });

  it("supports authenticated HEAD probes on /health, /dandan, /bgm, and /bgm/p1", async () => {
    const env = createTestEnv();
    for (const path of ["/health", "/dandan", "/dandan/", "/bgm", "/bgm/", "/bgm/p1", "/bgm/p1/"]) {
      const res = await worker.fetch(
        new Request(`https://gw.example.com${path}`, {
          method: "HEAD",
          headers: { Authorization: "Bearer desktop-key-alpha" },
        }),
        env,
        createMockCtx(),
      );
      expect(res.status).toBe(204);
    }

    // Subdomain HEAD /p1 probe also returns 204
    const subProbe = await worker.fetch(
      new Request("https://bgm.example.com/p1", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ BGM_HOST: "bgm.example.com" }),
      createMockCtx(),
    );
    expect(subProbe.status).toBe(204);

    // HEAD /dandan reports 503 when DanDanPlay secrets are absent
    const resMissingDandan = await worker.fetch(
      new Request("https://gw.example.com/dandan", {
        method: "HEAD",
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      createTestEnv({ DANDAN_APP_ID: "", DANDAN_APP_SECRET: "" }),
      createMockCtx(),
    );
    expect(resMissingDandan.status).toBe(503);
  });

  it("supports optional multi-subdomain routing, trailing FQDN dots, and BGM_HOST/LAIN_HOST isolation", async () => {
    const env = createTestEnv({
      DANDAN_HOST: "https://dandan.example.com:443/",
      BGM_HOST: "bgm.example.com.",
      LAIN_HOST: "lain.example.com",
    });

    // Trailing FQDN dot on Host still matches DANDAN_HOST
    const rDandan = await worker.fetch(
      new Request("https://dandan.example.com./api/v2/bangumi/17529", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rDandan.status).toBe(200);
    expect((await rDandan.json()) as { upstream: string }).toMatchObject({
      upstream: "https://api.dandanplay.net/api/v2/bangumi/17529",
    });

    const rBgmV0 = await worker.fetch(
      new Request("https://bgm.example.com/v0/subjects/400602", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rBgmV0.status).toBe(200);
    expect((await rBgmV0.json()) as { upstream: string }).toMatchObject({
      upstream: "https://api.bgm.tv/v0/subjects/400602",
    });

    const rBgmP1 = await worker.fetch(
      new Request("https://bgm.example.com/p1/episodes/1670640/comments", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rBgmP1.status).toBe(200);
    expect((await rBgmP1.json()) as { upstream: string }).toMatchObject({
      upstream: "https://next.bgm.tv/p1/episodes/1670640/comments",
    });

    const rLain = await worker.fetch(
      new Request("https://lain.example.com/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rLain.status).toBe(200);
    expect(rLain.headers.get("Content-Type")).toBe("image/png");

    // LAIN_HOST rejects double leading slash (pathname.slice(1))
    const rLainDoubleSlash = await worker.fetch(
      new Request("https://lain.example.com//img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rLainDoubleSlash.status).toBe(404);

    // When LAIN_HOST IS set, BGM_HOST does NOT serve /bgm/lain/* (preserves subdomain isolation)
    const rIsolated = await worker.fetch(
      new Request("https://bgm.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      env,
      createMockCtx(),
    );
    expect(rIsolated.status).toBe(404);

    // When BGM_HOST is set WITHOUT LAIN_HOST, /bgm/lain/* falls back cleanly to lain proxy
    const envNoLainHost = createTestEnv({
      BGM_HOST: "bgm.example.com",
      LAIN_HOST: "",
    });
    const rFallback = await worker.fetch(
      new Request("https://bgm.example.com/bgm/lain/img/smiles/tv/01.gif", {
        headers: { Authorization: "Bearer desktop-key-alpha" },
      }),
      envNoLainHost,
      createMockCtx(),
    );
    expect(rFallback.status).toBe(200);
    expect(rFallback.headers.get("Content-Type")).toBe("image/png");
  });

  it("returns 404 without auth challenge on unknown scanner paths", async () => {
    const res = await worker.fetch(
      new Request("https://gw.example.com/wp-login.php"),
      createTestEnv(),
      createMockCtx(),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });
});
