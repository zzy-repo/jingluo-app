# 测试网关逐接口迁移记录

关联 [#324](https://github.com/felix4396/jingluo/issues/324)。公网推理基址为 `http://103.236.96.124:18801/v1`。旧网关为 `config/endpoints.json` 的 `consume.baseUrl`。旧请求的路径和鉴权契约见 [Sub2API 客户端契约](./sub2api-client-contract.md)。完整网关公网和通过 SSH 隧道访问的管理页面是两个入口。

## 隔离的 Expo Web 配置

在隔离的浏览器配置中使用 `http://127.0.0.1:<专用端口>`，从仓库根目录执行下方命令。启动前把专用 OpenAI Mock Key 注入 Metro 进程的 `JINGLUO_TEST_GATEWAY_OPENAI_KEY`。该变量只由 Metro 配置读取，不能放入 `EXPO_PUBLIC_*`、日志或仓库。避免用个人聊天作为输入，公网测试网关当前走 HTTP。

```bash
EXPO_PUBLIC_JINGLUO_TEST_GATEWAY=1 pnpm --dir apps/mobile exec expo start --web --localhost --port 8097
```

开发 Web 的聊天发送守卫和模型装配使用本节的测试配置。Metro 只代理本机的所选协议 POST，要求测试配置标记，将浏览器请求头替换为专用测试鉴权，并把响应流传回浏览器。缺 Key、非回环、非测试标记及未放行网关路径明确返回 503。普通启动不启用测试配置。Android 未迁移，正式构建未打包。

| `EXPO_PUBLIC_JINGLUO_TEST_GATEWAY_PROTOCOL` | 模型 | 自定义环境变量 |
| --- | --- | --- |
| 留空（Responses） | `mock-openai` | `JINGLUO_TEST_GATEWAY_OPENAI_KEY` |
| `openai-chat` | `mock-openai` | `JINGLUO_TEST_GATEWAY_OPENAI_KEY` |
| `claude` | `mock-claude` | `JINGLUO_TEST_GATEWAY_CLAUDE_KEY` |
| `deepseek` | `mock-deepseek` | `JINGLUO_TEST_GATEWAY_DEEPSEEK_KEY` |

## 2026-12-07 验收结果

- 实际 Expo Web 聊天入口通过。390px 发送 `Hi`，显示 `Mock response: deterministic synthetic output; no model inference.`；360px 点击「重新生成」后截图。使用真实测试网关 Mock，无浏览器路由模拟。[390px](../output/playwright/issue-324-responses-390.png) · [360px](../output/playwright/issue-324-responses-360.png)
- 本地同源 `POST /v1/responses` 用测试标记和已配置的专用 Key 返回 200。账户路由、错误标记、缺 Key 三种情形实测返回 503。移动类型检查及 Responses 路由、重试相关 8 项定向测试通过。
- 公网无凭据 `GET /api/v1/settings/public` 返回 502。`GET /api/v1/auth/me`、`/api/v1/user/profile`、`/api/v1/user/aff`、`/api/v1/keys`、`/api/v1/usage`、`/api/v1/usage/stats`、`/api/v1/redeem/history` 均返回 401，尚无鉴权后 DTO 证据。`GET /v1/usage` 返回 404。`GET /v1/models` 返回 200，兼容列表结构只含 `vllm-sr/auto`，未返回上述 Mock 模型。
- 尚未验收 Android、账户／支付业务、真实长回复的分段间隔。测试网关未修改。

## 账户隧道切片

设置 `JINGLUO_TEST_GATEWAY_ACCOUNT_TUNNEL=1` 后，测试 Metro 另外放行 `POST /api/v1/auth/login` 及下列已验证的只读 API，目标固定 `http://127.0.0.1:18080`，应使用当前设备上的 SSH 隧道连接 Sub2API。使用独立浏览器配置、专用端口和测试账号。账户 JWT 仅发向隧道，公网推理协议仍仅收到专用 Mock Key。关闭该变量后账户路径返回 503。

- 内部 `POST /api/v1/auth/login` HTTP 200，`data` 包含 `access_token`、`refresh_token`、`expires_in`、`token_type` 和 `user`。
- 内部 `GET /api/v1/settings/public`、`/api/v1/auth/me`、`/api/v1/user/profile`、`/api/v1/user/aff`、`/api/v1/keys`、`/api/v1/usage`、`/api/v1/usage/stats`、`/api/v1/redeem/history` 均 HTTP 200。资料含 `balance`/`frozen_balance`，Key 列表和用量列表有分页字段，统计有 `total_*`，兑换历史返回空数组。
- 390px Web 从「账户与消费」进入真实登录表单，`/api/v1/auth/login` 和随后 `/api/v1/user/aff` 均为 200，并进入账号资料页。360px 钱包显示测试余额，`/api/v1/user/profile` 为 200；点击「历史消费」观察 `/api/v1/usage` 为 200。独立支付的只读 `/api/v1/payment/orders/my` 经隧道亦为 200，未发起交易。隧道内只读 `/api/v1/payment/plans` 与 `/api/v1/announcements` 为 200，`GET /api/v1/pay-link` 为 503，`GET /api/v1/feedback` 为 404，账户 JWT 访问 `/v1/models` 为 401。公告当前入口仍使用分发站的静态文件，写接口及公开 HTTPS 账户入口仍待确认。公网 Android 账户链路仍未接入。[资料](../output/playwright/issue-324-profile-390.png) · [钱包](../output/playwright/issue-324-wallet-360.png) · [历史消费](../output/playwright/issue-324-usage-360.png)

公网账户切换需要提供可验证证书的 HTTPS 基址。针对同一 IP，`:18801` TLS 握手失败，默认 `:443` 连接失败。公网 HTTP 上曾观察到公开配置 502、账户路径 401。未向公网 HTTP 发送账号密码或账户令牌。

## 推理与模型

| 用途和旧位置 | 新路径与鉴权 | 当前迁移或阻塞 |
| --- | --- | --- |
| 默认聊天、重试、编辑及续写，`productionAssembly.ts` 的 Responses 装配 | `POST /v1/responses`，`mock-openai` 对应 Bearer Key | 已接开发 Web。旧账户会话和托管 Key 不参与测试推理。独立续接验收见下节；继续生成、附件和工具仍待验。 |
| OpenAI Chat Completions，旧 `openaiAdapter.ts` | `POST /v1/chat/completions`，`mock-openai` 对应 Bearer Key | 已通过隔离 Expo Web 390/360 实际发送，HTTP 200 SSE，正文可见。文本会话映射沿用现有 OpenAI 事件翻译器。 [390px](../output/playwright/issue-324-openai-chat-390.png) · [360px](../output/playwright/issue-324-openai-chat-360.png) |
| Claude Messages，旧 Anthropic adapter | `POST /v1/messages`，`mock-claude` 对应 `x-api-key` 和 `anthropic-version: 2023-06-01` | 已通过隔离 Expo Web 390/360 实际发送，HTTP 200 SSE，正文可见。文本会话复用 `readMessageEvent`。 [390px](../output/playwright/issue-324-claude-390.png) · [360px](../output/playwright/issue-324-claude-360.png) |
| DeepSeek 及推理正文，旧 `openaiAdapter.ts` | `POST /v1/chat/completions`，`mock-deepseek` 对应 Bearer Key | 已通过隔离 Expo Web 390/360 实际发送，HTTP 200 SSE，正文及思考入口可见，复用原 `reasoning_content` 解析。 [390px](../output/playwright/issue-324-deepseek-390.png) · [360px](../output/playwright/issue-324-deepseek-360.png) |
| 标题生成，`autoTitleDeps.ts` | 依当前标题适配器请求形状另验 | 测试配置使用固定模型端点，只有 Responses 被白名单放行，标题能力没有单独验收。 |
| 模型来源配置和远端模型列表，`modelsRuntime.ts` | `GET /v1/models`，需确认模型发现鉴权及分组返回结构 | 测试配置直接固定一个模型，不回退旧网关的同源模型列表。 |

### Responses 续接验收

`EXPO_PUBLIC_JINGLUO_TEST_GATEWAY_CONTINUATION=1` 可为回环 Web 的 Responses 测试档启用续接，默认关闭。390px 真实网关两轮均返回 200，第二轮携带首轮的 `previous_response_id`，两轮各提交一个输入项。360px 夹具验证显式 404 后补发一次三项全量历史，普通 400 不重发。真实网关对未知 ID 返回 404；Mock 的固定文本无法验证语义上是否恢复了上一轮上下文。[Web 请求证据](../output/issue-324-continuation-browser.log) · [网关探测](../output/issue-324-responses-semantics.log)

## 账户、消费与应用服务

同源请求按上方的测试协议和账户隧道白名单分流。白名单外的 `/api/v1` 和 `/v1` 请求返回 503。下表记录 App 现有调用及仍需确认的公开部署和业务契约。

| 旧调用 | 鉴权 | 还需确认 |
| --- | --- | --- |
| `GET /api/v1/settings/public` | 无 | 开关字段、API 基址和注册能力 |
| `POST /api/v1/auth/login`、`/login/2fa`、`/refresh`；`GET /api/v1/auth/me`；`POST /api/v1/auth/revoke-all-sessions` | 登录/2FA/刷新有独立请求体，当前用户及注销用 JWT | 公网路由、JWT 生命周期与 DTO |
| `POST /api/v1/auth/register`、`/send-verify-code`、`/forgot-password`、`/reset-password`、`/validate-invitation-code` | 无，依请求体 | 注册、验证、密码恢复、邀请码功能开关和响应 |
| `GET /api/v1/user/profile`；`POST /api/v1/user/account-bindings/email/send-code`、`/account-bindings/email`；`DELETE /api/v1/user/account-bindings/:provider` | JWT | 资料和余额 DTO、邮箱绑定及解绑 |
| `GET /api/v1/user/aff`、`POST /api/v1/user/aff/bind`、`POST /api/v1/user/aff/transfer` | JWT | 读端和返利字段已验；绑定和划转待验证写契约 |
| `GET /api/v1/payment/plans`、`GET /api/v1/payment/orders/my`、`GET /api/v1/payment/orders/:id`、`GET /api/v1/pay-link` | JWT | 套餐、订单列表已由隧道读通；订单详情需已有订单样本；支付入口返回 503 |
| 分发站 `GET /announcements.json`、测试网关 `GET /api/v1/announcements` | 静态分发无、内网已验证 JWT 请求 | 内网空列表为 200；需有效公告样本确认字段及发布范围后再切换 App 数据源 |
| `GET`／`POST /api/v1/keys`、`GET`／`PUT`／`DELETE /api/v1/keys/:id`；托管 Key 领取 | JWT | 列表、分组、领取能力及错误语义，测试配置不领取托管 Key |
| `GET /v1/usage` | 测试分组 API Key | 网关是否路由、扁平用量格式、返回数值单位 |
| `GET /api/v1/usage`、`/stats`、`/dashboard/*`，`GET /api/v1/user/api-keys/:id/usage/daily` | JWT | 分页、聚合和日统计字段 |
| `POST /api/v1/redeem`、`GET /api/v1/redeem/history` | JWT | 兑换与历史，以及超时后识别到账的流程 |
| 反馈与邀请相关旧自定义入口 | 以各自的配置/适配器为准 | 未提供新测试契约，不能按推理路径推导 |

支付 API、第三方收款页、下载更新与公告是独立服务，分发端点不随推理网关迁移。该配置专用于本地推理联调，付款不在验收范围。
