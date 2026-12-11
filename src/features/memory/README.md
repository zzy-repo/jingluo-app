# F11 memory（会话记忆 / 派生存取 / 清理）

逻辑模块：目录 + 公开 `index.ts`。不含 UI，不读时钟/随机（时间与 id 经端口注入）。

## owner（负责人）

W8-07。端口或派生存储键名（`jl:memory:derived:v1:<sessionId>`）改动必须同步
`tests/unit/w8-07-feat-models-settings-memory.test.mjs` 的 A24 断言。

## 公开 API

| 用例 | 入口 | 说明 |
| --- | --- | --- |
| 回召 | `recall(deps, {sessionId, query, limit?})` | 只读该会话的派生记录；读到别人的记录 → 抛 `cross-session-entry` |
| 更新 | `update(deps, {sessionId, budgetChars})` | 读原文 → 派生 → **只写派生存储** |
| 重建 | `rebuild`（= `update` 的别名） | 派生记忆允许整份重算，实现与 update 同一条路径 |
| 清理 | `clearSession(deps, sessionId)` | 只删派生，返回「删了几条 / 原文还剩几条」 |
| 存储实现 | `createDerivedMemoryStore(storage)` | 注入 `StorageLike` 的键值存储；键 = `jl:memory:derived:v1:<sessionId>` |

### 会话记忆（按会话隔离，W13-05 / 上游 #399 #701）

| 用例 / 端口 | 入口 | 说明 |
| --- | --- | --- |
| 写入 | `remember({store, clock}, {sessionId, key, content, capacity, maxEntryChars})` | 单条上限校验 → 覆盖同 key → 容量淘汰 → 一次 `writeAll` 落盘 |
| 读该会话全部 | `readSession({store, clock}, sessionId)` | 只返回该会话的记忆（最早写入在前）；混进别人的记录 → 抛 `cross-session-entry` |
| 读单条 | `readKey({store, clock}, {sessionId, key})` | 只在**同一个会话**里找；没有就是 `undefined` |
| 清该会话 | `forgetSession({store}, sessionId)` | 返回删掉的条数；`sessionMemoryDropper(store)` 适配成 sessions 的 `SessionMemoryPort` |
| 容量规则 | `planEviction(entries, capacity)` | 纯函数：返回 `kept` / `evicted` / `evictedCount` / `evictedKeys`（最早写入在前） |
| 单条上限 | `assertContentWithinLimit(content, maxEntryChars)` | 超限抛 `entry-too-large`（**不截断、不静默丢**） |
| 存储端口 | `ScopedMemoryStorePort` | `readAll` / `read` / `writeAll` / `dropSession`，**每个方法都必须指名一个会话** |
| 端实现 | `createScopedMemoryStore({kind:'sqlite', executor} \| {kind:'idb', store})` | SQLite `session_memory` 表与旧 IDB `sessionMemory` store 统一成同一个端口（同一套行编解码与作用域断言） |

作用域是**安全边界**而不是约定：

1. 端口里没有 `readAll()`（不带会话的「读全部」）、没有 `listAll` / `countAll` / `clearAll` ——
   「把 A 会话的记忆读进 B 会话」在类型层面写不出来；`sessionId` 为空串/全空白直接 `session-id-required`。
2. 复合主键 `sessionId:key`（`scopedKey` / `parseScopedKey`）；两侧含分隔符 → `composite-key-invalid`（拆不开就别假装能拆）。
3. 运行时兜底：读到不属于该会话的行 → `cross-session-entry`（**不过滤**，过滤会把串号 bug 藏起来）。

容量与上限的两条产品承诺：超出容量要如实回报「已清理最早写入的 N 条（只影响当前会话）」
（`RememberResult.notice.scope === 'current-session-only'`），单条太大要显式拒绝。**都不静默丢。**


错误码：`session-id-required` / `cross-session-entry` / `transcript-cross-session` / `derived-store-corrupt` / `budget-invalid`（`MemoryError.code`）。

## 数据归属（谁拥有哪个事实）

| 事实 | 归属 | 本模块的角色 |
| --- | --- | --- |
| 会话原文（消息正文） | 会话存储（F01/F02） | **只读**，经 `TranscriptPort`（该端口没有任何写方法） |
| 派生记忆（摘要 / 向量索引） | **本模块**（`DerivedMemoryStorePort`） | 唯一所有者；可整份重建 |
| 记忆开关 / 检索范围等配置 | F10 settings（`settings` 拥有） | 不存；由调用方作为参数传进来 |
| 时间 / id | 宿主（`ClockPort` / `IdPort`） | 只注入，不自己生成 |
| 旧的窗口记忆原型 | `src/services/memory/`（vendored，AGPL-3.0，未接运行时） | **不修改**，只在本模块重新实现自研版本 |

三条不变量：

1. **按会话隔离**：`DerivedEntry.sessionId` 是记录的一部分；跨会话读到别人的记录是错误（不是过滤）。
2. **派生可重建**：删掉派生后重算，`text` / `sourceTurnIds` 必须完全一致（`entryId` / `revision` 是重建痕迹，
   所以重建后**内容等价**是判定口径）。
3. **绝不覆盖原文**：`TranscriptPort` 只读；清理只调 `DerivedMemoryStorePort.drop`，
   并且清完再数一遍原文作为证据。

## 依赖白名单

- **零**外部 import：本目录只用自身文件（`domain/*` / `ports/*` / `infrastructure/*` 由 `index.ts` 内部引用）。
  原文、时间、id、键值存储**全部经端口注入**。

禁止：import `services/chat/db.ts`、`store.ts`、`services/memory/**`（vendored AGPL 原型，见文末）、
其他 feature 的深层路径、`idb`、`@capacitor/*`、`src/app/**`、`src/components/**`、
任何 `Date.now` / `Math.random` / `setTimeout`（纯层 D02 硬约束）。

## 端口

- `TranscriptPort.listTurns(sessionId)` —— 只读原文（结构上做不到写）
- `DerivedMemoryStorePort.read/replace/drop` —— 派生存储，**没有「清空全部会话」**
- `ClockPort.nowMs()` / `IdPort.next(prefix)` —— 时间与 id 注入（纯层不读真实时钟，D02）

`ports/fake.ts` 暴露 `transcripts` / `derived` 两张表，用来构造串号现场；`infrastructure/derivedStore.ts`
是注入键值存储的真实现（失败关闭：解析失败抛 `derived-store-corrupt`，不返回空数组假装没记忆）。

## 为什么实现不落在 `src/services/memory/`

那个目录是 **vendored 第三方原型**（SillyTavern 扩展 Summaryception，AGPL-3.0），被
`.oxlintrc.json` 的 `ignorePatterns` 整体排除，README 明确写着「别当自研代码改，改动请同步上游」。
在里面对着写自研 TS 会有两个后果：AGPL 许可传染（一旦接进运行时对外分发），以及新代码拿不到
lint / 格式化保护。因此 TS 端口 + 实现放在本模块，旧目录原状保留。这一条写进了交付报告。

## 测试映射

`tests/unit/w8-07-feat-models-settings-memory.test.mjs`：

- A24：会话 A 写入派生记忆后，读会话 B **必须为空**（负向对照）；两会话同一套键名互不影响。
- 清理不删原文：`clearSession` 后原文条数不变，派生为 0；再 `rebuild` 得到的 `text` / `sourceTurnIds`
  与清理前一致。
- 串号必须抛错：往会话 B 的派生存储里塞一条 A 的记录，`recall(B)` 抛 `cross-session-entry`。
- 存储实现：损坏 JSON 抛 `derived-store-corrupt`（不静默当空）；`drop(B)` 不影响 A 的键。

`tests/unit/w13-05-memory-scope.test.mjs`（W13-05）：

- 隔离：A 写、B 读为空（读全部与读单条）；往 B 的槽写 A 的记录抛 `cross-session-entry`；
  存储里混进别人的行时读取抛错；端口没有不带会话的方法，空 sessionId 直接拒绝。
- 容量：容量 3 写 5 条 → 累计清掉 2 条且每次上报具体 key（`notice.scope = current-session-only`）；
  只影响当前会话；无淘汰时 `notice` 为 `null`。
- 单条上限：超限抛 `entry-too-large` 且一个字都不落盘；恰好等于上限可写入。
- 删会话联动：删除成功 → 该会话记忆清空、B 不受影响；记忆清理失败 → 会话不删且 `deleteSession` 不被调用；
  记忆已清但会话删除失败 → `session-delete-partial` 且消息里带已清理条数。
- 存储适配：SQLite 侧按 `session_id` 参数绑定、`writeAll` 在事务里删+写、`dropSession` 返回条数；
  同一批写入经两种形态读出完全相同的条目；旧 IDB 驼峰行也能解析；坏行抛 `derived-store-corrupt`。

## 已知边界

- 真正的「摘要文本」需要模型链路（F03/F08），本模块只保证**写入口径**：按会话、指明来源 turn、
  只写派生。摘要质量不在本包范围。
- 把本模块接到现有会话存储（`services/chat/db.ts`）需要基础设施层接线，不在本包 write scope 内。
