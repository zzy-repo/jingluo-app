# F13 announcements（公告列表 / 已读标记）

逻辑模块：目录 + 公开 `index.ts`。**没有 UI、不碰网络与存储实现**（公告源与已读状态都是注入端口）。

设计前提只有一条：公告是唯一「失败也不该影响主流程」的功能。聊天发不出去是事故，公告拉不到只是少看一条通知。
所以本层对外**永不抛错**，返回类型是强制分支联合，调用方拿不到假的「0 条未读」。

## owner（负责人）

W8-10。改动必须同步 `tests/unit/w8-10-feat-ops-protection.test.mjs` §1 的用例与「不 import 聊天链路」源码级断言。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 签名要点 | 说明 |
|---|---|---|
| `listAnnouncements` | `(deps: {port, store, signal?}) => Promise<AnnouncementListResult>` | 取列表 → 逐行校验 → 合并已读状态 → 新到旧排序；**任何异常都收成 `ok:false`** |
| `markAnnouncementRead` | `(id, {store, total}) => Promise<MarkReadResult>` | 只追加已读 id，写回后**重读**存储算 `unread`（不是「我以为写了多少」） |
| `announcementRowProblem` / `toAnnouncement` | `(row, index) => string \| null` | 单行形状校验，返回「第几行哪个字段」而不是布尔 |
| `startGate` / `tick` / `pauseGate` / `resumeGate` / `finish`（`readGate.ts`） | `(id, now, sessions?) => …` | **强制阅读门禁**：5 秒纯状态机，时钟一律由调用方注入（不读 `Date.now()`） |
| `isPermanentlyRead` / `needsGate` / `parseGateBook`（`readGate.ts`） | `(id, book) => boolean` / `(raw) => GateBook` | 门禁账 `{ [id]: finishedAt }` 的读取：已强制读过的 id **永不再强制**（与已读表是两份账） |
| `refreshReason` / `shouldRefresh`（`cachePolicy.ts`） | `({lastSuccessAt, now, visible}) => …` | 1 小时 TTL + 页面重新可见：`> 1h` 才算过期；不可见不刷 |
| `hydrateFromCache` / `applyListResult` / `cachePayloadOf`（`cachePolicy.ts`） | `(view, result, now) => AnnouncementsView` | **冷启动首帧就带数据**；失败只记 `degraded`，`items` / `unread` 原样保留（不抹成 0） |

`AnnouncementListResult` 的失败分支里 `items` 恒为 `[]`、`unread: number | null`：`null` = **未知**，
界面保持上一次徽标，不能当 0 用。`MarkReadResult` 失败时 `unread` 同样是 `null`。

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| 公告正文（`id` / `title` / `body` / `level` / `publishedAt`） | 服务端（经 `AnnouncementPort.list`） | **只读**；不落库、不缓存、不二次解释 `level`（important 也在列表里） |
| **已读 id 集合** | **本模块**（`AnnouncementReadStore`） | 唯一所有者，接口只有 `read()` / `write(ids)`；**只追加不清空**，没有「清空全部」的入口 |
| 未读条数 | 本模块派生（`total - 已读`） | 不单独存储，避免「计数」与「已读集合」两个真源 |
| **门禁账**（`{ [id]: finishedAt }`，`GATE_BOOK_STORAGE_KEY`） | **本模块**（`readGate.ts`） | 唯一所有者；按 **id** 记账、**只增不减**、没有清空入口。与已读表**互不顶替**：「全部已读」不会写掉它 |
| 缓存（条目 + `lastSuccessAt`） | 本模块（`cachePolicy.ts`）的 `AnnouncementsView` | 只存条目与上次成功时刻，不存未读数（它由条目派生） |

`AnnouncementReadStore` 的生产实现尚未接线（W8-10 报告「跨 WP 依赖」）。契约要求读写**失败必须抛错**，
由本层降级成 `read-state-unavailable` —— 不允许存储层自己返回空集合冒充「一条都没读过」。

## 依赖白名单

- 本目录内文件（`index.ts` ← `types.ts` / `readGate.ts` / `cachePolicy.ts`）。`readGate.ts` 零 import；`cachePolicy.ts` 只 import `./types.js`。
- **零**外部 import：不 import `src/services/**`、不 import 其他 feature、不 import `idb` / `@capacitor/*` / `src/app/**`。
- 远程拉取的适配器在 **`src/infrastructure/announcements/remoteAdapter.ts`**（主备静态站 + 宽松解析，传输经注入的 `NetworkPort`）：
  该文件**不 import 任何 feature**，由组合根把 `createAnnouncementPort(...)` 当作 `AnnouncementPort` 注进来 —— 依赖方向是「组合根 → 两者」，不是 feature → infra。

禁止（有源码级断言兜底）：任何对 `services/chat/db.ts`、`store.ts`、`reply.ts`、`api/client.ts` 的依赖 ——
公告失败不得在依赖图上反向拖住聊天链路。跨 feature 引用只能走对方 `index.ts`（D01）。

## 测试映射

`tests/unit/w8-10-feat-ops-protection.test.mjs` §1：

- A25：公告拉取失败只降级，聊天照常完成、已读状态原样保留（`unread: null` 而不是 0）；
- 单行坏数据 → 整份 `invalid-response`（**不跳过坏行**，否则用户少看一条却以为看全了）；
- 已读存储读不到 → 整份列表的 `read` 标记不可信（`read-state-unavailable`）；
- 正常路径：未读数由已读集合算出，`markRead` 只追加；坏 id / 存储拒写返回 `ok:false` 且不抛错；
- 结构断言：本目录源码不出现聊天链路的 import（负向对照 = 把那一行加回去必须被报出）。

`tests/unit/w13-06-read-gate.test.mjs`（W13-06 子项 A）：

- 5 秒门禁：4.9s 不可关 / 5.0s 可关；累计不超过 5s；**时钟回拨不把 `remainMs` 抬到超过初始值**；
- 已强制读过的 id 永不再强制；`finish` 未满 5 秒拒绝记账，满 5 秒幂等保留第一次时间；门禁账脏值丢弃；
- 切后台：`pauseGate` 冻结（后台时间不计入）、`resumeGate` 累计不清零、冻结期间连点也关不掉；
- 断网保持上次未读数（`unread` 不变、不抹成 0）；缓存首帧自带数据与未读数；1h TTL 59min 不刷 / 61min 刷 / 不可见不刷；
- 远程适配器：主失败退备并记下命中的 base、单行坏不整份崩但带下标标出、全挂返回 `null` 不抛错、域名只取注入的 `baseUrls`、aborted 后不再发请求。
