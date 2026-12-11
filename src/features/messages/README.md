# F02 messages（消息树、版本、回复状态）

对应 03 §2.1 的 `packages/features/messages` 与 05 §4 的 F02。逻辑模块（目录 + 公开 `index.ts`），
不拆 npm 包。

## owner

W8-06。端口 / 失败码的增删必须同步改 05 §4 的 F02 行与本文件。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 签名要点 | 复用来源 |
|---|---|---|
| `appendMessage` | `(ports{sessions,clock}, {session,parentId,messages}) => Promise<Result<Session>>` | `pureMessages.appendBranch` |
| `editMessage` | `(ports{clock,ids}, {session,messageId,content}) => Result<{session,message}>` | `pureMessages.appendBranch` + `getVisibleMessages` |
| `selectMessageVersion` | `(ports{clock}, {session,messageId}) => Result<Session>` | `pureMessages.selectVersion` |
| `applyEvent` | `(ports{clock}, {reply,event,blockIndexes}) => AssistantMessage` | `services/chat/reply.ts#applyEvent` |
| `settleReply` | `(ports{clock}, {reply,status,error?}) => {reply,status,hasText}` | `services/chat/reply.ts#settleReply` + `getReplyText` |
| `branchOf` | `(session, messageId) => Result<Message[]>` | `pureMessages.getVisibleMessages`（可见路径命中时） |
| `replaceMessage` | `(session, message) => Session` | 保留 parentId / selectedChildId 的「换内容不改位置」 |

## 数据归属

- 拥有：消息 id、父子链、`selectedChildId`、内容块（text / thinking / 工具块 / opaque）、
  回复状态（pending / streaming / done / stopped / error）、用量与结束原因。
- 不拥有：会话元数据与分组（F01）、网络与模型配置（F03 / F04）、当前设置与文案（F10 / presentation）。
  **不自行发网络**。

## 依赖白名单

- `src/services/contracts/chat.ts`、`src/services/contracts/api.ts`（仅 type）
- `src/services/chat/pureMessages.ts`（树变换）
- `src/services/chat/reply.ts`（`applyEvent` / `settleReply` / `getReplyText`；**已知遗留**：这一份还没下沉到
  `pure/`，因此本模块的 import 图会连带 `i18n` 值依赖，下沉后改指 `pure/` 即可，签名不变）

禁止：`db.ts`、`store.ts`、`idb`、`@capacitor/*`、`src/app/**`、`src/components/**`、其他 feature 的深层路径。

## 错误与失败关闭

- 会话已删除 → `session-gone`（**负向对照支点**：纯 `appendBranch` 对同一个已删除的会话仍会成功，
  拒绝只会来自存活校验）；
- 新消息 id 与已有 id 冲突 → `message-append-rejected`（重复 id 会让可见路径走错）；
- 编辑目标不是提问 / 内容为空且无附件 → `message-edit-rejected`；
- 版本切换目标不是兄弟版本 → `message-not-found`（纯函数原样返回时必须翻译成失败）。

## 测试映射

`tests/unit/w8-06-feat-creation.test.mjs`：主用例（append / edit / selectVersion / applyEvent / settle /
branchOf）+ 负向对照（已删除会话 append 被拒、空内容 edit 被拒、无效版本切换被拒）。
