# cfdanban

面向播放器客户端（如 `mpvhub` 的 `uvu-anime` 插件及自建客户端）的 **Cloudflare Workers 统一只读 API 网关**：

- **密钥永不离开服务端**：弹弹play 官方 `AppID` / `AppSecret` 仅保存在 Cloudflare Worker Secrets 中，由边缘节点使用 Web Crypto 实时计算 `X-Timestamp` / `X-Signature` 并签名转发；
- **1:1 复刻官方 API 路径与响应契约**：同时覆盖 DanDanPlay v2、Bangumi 官方 `v0`、Bangumi Next `p1` 及可选 `lain.bgm.tv` 图片代理，客户端切线只需替换 `Base URL` 并附带统一鉴权头；
- **严格只读白名单与分层防盗刷**：强制 HTTPS（本地回环 `localhost` / `127.0.0.1` / `[::1]` 除外）并下发 `HSTS` / `CSP` / `CORP`，只放行播放器所需的公共只读端点，屏蔽登录/写操作/开放代理，拒绝浏览器跨域（`Origin` / `Sec-Fetch-*` / `OPTIONS`），支持多 Key 平滑轮换与命名 Cache API 边缘缓存。

---

## 路由映射（单域名默认模式）

假设你绑定了自定义域名 `https://api.example.com`：

| 网关路径 | 上游官方地址 | 默认边缘缓存 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET`/`HEAD /health` | Worker 本地响应 | `no-store` | 健康与存活探针（默认先鉴权再检查方法） |
| `HEAD /dandan`、`HEAD /bgm`、`HEAD /bgm/p1` | Worker 本地响应 | `no-store` | 客户端「测试连接」探针（`204`） |
| `POST /dandan/api/v2/match` | `api.dandanplay.net/api/v2/match` | 不缓存 | 文件哈希/文件名匹配（请求体 ≤ 8 KiB；`matchMode` 大小写不敏感，`hashOnly` 允许省略 `fileName` 但强校验 32 位 hex `fileHash`） |
| `GET /dandan/api/v2/comment/:id` | `api.dandanplay.net/api/v2/comment/:id` | 6 小时 | 弹幕拉取（`from` 支持 `int64`；非零 `from` 增量游标绕过边缘缓存；小体 `{"success":false}` 业务错误不缓存） |
| `GET /dandan/api/v2/search/anime` | `api.dandanplay.net/api/v2/search/anime` | 1 小时 | 搜番（支持 `keyword`/`type`；小体 `{"success":false}` 不缓存） |
| `GET /dandan/api/v2/search/episodes` | `api.dandanplay.net/api/v2/search/episodes` | 6 小时 | 搜剧集（支持 `anime`/`episode`/`tmdbId`） |
| `GET /dandan/api/v2/bangumi/:id` | `api.dandanplay.net/api/v2/bangumi/:id` | 6 小时 | 番剧详情与剧集列表 |
| `GET /dandan/api/v2/related/:id` | `api.dandanplay.net/api/v2/related/:id` | 6 小时 | 第三方关联弹幕源 |
| `GET /dandan/api/v2/bangumi/shin` | `api.dandanplay.net/api/v2/bangumi/shin` | 6 小时 | 新番列表（支持 `filterAdultContent`） |
| `POST /bgm/v0/search/subjects` | `api.bgm.tv/v0/search/subjects` | 30 分钟 | 官方搜索（`limit <= 50`；支持 `v0` `filter.{type,meta_tags,tag,air_date,rating,rating_count,rank,nsfw}`、纯筛选空 `keyword:""`、规范化 POST 缓存） |
| `GET /bgm/v0/subjects/:id` | `api.bgm.tv/v0/subjects/:id` | 12 小时 | 条目详情 |
| `GET /bgm/v0/subjects/:id/subjects` | `api.bgm.tv/v0/subjects/:id/subjects` | 12 小时 | 关联/续集条目图 |
| `GET /bgm/v0/episodes` | `api.bgm.tv/v0/episodes` | 1 小时 | 剧集列表（`subject_id`/`type`/`limit <= 200`/`offset`） |
| `GET /bgm/v0/episodes/:id` | `api.bgm.tv/v0/episodes/:id` | 1 小时 | 单集详情 |
| `POST /bgm/p1/search/subjects` | `next.bgm.tv/p1/search/subjects` | 30 分钟 | Next 搜索（`limit <= 100`；支持 `p1` 驼峰 `filter.{type,metaTags,tags,tag,date,rating,ratingCount,rank,nsfw}`、规范化 POST 缓存） |
| `GET /bgm/p1/subjects/:id` | `next.bgm.tv/p1/subjects/:id` | 12 小时 | Next 条目详情 |
| `GET /bgm/p1/subjects/:id/episodes` | `next.bgm.tv/p1/subjects/:id/episodes` | 1 小时 | Next 剧集列表（`limit <= 1000`） |
| `GET /bgm/p1/episodes/:id/comments` | `next.bgm.tv/p1/episodes/:id/comments` | 5 分钟 | 分集吐槽评论 |
| `GET /bgm/p1/subjects/:id/reviews` | `next.bgm.tv/p1/subjects/:id/reviews` | 10 分钟 | 条目长评列表（`limit <= 50`） |
| `GET /bgm/p1/blogs/:id` | `next.bgm.tv/p1/blogs/:id` | 10 分钟 | 日志/长评正文 |
| `GET /bgm/p1/blogs/:id/comments` | `next.bgm.tv/p1/blogs/:id/comments` | 10 分钟 | 日志/长评回复 |
| `GET`/`HEAD /bgm/lain/*` | `lain.bgm.tv/*` | 7 天 | 图片反代（默认关闭，需 `ENABLE_LAIN_PROXY = "true"` 开启；白名单路径 + 54 种官方 `img-proxy` 缩放预设、`image/*` 非 SVG、仅放行 `?r=&hd=` 并剥离后回源/缓存、有界缓冲默认 4 MiB / 上限 8 MiB、支持 `If-None-Match`/`If-Modified-Since` 304） |

> **客户端配置方式**：
> - DanDanPlay Base URL：`https://api.example.com/dandan`
> - Bangumi v0 Base URL：`https://api.example.com/bgm`
> - Bangumi Next p1 Base URL：`https://api.example.com/bgm/p1`
> - Bangumi Image Base URL：推荐保持 `https://lain.bgm.tv` 以节省 Workers 请求配额；如需网关加速则填 `https://api.example.com/bgm/lain`
> - 统一鉴权头（推荐）：`Authorization: Bearer <你的 Gateway Key>`（也兼容 `X-API-Key: <Key>`，长度上限 512 字节）

### 可选：多子域名模式

如果你希望客户端连路径前缀都省掉，可在 `wrangler.toml` 中绑定子域名并设置：

```toml
DANDAN_HOST = "dandan.example.com"
BGM_HOST = "bgm.example.com"
LAIN_HOST = "lain.example.com"
```

设置后同一个 Worker 会同时支持子域名直达（如 `https://dandan.example.com/api/v2/match`、`https://bgm.example.com/v0/subjects/400602`、`https://bgm.example.com/p1` `HEAD` 探针、`https://lain.example.com/img/smiles/tv/01.gif`）和路径前缀访问：
- 当同时配置了 `BGM_HOST` 与 `LAIN_HOST` 时，`BGM_HOST` 保持严格子域名隔离，图片路径仅由 `LAIN_HOST` 承接；
- 当仅配置了 `BGM_HOST` 且 `LAIN_HOST = ""` 时，`BGM_HOST` 会自动回退承接 `/bgm/lain/*`，确保 `REWRITE_BGM_IMAGE_URLS = "true"` 改写后的图片地址可正常访问。

---

## 边缘缓存架构说明

- 网关使用隔离的命名缓存 `caches.open("cfdanban-<CACHE_VERSION>")`，并以单一规范同区 Origin（按 `CACHE_ORIGIN` → 已配置主域名 → 请求 HTTPS 主机名的顺序）构造合成 Cache Key，避免与 `caches.default` / 出站 `fetch()` 缓存冲突。
- **有界预缓存校验与防缓存投毒**：`putCachedResponse` 永不将活跃的 `tee()` 流直接传给 `cache.put()`——已预缓冲的完整响应（图片代理、重写模式 JSON、小体 DanDanPlay 响应）通过 `prebufferedBytes` 零克隆直写；流式透传 JSON 在 `ctx.waitUntil` 内经 `readClonedBodyBounded` 有界缓冲（上限 `8 MiB`，包括 chunked / gzip 解压后超限响应均跳过缓存），并通过 O(1) `hasValidJsonByteFraming` 校验首尾 `{...}` / `[...]` 帧结构后才写入缓存，彻底杜绝中途超时、TCP 重置或静默提前 EOF 导致的截断缓存投毒。
- **单节点（Per-Colo）与 Tiered Caching 说明**：Cloudflare Workers Cache API（`caches.open()` / `caches.default`）属于 **单数据中心（per-colo）本地缓存**，**不兼容 Tiered Caching**；不同边缘节点会各自独立回源与缓存。如你调整了 `CACHE_TTL_*` 缩短过期时间，网关会基于 `Age` 头自动淘汰已超期缓存（也可通过递增 `CACHE_VERSION` 立即整体失效）。
- 图片代理出站请求显式携带 `Accept-Encoding: identity` 与 `cf: { cacheTtlByStatus: { "200-599": -1 } }`，确保 `CACHE_TTL_BGM_IMAGE = "0"` 与 `CACHE_VERSION` 始终生效，不受隐式静态文件缓存干扰。

---

## 本地开发与验证

```bash
npm install
cp .dev.vars.example .dev.vars   # 填入本地测试用密钥（.dev.vars / .dev.vars.* / .env* 均已 gitignore）

npm run check                    # 运行 TypeScript 类型检查 + 全部 Vitest 单测与真实 workerd 集成测试 + Wrangler 构建干跑
npm run dev                      # 本地启动 Worker（默认 http://127.0.0.1:8787，回环地址豁免 HTTPS 强校验）
```

本地测试请求示例（注意不要带 `Origin` 头）：

```bash
# 健康检查
curl -i -H "Authorization: Bearer replace_with_desktop_key" http://127.0.0.1:8787/health

# Bangumi Next p1 连通性探针
curl -i -I -H "Authorization: Bearer replace_with_desktop_key" http://127.0.0.1:8787/bgm/p1

# DanDanPlay 番剧搜索
curl -s -H "Authorization: Bearer replace_with_desktop_key" \
  "http://127.0.0.1:8787/dandan/api/v2/search/anime?keyword=%E8%8A%99%E8%8E%89%E8%8E%B2"

# Bangumi v0 条目搜索
curl -s -X POST \
  -H "Authorization: Bearer replace_with_desktop_key" \
  -H "Content-Type: application/json" \
  -d '{"keyword":"葬送的芙莉莲","sort":"match","filter":{"type":[2]}}' \
  "http://127.0.0.1:8787/bgm/v0/search/subjects?limit=5&offset=0"
```

---

## 生产部署指南

### 1. 绑定自定义域名与关闭预览入口
由于 `*.workers.dev` 在国内通常无法直连，且预览链接会绕过自定义域名的 WAF 规则，请将自己的域名托管到 Cloudflare，在 [wrangler.toml](./wrangler.toml)（或复制为已 gitignore 的本地配置 `wrangler.local.toml`，通过 `npx wrangler deploy --config wrangler.local.toml` 部署以避免在公开仓库中暴露个人域名）中取消注释并填入 `routes`（`custom_domain = true`），同时保持：
- `workers_dev = false`
- `preview_urls = false`
- `[observability] enabled = true`（仅记录脱敏后的错误摘要，绝不打印密钥或请求头）
- 在 Cloudflare Dashboard → **SSL/TLS → Edge Certificates** 开启 **Always Use HTTPS**（Worker 内部也会拒绝非回环 `http://` 请求并下发 `HSTS`）。

### 2. 配置 Secrets（切勿写入 `wrangler.toml`）

```bash
# 生成强随机客户端 Key（建议桌面端与安卓端各分配一个，逗号分隔）
openssl rand -hex 24
openssl rand -hex 24

npx wrangler login
npx wrangler secret put GATEWAY_API_KEYS    # 例如: key_desktop,key_android
npx wrangler secret put DANDAN_APP_ID       # 官方弹弹play AppID
npx wrangler secret put DANDAN_APP_SECRET   # 官方弹弹play AppSecret
```

### 3. 部署上线

```bash
npm run deploy
```

### 4. 零停机 Key 轮换与吊销

若某版本客户端的 Key 被提取刷量：
1. 生成新 Key，先更新 `GATEWAY_API_KEYS` 为 `旧Key,新Key` 并发布新版本客户端；
2. 待用户升级后，将 `GATEWAY_API_KEYS` 改为仅剩 `新Key` 即可瞬间吊销旧 Key——**你的弹弹play 官方 `AppSecret` 始终毫发无损**。

---

## 免费版防护与配额建议

1. **配置 Cloudflare WAF Custom Rules（免费版含 5 条规则，在进入 Worker 前拦截，消耗 0 次 Worker 配额）**
   在 Cloudflare Dashboard → **Security → Security rules / WAF → Custom rules** 中，针对**所有绑定的网关主机名**（单域名模式为 `api.example.com`；多子域名模式请同时覆盖 `dandan.example.com`、`bgm.example.com`、`lain.example.com`）添加拦截规则（下方统一使用 `lower(http.request.headers.names[*])[*]`，因为 Cloudflare 规则引擎在 **HTTP/1.1** 下会保留原始请求头大小写，例如 `Authorization` / `X-API-Key` / `Origin` / `Sec-Fetch-*`；不加 `lower(...)` 会导致经 HTTP/1.1 代理发来的合法鉴权头被误拦 `403`，且可能漏放首字母大写的浏览器头）：
   - **规则 1（阻断浏览器跨域与盗链）**：
     ```text
     (http.host in {"api.example.com" "dandan.example.com" "bgm.example.com" "lain.example.com"})
     and (
       http.request.method eq "OPTIONS"
       or any(lower(http.request.headers.names[*])[*] eq "origin")
       or any(lower(http.request.headers.names[*])[*] eq "sec-fetch-mode")
       or any(lower(http.request.headers.names[*])[*] eq "sec-fetch-site")
       or any(lower(http.request.headers.names[*])[*] eq "sec-fetch-dest")
       or any(lower(http.request.headers.names[*])[*] eq "sec-fetch-user")
     )
     ```
     动作：`Block`
   - **规则 2（阻断无鉴权头的扫描流量，保护 10 万次/天免费配额）**：
     ```text
     (http.host in {"api.example.com" "dandan.example.com" "bgm.example.com" "lain.example.com"})
     and not any(lower(http.request.headers.names[*])[*] eq "authorization")
     and not any(lower(http.request.headers.names[*])[*] eq "x-api-key")
     ```
     动作：`Block`
     > **重要提示**：如果你将 `ALLOW_PUBLIC_HEALTH = "true"` 用于外部无鉴权健康探针，请在规则 2 中增加 `and not (http.request.uri.path in {"/health" "/health/"})` 豁免 `/health`。
2. **配置 Cloudflare WAF Rate Limiting（免费版含 1 条规则，按 `URI Path` 匹配）**
   在 Cloudflare Dashboard → **Security → WAF → Rate limiting rules** 添加按 IP 限速规则（注意：Cloudflare **免费版** Rate Limiting Rules **不支持 `http.host` / `Hostname`**，仅支持 `URI Path` 与 `Verified Bot`，而上方的 **WAF Custom Rules** 在免费版支持 `http.host`；如需在限速规则中使用 `http.host` 需 Pro 及以上套餐）：
   - 匹配条件（单域名默认模式，可视化构建器选择 `URI Path` `starts with` `/dandan/` `OR` `URI Path` `starts with` `/bgm/`）：
     ```text
     starts_with(http.request.uri.path, "/dandan/") or starts_with(http.request.uri.path, "/bgm/")
     ```
     （若使用免费版多子域名模式，可改为匹配 `starts_with(http.request.uri.path, "/api/v2/") or starts_with(http.request.uri.path, "/v0/") or starts_with(http.request.uri.path, "/p1/")`）
   - 阈值建议：`60 requests / 10 seconds`（或按你的用户体量调整，例如 `30 requests / 10 seconds`）
   - 动作：`Block`（返回 `429`）
3. **可选：Workers `[[ratelimits]]` 绑定 `UPSTREAM_RATE_LIMITER`（免费版可用，需 `wrangler >= 4.36.0`，未绑定时自动零开销跳过）**
   已在网关代码中内置可选 `UPSTREAM_RATE_LIMITER` 限流钩子，在 [wrangler.toml](./wrangler.toml) 取消注释 `[[ratelimits]]` 即可生效：
   - **仅对回源 API 缓存 MISS 计费**：仅在鉴权、参数校验通过且边缘缓存未命中后、向 DanDanPlay / Bangumi 回源前触发（覆盖未缓存的 `POST /dandan/api/v2/match`、非零 `from` 增量游标及冷启动 API MISS）；**不计入**缓存 HIT（含 POST 搜索缓存命中）、`/health`、`HEAD` 探针、参数错误（`400`/`405`/`413`）及 `/bgm/lain/*` 图片代理（避免冷启动评论区批量加载头像/表情触发误杀）。
   - **按服务桶 + 非可逆 Key/IP 指纹隔离**：默认（`RATE_LIMIT_SCOPE = "ip"`）以 `${bucket}:${keyId}:${ipHash}`（`bucket` 为 `dandan` 或 `bgm`，`keyId` 为鉴权 Key 的 16 位 SHA-256 前缀，`ipHash` 为 `CF-Connecting-IP` 的 16 位 SHA-256 前缀，绝不记录原始密钥或明文 IP）隔离限流，避免共享桌面 Key 下单个异常用户连坐同机房正常用户；如需按共享 Key 总阀限流，可设为 `RATE_LIMIT_SCOPE = "key"`。
   - **客户端友好的限流与容错契约**：超限时返回 `429`、`Retry-After: 5` 与 `{"error":{"code":"gateway_rate_limited","retryAfterSeconds":5}}`（低于客户端 15s 严重熔断阈值，不误触发 5 分钟熔断）；绑定异常时默认 **fail-open** 并记录脱敏 `console.warn`；`period` 仅支持 `10` 或 `60` 秒（单节点近似计数，需与上方边缘 WAF 配合保护 Worker 10 万次/天免费配额）。
4. **关于 Workers 免费版 10 万次/天配额与图片代理**
   - 即使命中 Worker 内部的 Cache API，**每次进入 Worker 的请求仍计入 10 万次/天配额**（免费版超额会停服，无天价账单风险）。
   - 因此面向公网共享默认双关图片代理（`ENABLE_LAIN_PROXY = "false"` 且 `REWRITE_BGM_IMAGE_URLS = "false"`）：API 返回原样透传官方 JSON（保留 `lain.bgm.tv`），既防止共享 Key 被刷穿 `/bgm/lain/*` 配额，也避免手机副屏浏览器因 `Sec-Fetch-Dest: image` 触发 `403` 裂图；自建私有实例如需开启图片反代，可将 `ENABLE_LAIN_PROXY` 设为 `"true"` 后重新部署。**注意：若在共享 Key 场景下开启 `ENABLE_LAIN_PROXY = "true"`，由于 `/bgm/lain/*` 不经过 `UPSTREAM_RATE_LIMITER`，务必同时启用上方的 Cloudflare 边缘 WAF Rate Limiting 规则以防刷爆配额与图片上游。**
   - 若你希望网关统一将 Bangumi JSON 响应里的 `lain.bgm.tv` 头像/封面/BBCode `[img]` 改写为网关地址，可在 `wrangler.toml` 将 `REWRITE_BGM_IMAGE_URLS` 改为 `"true"`（内部采用 ≤ 2 MiB 线性单遍扫描器，超限自动无改写透传，避免突破 Free-Tier 10 ms CPU 上限）。
5. **预留第二层防刷扩展位**
   [src/security.ts](./src/security.ts) 中的 `authenticateRequest` 已预留 `CustomTokenVerifier` 钩子，后续如遇大规模脚本盗刷，可直接接入 Turnstile 一次性设备激活签发的短期 HMAC/JWT Token，无需改动路由与上游处理器。
