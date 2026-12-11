# F08 attachments（附件元数据 / 原件 / 引用计数 / 解析 / 上传）

逻辑模块：目录 + 公开 `index.ts`。**没有 UI、不碰 IndexedDB / WebCrypto / 网络实现** —— 元数据、原件、
解析进度、`serverId`、引用表全部走注入端口，因此同一套断言在 Node 与真机上都能跑。

三条不变量（改代码前先读，后面每个模块都依赖它）：

1. 附件 id 由**原件内容摘要**决定（`att:<sha256>`），同一份原件全库只有一份；
2. 引用单位是 `(sessionId, messageId)`，**不是分支路径** —— 一条消息可能同时属于多个分支，
   按分支路径计数会在切分支时把原件删掉；
3. 缺原件是合法状态但必须**可见**（`ResolvedAttachment.state === 'missing'` 分支上没有 `bytes` 字段）。

## owner（负责人）

W8-09。改动必须同步 `tests/unit/w8-09-feat-assets-history.test.mjs` 的附件段（A10/A11/E10/B21 与 parse/upload 用例）。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 收录 | `addAttachment(deps, {sessionId, messageId, name, mimeType, bytes})` | 摘要 → 元数据/原件 → 引用；同一份原件返回 `status: 'deduplicated'`（只补引用） |
| 解析 | `parseAttachment(deps, attachmentId, opts?)` | 按字节分批，`cursor` + `carryHex` 支持取消后**一致地**续跑；缺原件给 `missing-original` 而不产空文本 |
| 解析辅助 | `missingOriginalLabel` / `corruptOriginalLabel` / `completeUtf8Length` | 降级文案与「末尾是否有多字节残片」判定（纯函数） |
| 展示 | `resolveAttachment(deps, id)` / `displayTextOf(resolved)` | 返回 `present`（带字节）或 `missing`（带原因与标签） |
| 上传 | `uploadAttachment(deps, id, options)` / `isUploading(id)` | 同一份原件**单飞**；失败/取消不落 `serverId` |
| 释放 | `releaseAttachments(deps, input)` | 引用归零且无进行中的解析才删原件，返回删了什么 |
| 引用计数 | `fromRefs` / `toRefs` / `addRefs` / `removeRefs` / `removeMessageRefs` / `removeSessionRefs` / `countRefs` / `refsOf` / `attachmentIds` / `diffRefs` / `assertRefInvariants` / `EMPTY_REF_STATE` / `refKey` | 纯函数，计数状态由这里算，端口只负责持久化 |
| **上下文注入计划**（W13-04 A） | `buildContextPlan({attachments, budget})` / `renderContextText(plan)` / `estimateTokens` / `truncateToTokens` / `TRUNCATION_MARKER` | 纯函数：给定附件正文与 token 预算，产出「注入哪些 / 截到多少 / 谁没进去及原因」的确定性计划。超预算的取舍**可见**（`dropped[]` + `notices[]`），同内容按 `sha256`（退回 `attachmentId`）去重，解析中的进 `pending[]` |
| **渠道能力闸门**（W13-04 B） | `gateAttachmentSend({providerKind, drafts})` / `removeBlockedAttachments` / `channelKindOf` / `supportsDocumentAttachments` | #813/#978：官方渠道（`deepseek`）不支持文档附件 → `blocked` + `recovery: 'remove'` + `removableIds`（**必须给出移除出路**）；未知渠道失败关闭。读不出来的附件只进 `degraded`，永不拦截（#955） |
| **缺失附件降级**（W13-04 B） | `degradeUnavailable({attachments, availableIds, text})` | 渲染用视图：缺失项标「<文件名>（附件不可用）」，正文原样返回 —— 不得拖死整条消息（#955） |
| **解析器端口**（W13-04 C 的端口面） | `ParserPort` / `ParserInput` / `ParserOutput` / `ParsedDocument` / `ParserCachePort` / `parseCacheKey` / `selectParser` / `assertWithinParserLimits` / `AttachmentParseError` / `parserFail` / `isAttachmentParseError` / `DEFAULT_PARSER_LIMITS` | 缓存键恒为 `sha256 + parserVersion`；失败分类为 `encrypted` / `corrupt` / `unsupported` / `too-large` / `no-capability`（不折叠成「解析失败」）。实现位于 `src/infrastructure/attachments/parsers/**`（`txt` / `docx` 真实现，`pdf` 当前无能力 → 明确失败） |
| 错误 | `AttachmentError` / `attachmentFail(code, detail)` / `isAttachmentError` | 机器可读 `code`（超限、摘要不符、缺原件、解析未完成…） + `detail` |
| 类型 | `AttachmentMeta` / `AttachmentRef` / `ParseProgress` / `ResolvedAttachment` / `AttachmentLimits` / `DEFAULT_ATTACHMENT_LIMITS` / `AttachmentPorts` / `AttachmentRefPort` / `AttachmentDeps` | 端口与 DTO |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **附件元数据**（`id` / `name` / `mimeType` / `size` / `sha256`） | **本模块**（`AttachmentPorts.writeMeta` / `readMeta`） | 唯一所有者；写操作必须幂等（id 由摘要决定，重复写 = 覆盖同一份内容） |
| **原件字节** | **本模块**（`readOriginal` / `writeOriginal` / `deleteOriginal`） | 唯一所有者；`deleteOriginal` 只在引用归零且无进行中解析时调用 |
| **引用表**（`(attachmentId, sessionId, messageId)`） | **本模块**（`AttachmentRefPort.add/remove/readAll`） | 唯一所有者；计数由 `refCounts.ts` 纯函数算，不存第二份计数字段 |
| 解析进度（`cursor` / `carryHex` / `text` / `done`） | **本模块**（`readParseProgress` / `saveParseProgress`） | 派生且可重算，但必须持久化，否则「取消后恢复」是假的 |
| `serverId`（服务端 `file_id`） | **本模块**（`readServerId` / `saveServerId`） | 只由 `uploadAttachment` 成功路径写 |
| 上传上限 | `services/limits.ts` 的 `LIMITS.attachments` | 只读，`DEFAULT_ATTACHMENT_LIMITS` 引用它，不另立常量 |
| 摘要算法 | 调用方注入 `HashFn`（`services/chat/protection/types.ts`） | 只调用，不自己摸 WebCrypto / node:crypto |

生产端的端口实现（IndexedDB / SQLite / 文件）尚未接线（W8-09 报告「跨 WP 依赖」）。

## 依赖白名单

- `../../services/limits.ts`（`LIMITS`：原件大小 / 份数上限）
- `../../services/chat/protection/types.ts`（仅 `HashFn` 类型）
- 本目录内文件；`history` feature 反向依赖本模块的 `index.ts`（它读 `AttachmentMeta`），本模块**不**依赖 `history`

禁止：`services/chat/db.ts`、`store.ts`、`idb`、`@capacitor/*`、`src/app/**`、`src/components/**`、
任何 `../../*/internal/*` 深层路径、任何运行时直接调 `crypto.subtle` / `setTimeout`（`yieldTo` 与 `hash` 都注入）。

## 测试映射

W13-04 新增（`tests/unit/w13-04-*.test.mjs`）：

- `w13-04-parsers.test.mjs`：TXT（UTF-8 / BOM / CRLF / 空文件 / 超长 / 坏字节）、DOCX（现场 `fflate` 打最小 zip 抽正文 / 损坏 zip / 非 zip / 加密 CFB / 缺正文部件）、PDF（`no-capability` 而非空正文）、缓存键（同 sha256+版本命中、版本变化重算）；
- `w13-04-attachment-gate.test.mjs`：预算截断可见 / 去重 / 解析中标记 / 预算耗尽；官方渠道拦截 + `recovery=remove` + 移除后可重发；缺失附件降级（正文照常）；
- `w13-04-repository.test.mjs`：三表仓储往返（元数据 / 原件 / `serverId` / 解析进度 / 解析文本缓存，含「`writeMeta` 不得抹掉 `server_id`」）+ 外部导入端口 fake。

存量：

`tests/unit/w8-09-feat-assets-history.test.mjs`：

- A10：多分支 + 附件的归档往返（经 `history` 使用本模块的 id/摘要口径）；
- E10 缺原件：状态可见（`missing`），下载/上传侧显式失败，不产空文本；
- 原件哈希不符：`resolveAttachment` 降级为 `hash-mismatch`，导出与导入都拒绝（不写坏字节）；
- 引用计数跨分支安全：共享消息只算一份，删一个分支不会误删原件；
- add / release：去重、空原件与超限拒绝、解析未完成时保留原件；
- parse：分批 + 可取消 + 可恢复，多字节字符不在批次边界损坏（负向对照 = 不带 `carryHex` 必须出现 U+FFFD）；
- upload：同一份原件单飞、成功后不重传、失败/取消不留 `serverId`。
