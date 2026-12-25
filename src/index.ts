import { resolveConfig, type Env } from "./env.ts";
import { applyHstsHeader, jsonError, sanitizeErrorMessage } from "./http.ts";
import { routeRequest } from "./router.ts";

export { resolveConfig, type Env, type ResolvedConfig } from "./env.ts";
export { computeDandanplaySignature } from "./dandanplay.ts";
export { rewriteLainUrlsInJsonText, rewriteLainUrlsInJsonValue } from "./bangumi.ts";
export { validateLainAssetPath } from "./lain.ts";
export { routeRequest } from "./router.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const config = resolveConfig(env);
      return await routeRequest(request, config, ctx);
    } catch (err) {
      console.error("[cfdanban] unhandled worker error", {
        error: sanitizeErrorMessage(err),
      });
      let isHttps = false;
      try {
        isHttps = new URL(request.url).protocol === "https:";
      } catch {
        // ignore invalid URL
      }
      return applyHstsHeader(
        jsonError(500, "internal_error", "Unexpected gateway error"),
        isHttps,
      );
    }
  },
} satisfies ExportedHandler<Env>;
