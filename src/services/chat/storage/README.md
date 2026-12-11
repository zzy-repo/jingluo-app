# 会话存储（storage）—— 三后端共用的落盘口径

本目录是**会话仓储的数据契约层**：`SessionRepository` 端口的类型定义、能力声明，以及三个后端
（内存 fake / IndexedDB / SQLite）必须一致遵守的**序列化口径**。

- 端口与类型：`sessionRepository.ts` / `capabilities.ts` / `index.ts`
- 落盘口径的唯一实现：`integrity.ts`（零依赖，三方都 `import` 它，不许各写一份）
- 合同行为（33 条）：`tests/helpers/repository-contract.mjs`
- 三方逐字段等价（零豁免）：`tests/unit/contract-c10-tri-storage-parity.test.mjs`

## 数据归属

| 面 | 唯一真相 | 谁写 |
| --- | --- | --- |
| 会话详情 | IDB `sessions` store / SQLite `sessions.payload`（JSON 文本） | `chat/db.ts`、`infrastructure/storage/sqlite/repository.ts` |
| 会话摘要 | IDB `sessionSummaries` store / SQLite `sessions` 具名列（`title` / `created_at` / `updated_at` / `pinned_at`） | 同上 |
| 附件原件 | IDB `files` store（按附件 id 一份）/ SQLite `file_objects`（BLOB，按引用计数清理） | 同上；`message_attachments` 记录引用关系 |

## 三条统一口径（W10-06 收口 W9-06 登记的 D1–D3）

历史状态：三个后端这三件事各自处理不同，同一份数据存进去读回来的**键形状**不一样。
差异被 `contract-c10` 如实登记过一段时间，但「如实登记差异」不等于「三方等价」；
W10-06 起三件事各只有一个答案，且**实现只有 `integrity.ts` 一处**。

### D1 显式 `undefined` 不落盘

`{ a: 1, b: undefined }` 存进去，读回来是 `{ a: 1 }` —— 三方一致，**不**补成 `null`（补 null 是造假数据）。

- 实现：`withoutUndefined()`（深剥值为 `undefined` 的对象键；`null` / `false` / `0` / `''` 一律保留）。
- 落点：`chat/db.ts` 的 `saveSession` / `commitStaging`、`sqlite/repository.ts` 的 `jsonText`、fake 的写入路径。
- 为什么是「不落盘」而不是「三方都保留」：SQLite 的 `payload` 是 JSON 文本，保留 `undefined` 键需要额外的
  哨兵编码（会把 payload 变成非标准 JSON，跨版本读不回来）；而 `undefined` 本身没有语义。

### D2 可选字段「缺键即未置顶」（`SessionSummary.pinnedAt`）

摘要里的 `pinnedAt` **只写数字**：`null` 与 `undefined` 都不出这个键。缺键 = 未置顶。

- 为什么不是「三方都写 `null`」：列表 UI 用 `'pinnedAt' in summary` / `session.pinnedAt !== undefined`
  判定置顶，留一个 `pinnedAt: null` 会被读成「置顶于 null」——未置顶的会话被画上置顶图标，
  排序按 `(pinnedAt ?? 0)` 把它挪到最上面。所以 `null` 在这个字段上不是「真实取值」，是历史形状。
- 落点：`toSessionSummary()`（`services/contracts/chat.ts`，IDB 与界面状态的唯一投影点）、
  fake 的 `summaryOf`、SQLite 的 `pinned_at IS NULL → 不出键`。
- **不对称是刻意的**：会话**详情**仍原样保留显式 `pinnedAt: null`（详情的第一要求是 payload 保真往返）；
  摘要是投影，投影按「缺键即未置顶」说话。

### D3 时间戳必须是非负整数毫秒

`createdAt` / `updatedAt` / `messages[].createdAt` / `pinnedAt` 非整数（`1_700_000_000_123.5`）、
负数、`NaN`、缺键 → 三方都抛 `StorageIntegrityError`（失败关闭，不静默截断）。

- 为什么：SQLite 的具名列是 INTEGER，截断会让「`payload` 里的 123.5」与「列里的 123」当场漂移；
  Fake / IDB 不做列投影，但**合法性与读回值必须一样**，否则问题只会在迁移到 SQLite 时爆出来。
- 实现：`requireIntegerTimestamp()` / `assertSessionTimestamps()`（`integrity.ts`），
  落点是三方各自的写入入口（`saveSession`、`pinSession`、staging 提交）。

## 还没统一的（别以为这里写着「三方一致」就什么都一致）

- 消息字段的**形状**校验（`role` / `content` / `status` / `blocks` / `files` 的结构）目前只在 SQLite 侧做；
  Fake / IDB 仍会更早接受畸形消息。属于「失败面统一」的下一批，不在 W10-06 范围。
- 摘要的**顺序**口径是**能力声明**差异，不是缺陷：IDB / SQLite 声明 `summaryOrder: 'id-asc'`，
  内存 fake 声明 `'unspecified'`（Map 插入序）。调用方自行排序。
- SQLite 侧独有的 `drafts` / `settings` / `migration_journal` 三个持久化面，Fake / IDB 没有对应接口
  （`contract-c10` 里有机械化缺口登记）。

## 测试映射

| 口径 | 用例 |
| --- | --- |
| 三方逐字段等价（详情 / 摘要 / 原件） | `tests/unit/contract-c10-tri-storage-parity.test.mjs` 的 `C10-PARITY-1` |
| D1 显式 undefined、D2 摘要 pinnedAt | 同文件 `C10-PARITY-5`（零豁免直比 + 反向对照） |
| D3 非整数时间戳三方失败关闭 | 同文件 `C10-PARITY-4` |
| 三方共用的落盘口径实现本身 | 同文件 `NEG-TRIPLE-NORMALIZER` |
| 33 条合同行为（单后端） | `tests/unit/w8-11-sqlite-repository-contract.test.mjs`、`tests/unit/p3a-*.test.mjs` |
