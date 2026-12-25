import { describe, expect, it } from "vitest";
import { isLoopbackHostname, resolveConfig } from "../src/env.ts";

describe("Environment configuration parsing & clamping", () => {
  it("resolves safe defaults when env is empty", () => {
    const cfg = resolveConfig({});
    expect(cfg.gatewayApiKeys).toEqual([]);
    expect(cfg.dandanAppId).toBe("");
    expect(cfg.dandanAppSecret).toBe("");
    expect(cfg.dandanUpstreamOrigin).toBe("https://api.dandanplay.net");
    expect(cfg.bgmV0UpstreamOrigin).toBe("https://api.bgm.tv");
    expect(cfg.bgmP1UpstreamOrigin).toBe("https://next.bgm.tv");
    expect(cfg.bgmLainUpstreamOrigin).toBe("https://lain.bgm.tv");
    expect(cfg.enableLainProxy).toBe(false);
    expect(cfg.rewriteBgmImageUrls).toBe(false);
    expect(cfg.allowPublicHealth).toBe(false);
    expect(cfg.rateLimitScope).toBe("ip");
    expect(cfg.upstreamUserAgent).toContain("https://github.com/BeingNoAbility/cfdanban");
    expect(cfg.dandanHost).toBe("");
    expect(cfg.bgmHost).toBe("");
    expect(cfg.lainHost).toBe("");
    expect(cfg.cacheOrigin).toBe("");
    expect(cfg.upstreamTimeoutMs).toBe(10_000);
    expect(cfg.maxImageBytes).toBe(4 * 1024 * 1024);
    expect(cfg.cacheVersion).toBe("v1");
    expect(cfg.upstreamRateLimiter).toBeUndefined();

    expect(resolveConfig({ RATE_LIMIT_SCOPE: "key" }).rateLimitScope).toBe("key");
    expect(resolveConfig({ RATE_LIMIT_SCOPE: "invalid" }).rateLimitScope).toBe("ip");
    const mockLimiter: RateLimit = {
      limit: async () => ({ success: true }),
    };
    expect(resolveConfig({ UPSTREAM_RATE_LIMITER: mockLimiter }).upstreamRateLimiter).toBe(
      mockLimiter,
    );
  });

  it("enforces HTTPS on upstream and cache origins while exempting loopback hosts", () => {
    const cfg = resolveConfig({
      DANDAN_UPSTREAM_ORIGIN: "http://api.dandanplay.net",
      BGM_V0_UPSTREAM_ORIGIN: "http://127.0.0.1:8080/",
      BGM_P1_UPSTREAM_ORIGIN: "http://localhost:9000",
      BGM_LAIN_UPSTREAM_ORIGIN: "http://[::1]:9001/",
      CACHE_ORIGIN: "http://evil.example.com",
    });

    // Cleartext non-loopback rejected back to default
    expect(cfg.dandanUpstreamOrigin).toBe("https://api.dandanplay.net");
    expect(cfg.cacheOrigin).toBe("");

    // Loopback http:// allowed for local dev/testing
    expect(cfg.bgmV0UpstreamOrigin).toBe("http://127.0.0.1:8080");
    expect(cfg.bgmP1UpstreamOrigin).toBe("http://localhost:9000");
    expect(cfg.bgmLainUpstreamOrigin).toBe("http://[::1]:9001");

    // Non-loopback lookalikes and credentialed URLs are rejected
    const tricky = resolveConfig({
      DANDAN_UPSTREAM_ORIGIN: "http://127.0.0.1.evil.com",
      BGM_V0_UPSTREAM_ORIGIN: "http://localhost.evil.com",
      BGM_P1_UPSTREAM_ORIGIN: "https://user:pass@next.bgm.tv",
      BGM_LAIN_UPSTREAM_ORIGIN: "ftp://lain.bgm.tv",
      CACHE_ORIGIN: "https://api.example.com/ignored-path",
    });
    expect(tricky.dandanUpstreamOrigin).toBe("https://api.dandanplay.net");
    expect(tricky.bgmV0UpstreamOrigin).toBe("https://api.bgm.tv");
    expect(tricky.bgmP1UpstreamOrigin).toBe("https://next.bgm.tv");
    expect(tricky.bgmLainUpstreamOrigin).toBe("https://lain.bgm.tv");
    expect(tricky.cacheOrigin).toBe("https://api.example.com");
  });

  it("normalizes parseHost via URL stripping scheme, port, path, and trailing FQDN dot", () => {
    const cfg = resolveConfig({
      DANDAN_HOST: "https://DANDAN.Example.Com:8443/some/path",
      BGM_HOST: "bgm.example.com.:443/",
      LAIN_HOST: "  lain.example.com.  ",
    });
    expect(cfg.dandanHost).toBe("dandan.example.com");
    expect(cfg.bgmHost).toBe("bgm.example.com");
    expect(cfg.lainHost).toBe("lain.example.com");

    const invalid = resolveConfig({
      DANDAN_HOST: "javascript:alert(1)",
      BGM_HOST: "https://user:pass@bgm.example.com",
      LAIN_HOST: "not a valid host",
    });
    expect(invalid.dandanHost).toBe("");
    expect(invalid.bgmHost).toBe("");
    expect(invalid.lainHost).toBe("");
  });

  it("clamps MAX_IMAGE_BYTES to [64 KiB, 8 MiB], UPSTREAM_TIMEOUT_MS, and supports TTL=0", () => {
    const high = resolveConfig({
      MAX_IMAGE_BYTES: String(16 * 1024 * 1024),
      UPSTREAM_TIMEOUT_MS: "999999",
      CACHE_TTL_BGM_IMAGE: "0",
      CACHE_TTL_DANDAN_COMMENT: "0",
      CACHE_VERSION: "bad/version!",
    });
    expect(high.maxImageBytes).toBe(8 * 1024 * 1024);
    expect(high.upstreamTimeoutMs).toBe(30_000);
    expect(high.cacheTtl.bgmImage).toBe(0);
    expect(high.cacheTtl.dandanComment).toBe(0);
    expect(high.cacheVersion).toBe("v1");

    const low = resolveConfig({
      MAX_IMAGE_BYTES: "1024",
      UPSTREAM_TIMEOUT_MS: "100",
      CACHE_VERSION: "v2.1_beta-3",
      ENABLE_LAIN_PROXY: "off",
      REWRITE_BGM_IMAGE_URLS: "1",
      ALLOW_PUBLIC_HEALTH: "yes",
    });
    expect(low.maxImageBytes).toBe(64 * 1024);
    expect(low.upstreamTimeoutMs).toBe(1_000);
    expect(low.cacheVersion).toBe("v2.1_beta-3");
    expect(low.enableLainProxy).toBe(false);
    expect(low.rewriteBgmImageUrls).toBe(true);
    expect(low.allowPublicHealth).toBe(true);
  });

  it("deduplicates gateway keys and detects loopback hostnames accurately", () => {
    const cfg = resolveConfig({
      GATEWAY_API_KEYS: " key-a, key-b \n key-a , , key-c ",
    });
    expect(cfg.gatewayApiKeys).toEqual(["key-a", "key-b", "key-c"]);

    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("LOCALHOST.")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("localhost.evil.com")).toBe(false);
    expect(isLoopbackHostname("127.0.0.2")).toBe(false);
  });
});
