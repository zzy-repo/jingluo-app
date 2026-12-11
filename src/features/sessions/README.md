# F01 sessions（会话、分组、会话级分支）

对应 03 §2.1 的 `packages/features/sessions` 与 05 §4 的 F01。本仓库当前**不拆 npm 包**，
先用「目录 + 公开 index.ts」形成逻辑模块；等真正需要独立版本时整体平移。

## owner

W8-06（本工作包）。契约变更（端口增删、失败码增删）必须同时改 `03-architecture` / `05-feature-contracts`
的对照表，并在本文件更新「公开 API」一节。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 签名要点 | 说明 |
|---|---|---|
| `listSessions` | `(ports) => Result<SessionSummary[]>` | 只读摘要；顺序与 `store.ts:169` 同口径 |
| `openSession` | `(ports, id) => Result<Session>` | 不存在 / 记录损坏都返回 `session-not-found` |
| `renameSession` | `(ports, id, rawTitle) => Result<{id,title}>` | 标题 trim 后为空即拒绝 |
| `deleteSession` | `(ports{store,memory?}, id) => Result<{id, memory}>` | 先 open → **再清该会话记忆** → 再删会话（W13-05） |
| `forkSession` | `(ports{store,clock,ids,attachments?}, {sessionId, atMessageId?}) => Result<ForkSessionOutcome>` | 会话级分支：复制**可见路径**为新会话（W13-05 #831） |
| `groupSessions` | `(summaries, {clock,translate}) => SessionGroup[]` | 复用 `pureSessions.groupSessionsPure` |

### 会话级分支（W13-05 / 上游 #831）

两种「分支」不要混：

| | 消息级分支 | 会话级分支（本模块） |
|---|---|---|
| 表达 | 同会话内 `parentId` / `selectedChildId`（`BranchSwitcher`） | **新建一条 Session**：新 id、自己的标题/消息列表/删除生命周期 |
| 共享 | 同一条会话、同一批存储行 | 只有 `branchOf = {sessionId, messageId}` 记「从哪条会话的哪条消息处来」 |
| 禁止 | — | 复制不是移动：源会话一个字节都不动 |

| 纯函数 | 说明 |
|---|---|
| `branchPointOf(session, atMessageId?)` | 给出 `kept`（带入 N 条）/ `dropped`（分叉点之后不带入 M 条）。完整分支 `dropped` 恒 0；空会话 `kept=0`；锚点不在可见路径 → `found:false` |
| `planBranchSession(session, atMessageId, ids, now)` | 规划新会话：消息 id 全部重生成、末条清空 `selectedChildId`、附件按**引用**共享、返回 `messageIdMap` |
| `unavailableAttachmentIds(messages, hasLocalOriginal)` | 原件不在本机的附件 id（界面降级「附件不可用」）；判定函数抛错也**不抛** |
| `planSessionBackground(settings, hasAsset)` | 每会话背景优先级：会话级 > 全局 > 默认；缺原件降级到下一档，一档都不可用 → `assetId: null` |

失败码新增：`session-memory-clear-failed`（记忆清不掉 → 会话不删）、`session-delete-partial`（记忆已清、会话未删，明确部分失败）。


所有失败都是 `{ ok: false, error: { code, message, sessionId? } }`，没有 `undefined` 与空对象。

## 数据归属

- 拥有：会话元数据（id / title / createdAt / updatedAt / messages / rootMessageId / pinnedAt）。
- 不拥有：消息树的变换规则（F02 messages）、附件原件（F08）、进行中的请求（F03 chat）、
  界面文案与排序展示（presentation）。

## 依赖白名单

允许（全部为纯切片，无 DOM / idb / capacitor）：

- `src/services/contracts/chat.ts`（`Session` / `SessionSummary` / `toSessionSummary`）
- `src/services/chat/pureMessages.ts`（`getVisibleMessages`：fork 取可见路径）
- `src/services/chat/pureSessions.ts`（`groupSessionsPure`：分桶规则）
- `src/services/chat/storage/sessionRepository.ts`（**仅 type**：编译期断言端口与现有仓储兼容）

禁止：`src/services/chat/db.ts`、`src/services/chat/store.ts`、`idb`、`@capacitor/*`、`src/app/**`、
`src/components/**`、其他 feature 的深层路径（要跨模块只走对方 `index.ts`）。

## 错误与失败关闭

- 存储抛错 → `session-store-failed`，**不降级成空列表**；
- 会话不存在 → `session-not-found`，**不返回空对象**；
- 标题为空 → `session-title-empty`；
- fork 锚点不在可见路径上 → `fork-point-not-found`。
- 删会话时记忆清理失败 → `session-memory-clear-failed`，**会话不删**（否则会出现「会话没了、记忆还在、再也清不掉」）。
- 记忆清完但会话删除失败 → `session-delete-partial`（消息里带已清理条数），绝不返回 ok。

## 测试映射

`tests/unit/w8-06-feat-creation.test.mjs`（含负向对照：不存在会话的 `open`、伪造的 `{}` 记录、
空标题 rename、重复 delete）。

`tests/unit/w13-05-session-branch.test.mjs`（W13-05）：分叉点 kept/dropped（0 条 / 全量 / 中间 /
锚点不可见）、planBranchSession 只带可见路径与消息 id 重生成、改父标题 / 删父消息 / 继续聊父
都不影响子会话（双向）、附件按引用共享（同一 id + 同一数组引用）、`unavailableAttachmentIds`
命中且不抛、`forkSession` 只读源会话、背景三级回落与缺原件降级。
