export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export const HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains";
export const MAX_CACHEABLE_JSON_BYTES = 8 * 1024 * 1024;

const STRICT_JSON_MEDIA_TYPE_RE = /^application\/(?:[a-z0-9.+-]+\+)?json$/i;

export interface JsonErrorOptions {
  retryAfterSeconds?: number;
  headers?: Record<string, string>;
}

export type UpstreamServiceName = "dandan" | "bgm" | "lain";

/**
 * Emits a strictly sanitized upstream warning without keys, IPs, URLs, queries, or response bodies.
 */
export function logUpstreamWarn(
  service: UpstreamServiceName,
  status: number,
  code: string,
): void {
  console.warn("[cfdanban] upstream issue", { service, status, code });
}

export function sanitizeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message.replace(/[\r\n]+/g, " ").slice(0, 160);
    return msg ? `${err.name}: ${msg}` : err.name;
  }
  if (typeof err === "string") {
    return err.replace(/[\r\n]+/g, " ").slice(0, 160);
  }
  return "unknown_error";
}

export function applySecurityHeaders(headers: Headers): Headers {
  for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return headers;
}

export function applyHstsHeader(response: Response, isHttps: boolean): Response {
  if (!isHttps) return response;
  try {
    response.headers.set("Strict-Transport-Security", HSTS_HEADER_VALUE);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("Strict-Transport-Security", HSTS_HEADER_VALUE);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function isStrictJsonContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(";", 1)[0]?.trim() ?? "";
  return STRICT_JSON_MEDIA_TYPE_RE.test(mediaType);
}

export function jsonError(
  status: number,
  code: string,
  message: string,
  options: JsonErrorOptions = {},
): Response {
  const headers = applySecurityHeaders(new Headers());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Cache", "BYPASS");

  const errorPayload: Record<string, unknown> = { code, message };
  if (options.retryAfterSeconds !== undefined) {
    const clamped = Math.max(1, Math.min(120, Math.ceil(options.retryAfterSeconds)));
    headers.set("Retry-After", String(clamped));
    errorPayload.retryAfterSeconds = clamped;
  }

  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headers.set(k, v);
    }
  }

  return new Response(JSON.stringify({ error: errorPayload }), { status, headers });
}

export function jsonOk(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = applySecurityHeaders(new Headers());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

export function emptyOk(status = 204, extraHeaders?: Record<string, string>): Response {
  const headers = applySecurityHeaders(new Headers());
  headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(null, { status, headers });
}

export function parsePositiveIntId(raw: string): string | null {
  return /^[1-9]\d{0,15}$/.test(raw) ? raw : null;
}

export function parseIntParam(
  raw: string | null,
  min: number,
  max: number,
): number | null | "invalid" {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (!/^-?\d+$/.test(trimmed)) return "invalid";
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) return "invalid";
  return value;
}

export function parseBooleanParam(raw: string | null): "true" | "false" | null | "invalid" {
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  if (trimmed === "true" || trimmed === "false") return trimmed;
  return "invalid";
}

export function parseDeclaredContentLength(headers: Headers): number | null {
  if (headers.has("Content-Encoding")) return null;
  const raw = headers.get("Content-Length")?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export type ReadBodyResult =
  | { ok: true; text: string }
  | { ok: false; response: Response };

export async function readLimitedTextBody(
  request: Request,
  maxBytes: number,
): Promise<ReadBodyResult> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        response: jsonError(400, "invalid_content_length", "Invalid Content-Length header"),
      };
    }
    const declared = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return {
        ok: false,
        response: jsonError(
          413,
          "payload_too_large",
          `Request body exceeds limit of ${maxBytes} bytes`,
        ),
      };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          response: jsonError(
            413,
            "payload_too_large",
            `Request body exceeds limit of ${maxBytes} bytes`,
          ),
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      response: jsonError(400, "invalid_body", "Failed to read request body"),
    };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(combined);
    return { ok: true, text };
  } catch {
    return {
      ok: false,
      response: jsonError(400, "invalid_utf8", "Request body must be valid UTF-8"),
    };
  }
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`)
    .join(",")}}`;
}

export function parseRetryAfterSeconds(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(sec)) {
      return Math.max(1, Math.min(120, sec));
    }
    return 120;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
    return Math.max(1, Math.min(120, diffSec));
  }
  return undefined;
}

export interface UpstreamFetchSuccess {
  ok: true;
  response: Response;
  signal: AbortSignal;
  clearTimeout: () => void;
  isTimedOut: () => boolean;
}

export type UpstreamFetchResult =
  | UpstreamFetchSuccess
  | {
      ok: false;
      response: Response;
      status: number;
      code: "upstream_timeout" | "upstream_unreachable";
    };

/**
 * Fetches an upstream URL while keeping the `AbortController` deadline active until the
 * caller explicitly clears it (after buffered body consumption or passthrough stream finish/cancel).
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit<RequestInitCfProperties>,
  timeoutMs: number,
): Promise<UpstreamFetchResult> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timedOut = true;
    controller.abort("upstream_timeout");
  }, timeoutMs);

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  try {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
    return {
      ok: true,
      response,
      signal: controller.signal,
      clearTimeout: clear,
      isTimedOut: () => timedOut || controller.signal.aborted,
    };
  } catch (err) {
    clear();
    const isAbort =
      timedOut ||
      controller.signal.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    if (isAbort) {
      return {
        ok: false,
        status: 504,
        code: "upstream_timeout",
        response: jsonError(504, "upstream_timeout", "Upstream request timed out"),
      };
    }
    return {
      ok: false,
      status: 502,
      code: "upstream_unreachable",
      response: jsonError(502, "upstream_unreachable", "Failed to reach upstream service"),
    };
  }
}

export type BoundedPeekResult =
  | { status: "complete"; bytes: Uint8Array }
  | {
      status: "exceeded";
      chunks: Uint8Array[];
      reader: ReadableStreamDefaultReader<Uint8Array>;
    }
  | { status: "timeout" }
  | { status: "error" };

/**
 * Reads an upstream response body up to `maxBytes` under an active `AbortSignal` deadline.
 * - If the entire body fits within `maxBytes`, returns `{ status: "complete", bytes }`.
 * - If `preallocLength` is provided (`<= maxBytes`), pre-allocates a single `Uint8Array` to minimize peak RAM.
 * - If the body exceeds `maxBytes`, either cancels the reader (`cancelOnExceed = true`) or returns
 *   the already-read chunks + active reader (`cancelOnExceed = false`) for seamless passthrough streaming.
 */
export async function readUpstreamBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  fetched: UpstreamFetchSuccess,
  options: { preallocLength?: number | null; cancelOnExceed: boolean },
): Promise<BoundedPeekResult> {
  if (!body) {
    return { status: "complete", bytes: new Uint8Array(0) };
  }
  if (fetched.isTimedOut()) {
    await body.cancel("upstream_timeout").catch(() => {});
    return { status: "timeout" };
  }

  const reader = body.getReader();
  const usePrealloc =
    options.cancelOnExceed &&
    options.preallocLength !== undefined &&
    options.preallocLength !== null &&
    options.preallocLength >= 0 &&
    options.preallocLength <= maxBytes;

  let preallocBuf: Uint8Array | null = usePrealloc
    ? new Uint8Array(options.preallocLength!)
    : null;
  const chunks: Uint8Array[] = [];
  let total = 0;

  let onAbort: (() => void) | undefined;
  const detachAbort = (): void => {
    if (onAbort) {
      fetched.signal.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
  };
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new Error("upstream_timeout"));
      void reader.cancel("upstream_timeout").catch(() => {});
    };
    fetched.signal.addEventListener("abort", onAbort, { once: true });
  });
  // Prevent unhandled rejection if abort fires while reader.cancel() is awaited after Promise.race settles.
  void abortPromise.catch(() => {});

  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (fetched.isTimedOut()) {
        detachAbort();
        void reader.cancel("upstream_timeout").catch(() => {});
        return { status: "timeout" };
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const nextTotal = total + value.byteLength;
      if (nextTotal > maxBytes) {
        detachAbort();
        if (options.cancelOnExceed) {
          await reader.cancel("size_limit_exceeded").catch(() => {});
          return { status: "exceeded", chunks: [], reader };
        }
        if (preallocBuf) {
          if (total > 0) chunks.push(preallocBuf.subarray(0, total));
          preallocBuf = null;
        }
        chunks.push(value);
        return { status: "exceeded", chunks, reader };
      }

      if (preallocBuf) {
        if (nextTotal <= preallocBuf.byteLength) {
          preallocBuf.set(value, total);
        } else {
          // Stream unexpectedly delivered more than declaredLength (still <= maxBytes): switch to chunk list
          if (total > 0) chunks.push(preallocBuf.subarray(0, total));
          preallocBuf = null;
          chunks.push(value);
        }
      } else {
        chunks.push(value);
      }
      total = nextTotal;
    }
  } catch {
    if (fetched.isTimedOut()) {
      return { status: "timeout" };
    }
    return { status: "error" };
  } finally {
    detachAbort();
  }

  if (fetched.isTimedOut()) {
    return { status: "timeout" };
  }

  if (preallocBuf) {
    return {
      status: "complete",
      bytes: total === preallocBuf.byteLength ? preallocBuf : preallocBuf.subarray(0, total),
    };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "complete", bytes: combined };
}

/**
 * Wraps an upstream `ReadableStream` (or a partially-peeked chunk list + reader) so the
 * active upstream timeout clears on stream end/cancel/error and aborts the stream on timeout.
 */
export function wrapStreamWithTimeout(
  source:
    | { kind: "body"; body: ReadableStream<Uint8Array> | null }
    | {
        kind: "peeked";
        chunks: Uint8Array[];
        reader: ReadableStreamDefaultReader<Uint8Array>;
      },
  fetched: UpstreamFetchSuccess,
): ReadableStream<Uint8Array> | null {
  if (source.kind === "body" && !source.body) {
    fetched.clearTimeout();
    return null;
  }

  const pendingChunks = source.kind === "peeked" ? source.chunks.slice() : [];
  let chunkIndex = 0;
  const reader =
    source.kind === "peeked" ? source.reader : source.body!.getReader();

  let finished = false;
  let onAbort: (() => void) | undefined;

  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    if (onAbort) {
      fetched.signal.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
    fetched.clearTimeout();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (fetched.isTimedOut()) {
        cleanup();
        void reader.cancel("upstream_timeout").catch(() => {});
        controller.error(new Error("upstream_timeout"));
        return;
      }
      onAbort = () => {
        if (finished) return;
        cleanup();
        try {
          controller.error(new Error("upstream_timeout"));
        } catch {
          // stream already closed or errored
        }
        void reader.cancel("upstream_timeout").catch(() => {});
      };
      fetched.signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      while (!finished) {
        while (chunkIndex < pendingChunks.length) {
          const nextChunk = pendingChunks[chunkIndex++]!;
          if (nextChunk.byteLength > 0) {
            controller.enqueue(nextChunk);
            return;
          }
        }
        try {
          const { done, value } = await reader.read();
          if (finished) return;
          if (fetched.isTimedOut()) {
            cleanup();
            controller.error(new Error("upstream_timeout"));
            void reader.cancel("upstream_timeout").catch(() => {});
            return;
          }
          if (done) {
            cleanup();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        } catch (err) {
          if (finished) return;
          cleanup();
          controller.error(err);
          return;
        }
      }
    },
    async cancel(reason) {
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export function buildCleanUpstreamJsonHeaders(
  upstreamRes: Response,
  clientCacheTtlSeconds: number,
  cacheStatus: "HIT" | "MISS" | "BYPASS",
): Headers {
  const headers = applySecurityHeaders(new Headers());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("X-Cache", cacheStatus);

  if (upstreamRes.status === 200 && clientCacheTtlSeconds > 0) {
    headers.set("Cache-Control", `private, max-age=${clientCacheTtlSeconds}`);
  } else {
    headers.set("Cache-Control", "no-store");
  }

  if (upstreamRes.status === 429) {
    const retryAfter = parseRetryAfterSeconds(upstreamRes.headers.get("Retry-After")) ?? 5;
    headers.set("Retry-After", String(retryAfter));
  }

  return headers;
}
