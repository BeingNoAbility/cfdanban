import { handleBangumi } from "./bangumi.ts";
import { handleDandanplay } from "./dandanplay.ts";
import { isLoopbackHostname, type ResolvedConfig } from "./env.ts";
import { applyHstsHeader, emptyOk, jsonError, jsonOk } from "./http.ts";
import { handleLainImage } from "./lain.ts";
import {
  authenticateRequest,
  blockBrowserRequests,
  resolveRateLimitSubject,
  type CustomTokenVerifier,
} from "./security.ts";

export type ServiceTarget =
  | { kind: "health" }
  | { kind: "dandan"; subpath: string }
  | { kind: "bgm"; subpath: string }
  | { kind: "lain"; relativePath: string }
  | { kind: "not_found" };

export function resolveTarget(url: URL, config: ResolvedConfig): ServiceTarget {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const pathname = url.pathname;

  if (pathname === "/health" || pathname === "/health/") {
    return { kind: "health" };
  }

  // Optional multi-subdomain routing (when explicitly configured via DANDAN_HOST / BGM_HOST / LAIN_HOST)
  if (config.dandanHost && host === config.dandanHost) {
    return { kind: "dandan", subpath: pathname };
  }
  if (config.bgmHost && host === config.bgmHost) {
    // Allow /bgm/lain* fallback under BGM_HOST only when LAIN_HOST is not configured
    // (preserves strict subdomain isolation whenever LAIN_HOST is explicitly set).
    if (!config.lainHost) {
      if (pathname === "/bgm/lain") {
        return { kind: "lain", relativePath: "" };
      }
      if (pathname.startsWith("/bgm/lain/")) {
        return { kind: "lain", relativePath: pathname.slice("/bgm/lain/".length) };
      }
    }
    return { kind: "bgm", subpath: pathname };
  }
  if (config.lainHost && host === config.lainHost) {
    return { kind: "lain", relativePath: pathname.slice(1) };
  }

  // Default single-domain path-prefix routing
  if (pathname === "/dandan" || pathname.startsWith("/dandan/")) {
    return { kind: "dandan", subpath: pathname.slice("/dandan".length) || "/" };
  }

  if (pathname === "/bgm/lain") {
    return { kind: "lain", relativePath: "" };
  }
  if (pathname.startsWith("/bgm/lain/")) {
    return { kind: "lain", relativePath: pathname.slice("/bgm/lain/".length) };
  }

  if (pathname === "/bgm" || pathname.startsWith("/bgm/")) {
    return { kind: "bgm", subpath: pathname.slice("/bgm".length) || "/" };
  }

  return { kind: "not_found" };
}

async function dispatchRoute(
  request: Request,
  url: URL,
  config: ResolvedConfig,
  ctx: ExecutionContext,
  customVerifier?: CustomTokenVerifier,
): Promise<Response> {
  // Layer 1a guard: block browser CORS/Origin/Sec-Fetch requests before auth or routing.
  const browserBlocked = blockBrowserRequests(request);
  if (browserBlocked) return browserBlocked;

  // Layer 1b guard: require HTTPS on all non-loopback hosts to prevent credential & cache downgrade.
  if (url.protocol !== "https:" && !isLoopbackHostname(url.hostname)) {
    return jsonError(403, "https_required", "HTTPS is required for all gateway requests");
  }

  const target = resolveTarget(url, config);
  const method = request.method.toUpperCase();

  if (target.kind === "not_found") {
    return jsonError(404, "not_found", "Endpoint not found");
  }

  if (target.kind === "health") {
    if (!config.allowPublicHealth) {
      const auth = await authenticateRequest(request, config, customVerifier);
      if (!auth.ok) return auth.response;
      if (method !== "GET" && method !== "HEAD") {
        return jsonError(405, "method_not_allowed", "Use GET or HEAD for /health", {
          headers: { Allow: "GET, HEAD" },
        });
      }
      if (method === "HEAD") return emptyOk(204);
      return jsonOk({
        ok: true,
        service: "cfdanban",
        routes: {
          dandan: Boolean(config.dandanAppId && config.dandanAppSecret),
          bgm: true,
          lain: config.enableLainProxy,
        },
      });
    }
    if (method !== "GET" && method !== "HEAD") {
      return jsonError(405, "method_not_allowed", "Use GET or HEAD for /health", {
        headers: { Allow: "GET, HEAD" },
      });
    }
    // Public health returns minimal payload without leaking internal configuration state.
    if (method === "HEAD") return emptyOk(204);
    return jsonOk({ ok: true });
  }

  // Every API and image proxy route requires valid gateway authentication before touching cache or upstream.
  const auth = await authenticateRequest(request, config, customVerifier);
  if (!auth.ok) return auth.response;

  if (target.kind === "dandan") {
    if (method === "HEAD" && target.subpath === "/") {
      if (!config.dandanAppId || !config.dandanAppSecret) {
        return jsonError(
          503,
          "dandanplay_not_configured",
          "DanDanPlay AppID/AppSecret credentials are not configured",
        );
      }
      return emptyOk(204);
    }
    const rlSubject = config.upstreamRateLimiter
      ? await resolveRateLimitSubject(request, config, auth.keyId)
      : auth.keyId;
    return handleDandanplay(request, target.subpath, url, config, ctx, rlSubject);
  }

  if (target.kind === "bgm") {
    if (
      method === "HEAD" &&
      (target.subpath === "/" || target.subpath === "/p1" || target.subpath === "/p1/")
    ) {
      return emptyOk(204);
    }
    const rlSubject = config.upstreamRateLimiter
      ? await resolveRateLimitSubject(request, config, auth.keyId)
      : auth.keyId;
    return handleBangumi(request, target.subpath, url, config, ctx, rlSubject);
  }

  return handleLainImage(request, target.relativePath, url, config, ctx);
}

export async function routeRequest(
  request: Request,
  config: ResolvedConfig,
  ctx: ExecutionContext,
  customVerifier?: CustomTokenVerifier,
): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";
  const response = await dispatchRoute(request, url, config, ctx, customVerifier);
  return applyHstsHeader(response, isHttps);
}
