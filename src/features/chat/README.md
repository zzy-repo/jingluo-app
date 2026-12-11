# F03 chat（发送 / 停止 / 重新生成 / 续写的编排）

对应 03 §2.1 的 `packages/features/chat` 与 05 §4 的 F03。逻辑模块（目录 + 公开 `index.ts`）。

## owner

W8-06。端口增删必须同步改 05 §4 的 F03 行与本文件。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 签名要点 | 说明 |
|---|---|---|
| `sendRound` | `(ports, {session\|null, text, files}) => Promise<Result<RoundOutcome>>` | 新建会话时 `plan.created` 由计划函数给出 |
| `regenerateRound` | `(ports, {sessionId, messageId?}) => Promise<Result<RoundOutcome>>` | 新增回答版本，不覆盖旧回答 |
| `continueRound` | `(ports, {sessionId, messageId}) => Promise<Result<RoundOutcome>>` | 前缀经 `context.prefix` 交给传输层 |
| `stopRound` | `({registry}, sessionId) => Result<{aborted}>` | `aborted:false` 表示当时没有在跑的一轮 |
| `runRound` | `(ports, plan)` | 三个发送类用例共用的编排（占用 → 落盘 → 流式 → 收尾 → 落盘） |

`RoundOutcome = { session, reply, status: 'done'|'stopped'|'error', hasText }`。

## 与「上下文装配」的边界

本模块**只接受** `ChatTransport` 端口与装配结果 `ChatContext`：

```ts
type ChatContext = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }
type ChatTransport = { stream(request: {context, switches}, cancel: Cancellation): AsyncIterable<ChatStreamEvent> }
```

请求体怎么拼（预算裁剪、提醒文案、附件 image/document 块、工具声明、协议翻译）不在这里：
那是 `contextBudget` / `requestBody` / `reply.ts` / `api/client.ts` 的既有职责。
`switches`（模型 / 思考 / 搜索）取自回复快照，**不再读设置** —— 避免「请求体」与「落盘快照」两个真源。

## 数据归属

- 拥有：一轮请求的生命周期（占用 / 取消 / 终态）、本轮请求的开关快照（写进回复）。
- 不拥有：消息树（F02，通过 `messages/index.ts` 的 `applyEvent` / `settleReply` / `replaceMessage`）、
  会话元数据（F01）、模型与凭证（F04）、余额（F06）。**不持有第二份消息或余额。**

## 依赖白名单

- `src/services/contracts/{chat,api}.ts`（类型 + `API_ERROR_KINDS`）
- `src/services/chat/pure/chatPlans.ts`：`planSend` / `planRegenerate` / `planContinue` + `PlanPorts`（复用，不重写）
- `src/features/messages/index.ts`（跨 feature 只许走公开入口，D01）

禁止：`db.ts`、`store.ts`、`api/client.ts`、`idb`、`@capacitor/*`、`src/app/**`、`src/components/**`、
其他 feature 的深层路径。

## 错误与失败关闭

- 会话不存在 → `chat-session-not-found`；存储读写失败 → `chat-store-failed`（中断，不继续流式）；
- 空正文且无附件 → `chat-empty-message`；
- 并发第二轮 → `chat-round-busy`（`registry.begin` 的同步返回值拦截，落盘前就拒，存储不被触碰）；
- 计划函数拒绝目标消息 → `chat-round-not-allowed`；
- 上游失败 / 用户停止**不是** Result 失败：落盘成回复终态（`error` / `stopped`）后仍返回 ok，
  调用方拿 `status` 与 `hasText` 决定提示与重试入口。

## 测试映射

`tests/unit/w8-06-feat-creation.test.mjs`：假 `ChatTransport`（脚本化事件 / 抛错 / 中途停止）、
假 registry、假仓储；主用例 send / regenerate / continue / stop，负向对照 = 并发第二轮被拒且存储未被触碰、
上游失败必须落成 `error`（不能伪成功）、`regenerate` 目标非法时拒绝。
