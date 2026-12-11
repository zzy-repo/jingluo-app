# Web 端同源部署契约（消费网关 CORS）

> 结论一句话：**`api.nekoai.com.cn` 不发任何 CORS 头、且对 `OPTIONS` 一律回 403。所以浏览器里的
> RN Web 永远无法跨源调用它 —— 这既不是登录接口坏了，也不是账号问题。Web 版必须同源部署。**

本文记录这条缺陷的**归属判定**、**原始证据**，以及 Web 版必须满足的部署契约。
改 Web 端的网络/地址相关代码前先读本文。

## 1. 现象

RN Web 跑在 `http://127.0.0.1:8192`，登录时浏览器先发预检，直接被拒：

```
OPTIONS /api/v1/auth/login   Origin: http://127.0.0.1:8192
→ 403，响应里没有 Access-Control-Allow-Origin
```

预检不过 ⇒ `POST /api/v1/auth/login` **根本发不出去**。原生 App 走系统网络栈（CapacitorHttp /
RN fetch），没有同源策略，所以这个缺陷**只在 Web 暴露**，极易被误判成「登录坏了」或「账号有问题」。

## 2. 根因归属：后端 / 部署（不是前端）

2026-12-01 实测（curl 原始响应头，`api.nekoai.com.cn`）：

```
$ curl -s -i -X OPTIONS https://api.nekoai.com.cn/api/v1/auth/login \
    -H "Origin: http://127.0.0.1:8192" \
    -H "Access-Control-Request-Method: POST" \
    -H "Access-Control-Request-Headers: content-type"
HTTP/1.1 403 Forbidden
Server: nginx/1.24.0 (Ubuntu)
X-Request-Id: b9556cb4-fe72-46cc-a7c0-c4d34995b62a
Content-Length: 0
EO-LOG-UUID: 12509922163750931306
EO-Cache-Status: MISS
```

**没有一行 `Access-Control-*`。** 而且这不是「只在预检上缺头」——

```
$ curl -s -i -X POST https://api.nekoai.com.cn/api/v1/auth/login \
    -H "Origin: http://127.0.0.1:8192" -H "Content-Type: application/json" \
    -d '{"email":"x@x.com","password":"wrong"}'
HTTP/1.1 401 Authorization Required
Server: nginx/1.24.0 (Ubuntu)
Content-Type: application/json; charset=utf-8
...（同样没有任何 Access-Control-Allow-Origin）
{"code":401,"message":"invalid email or password","reason":"INVALID_CREDENTIALS"}
```

普通响应也不加 CORS 头。逐条端点探过（`/api/v1/auth/login`、`/api/v1/payment/orders/my`、
`/api/v1/pay-link`、根路径 `/`）：

| 请求 | 结果 |
|---|---|
| `OPTIONS /api/v1/auth/login` | 403，零 CORS 头 |
| `OPTIONS /api/v1/payment/orders/my` | 403，零 CORS 头 |
| `OPTIONS /api/v1/pay-link` | 403，零 CORS 头 |
| `GET /api/v1/pay-link`（带 Origin） | 200，**零 CORS 头** |
| `GET /api/v1/user/profile`（带 Origin） | 401，**零 CORS 头** |

**全站一律如此，与具体路由无关**（403 来自最前面的 nginx / 边缘节点，把 `OPTIONS` 方法直接挡掉）。
对照基准 `92b87a24`（Capacitor 打包的原生 App，**无 CORS 概念**）的既有注释，可以互相印证：

- `ours 服务 API 模块`：「`/api/v1/pay-link` 与旧 `/api/plans` 一样**不返回
  `Access-Control-Allow-Origin`**（实测响应头只有 Server / Date / Content-Type / Content-Length /
  Connection）……服务端不改（不加 CORS），所以『发请求』这件事只能留在原生侧。」
- `URL 导入模块`：导出包所在的桶同样「预检 OPTIONS 返回 403、响应无
  Access-Control-Allow-Origin」，所以只能在原生里下。

⇒ **「Web 端 CORS」是新引入的部署形态带来的问题，不是功能回归。** 基准里根本没有这段逻辑，
因为基准只有 Capacitor WebView 一种形态（它靠原生网络栈绕开了同源策略）。

## 3. 正确的解法：同源部署（不是前端绕）

浏览器里**同源请求不触发预检**，也完全不需要 `Access-Control-*`。所以只要页面那个 origin 自己
具备 `/api/v1/**` 与 `/v1/**`、再由反代转发给消费网关，CORS 就**不构成问题**——不是被绕过，是不存在。

**明确不允许的做法**（那是把问题藏起来，下一个接手的人会在生产上重新撞见它）：

- 关浏览器安全策略 / `--disable-web-security`；
- 用 Playwright `route` 之类的测试期转发当作产品方案；
- 开发服务器上通配转发一切（`/*` → 上游）：范围失控，且掩盖了「哪些路径属于网关」这个事实。

### 契约（Web 版必须满足）

1. 页面 origin 提供 **`/api/v1/**`**（消费网关面板通道，JWT）与 **`/v1/**`**（推理/网关通道，sk- Key）；
2. 二者转发到 `config/endpoints.json` 的 `consume.baseUrl`，**原样透传**方法 / 头 / 体 / 状态码 / 响应头；
3. **不补任何 `Access-Control-*` 头**：同源不需要；补了反而掩盖上游缺头的事实；
4. 除这两个前缀以外的路径不经过反代（`/_expo/**`、打包产物、HMR 一律直连）。

### 落地位置

- **本地开发**：`apps/mobile/metro.config.js` 第 ⑤ 段（`config.server.enhanceMiddleware`）。
  `@expo/cli` 的 `instantiateMetroAsync` 只在 `!isExporting` 分支读取这个钩子，所以它天然只在
  `expo start` 期间存在，`expo export` / 打包产物里没有这条链路。
- **客户端寻址**：`apps/mobile/app/_layout.tsx` 的 `resolveConsumeBaseUrl()` ——
  原生用配置里的绝对地址，**Web 用 `location.origin`**。同一个 baseUrl 还派生推理地址
  （`deriveInferenceBaseUrl` → `<base>/v1`），因此对话请求也走同一个同源反代。
- **生产 Web**：反向代理做同一件事（示例）：

```nginx
location /api/v1/ {
    proxy_pass https://api.nekoai.com.cn/api/v1/;
    proxy_set_header Host api.nekoai.com.cn;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;          # SSE 必须关缓冲
    proxy_read_timeout 600s;
}

location /v1/ {
    proxy_pass https://api.nekoai.com.cn/v1/;
    proxy_set_header Host api.nekoai.com.cn;
    proxy_buffering off;
    proxy_read_timeout 600s;
}
```

> 若哪天服务端**真的**加了 CORS（回显 Origin + 允许 `Authorization`），这套同源反代仍然是对的、
> 且更省一次预检；届时**不要**顺手删掉它，删之前先确认生产 Web 是跨源直连的。

## 4. 仍未覆盖的同类面（已知，未修）

下面这些在 Web 端同样是跨源绝对地址，本次**没有**纳入同源反代（不在本缺陷范围内）：

| 位置 | 地址 | Web 上的表现 |
|---|---|---|
| `endpointsConfig.download.primaryBase` / `fallbackBase` | `https://jingluo.nekoai.com.cn` 等 | `GET /releases.json` 跨源；实测**能拿到 200**（该站自己有 CORS），暂不阻塞 |
| `config/endpoints.json` 的 `inviteBaseUrl` / `feedbackUrl` | `http://140.210.13.146:6001x` | 若在 Web 上被调用会被同源策略拦；需要时按同一契约补前缀 |
| `ours 服务 API 模块` 的 `OURS_API_BASE` | `https://api.nekoai.com.cn` | 只被根 rspack Web 壳使用，与 `apps/mobile` 不是同一条链 |
