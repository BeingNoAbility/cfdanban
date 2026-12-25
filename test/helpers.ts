import type { Env } from "../src/env.ts";

interface CachedEntry {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
  ageSeconds?: number;
}

function etagMatches(ifNoneMatch: string, etag: string | null): boolean {
  if (!etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const stripWeak = (v: string) => v.trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  return trimmed
    .split(",")
    .map(stripWeak)
    .some((candidate) => candidate === target);
}

export class MockEdgeCache {
  private readonly store = new Map<string, CachedEntry>();
  public failNextMatchError: Error | null = null;
  public failNextPutError: Error | null = null;

  async match(request: Request | string): Promise<Response | undefined> {
    if (this.failNextMatchError) {
      const err = this.failNextMatchError;
      this.failNextMatchError = null;
      throw err;
    }
    const req = typeof request === "string" ? new Request(request) : request;
    const entry = this.store.get(req.url);
    if (!entry) return undefined;

    const headers = new Headers(entry.headers);
    if (entry.ageSeconds !== undefined) {
      headers.set("Age", String(entry.ageSeconds));
    }

    const inm = req.headers.get("If-None-Match");
    const ims = req.headers.get("If-Modified-Since");
    if (inm) {
      if (etagMatches(inm, headers.get("ETag"))) {
        return new Response(null, {
          status: 304,
          statusText: "Not Modified",
          headers,
        });
      }
    } else if (ims) {
      const lm = headers.get("Last-Modified");
      if (lm) {
        const imsDate = Date.parse(ims);
        const lmDate = Date.parse(lm);
        if (!Number.isNaN(imsDate) && !Number.isNaN(lmDate) && lmDate <= imsDate) {
          return new Response(null, {
            status: 304,
            statusText: "Not Modified",
            headers,
          });
        }
      }
    }

    return new Response(entry.body.slice(0), {
      status: entry.status,
      statusText: entry.statusText,
      headers,
    });
  }

  async put(request: Request | string, response: Response): Promise<void> {
    if (this.failNextPutError) {
      const err = this.failNextPutError;
      this.failNextPutError = null;
      throw err;
    }
    const key = typeof request === "string" ? request : request.url;
    const body = await response.arrayBuffer();
    this.store.set(key, {
      status: response.status,
      statusText: response.statusText,
      headers: Array.from(response.headers.entries()),
      body,
    });
  }

  setAge(key: string, ageSeconds: number): void {
    const entry = this.store.get(key);
    if (entry) {
      entry.ageSeconds = ageSeconds;
    }
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }

  keys(): string[] {
    return Array.from(this.store.keys());
  }
}

export class MockCacheStorage {
  private readonly named = new Map<string, MockEdgeCache>();
  public readonly defaultCache = new MockEdgeCache();

  get default(): MockEdgeCache {
    return this.defaultCache;
  }

  async open(cacheName: string): Promise<MockEdgeCache> {
    let cache = this.named.get(cacheName);
    if (!cache) {
      cache = new MockEdgeCache();
      this.named.set(cacheName, cache);
    }
    return cache;
  }

  getNamed(cacheName: string): MockEdgeCache | undefined {
    return this.named.get(cacheName);
  }

  cacheNames(): string[] {
    return Array.from(this.named.keys());
  }

  size(): number {
    let total = this.defaultCache.size();
    for (const c of this.named.values()) {
      total += c.size();
    }
    return total;
  }

  keys(): string[] {
    const out = this.defaultCache.keys();
    for (const c of this.named.values()) {
      out.push(...c.keys());
    }
    return out;
  }

  clear(): void {
    this.defaultCache.clear();
    for (const c of this.named.values()) {
      c.clear();
    }
  }
}

export function installMockEdgeCache(): MockCacheStorage {
  const storage = new MockCacheStorage();
  Object.defineProperty(globalThis, "caches", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

export interface MockExecutionContext extends ExecutionContext {
  flush(): Promise<void>;
}

export function createMockCtx(): MockExecutionContext {
  const pending: Promise<unknown>[] = [];
  return {
    props: {},
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    async flush() {
      await Promise.all(pending.splice(0, pending.length));
    },
  } as unknown as MockExecutionContext;
}

export function createTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    GATEWAY_API_KEYS: "desktop-key-alpha,android-key-beta",
    DANDAN_APP_ID: "uvuapp",
    DANDAN_APP_SECRET: "secret123",
    UPSTREAM_USER_AGENT: "cfdanban-test/1.0.0",
    DANDAN_UPSTREAM_ORIGIN: "https://api.dandanplay.net",
    BGM_V0_UPSTREAM_ORIGIN: "https://api.bgm.tv",
    BGM_P1_UPSTREAM_ORIGIN: "https://next.bgm.tv",
    BGM_LAIN_UPSTREAM_ORIGIN: "https://lain.bgm.tv",
    ENABLE_LAIN_PROXY: "true",
    REWRITE_BGM_IMAGE_URLS: "false",
    ALLOW_PUBLIC_HEALTH: "false",
    UPSTREAM_TIMEOUT_MS: "5000",
    MAX_IMAGE_BYTES: "4194304",
    CACHE_VERSION: "v1",
    ...overrides,
  };
}
