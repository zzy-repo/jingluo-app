# F15 data-protection（备份 / 恢复点 / 恢复 / 数据保护状态）

逻辑模块：目录 + 公开 `index.ts`。**包住已有的** `services/chat/protection/**` 与 `services/chat/backup.ts`，
不重写快照与恢复逻辑（那些已过 DP-1/DP-2/P3-f/P3-i 验收）。

三条不可退让的约束（DS09 / B24）：

1. **不拥有第二份可编辑主库**：端口里**没有任何写现场数据的方法** —— 目录端口只有 `list`/`preview`，
   恢复只能经一个原子入口 `restore`（内部 staging → 校验 → 单事务提交）；
2. **状态必须如实**：「已保存」「已备份」「用户已存外部副本」是三件不同的事，各由独立证据端口给出；
   拿不到证据就是 `unknown`（`TruthState` 三态），既不是 `yes` 也不是 `no`；
3. **伪造成功必须被拒**：`backupNow` 只有**回读到**「新增了一代 + 它是 `committed` + 逐对象校验通过」才算成功；
   恢复端口返回 `ok:true` 却缺计数一律判失败。

## owner（负责人）

W8-10。改动必须同步 `tests/unit/w8-10-feat-ops-protection.test.mjs` §2/§3 与「不拥有第二份可编辑主库」源码级断言。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 立刻备份 | `backupNow({guard, catalog})` | 守卫内 capture → 对账 → commit；成功要回读到**新增且校验通过**的一代 |
| 列出恢复点 | `listRecoveryPoints({catalog})` | 逐对象校验后统计 `verified`；目录读不到 → `reason: 'unreadable'`（不返回空列表） |
| 查看恢复点 | `inspectRecoveryPoint(id, {catalog, ...})` | 分四种原因：`not-found` / `not-committed` / `invalid` / `unreadable`；`diff` 无现场视图时为 `null` |
| 恢复 | `restoreRecoveryPoint(id, {port, catalog, ...})` | 只走原子 `restore`；结果必须带计数，否则 `inconsistent-result` |
| 保护状态 | `getProtectionStatus({catalog, now, saved, externalCopy?})` | 三个维度各自读证据，互不顶替；`asOf` 由注入 `now` 给出 |
| 类型 | `TruthState` / `RecoveryPointRow` / `RecoveryPointPreview` / `BackupOutcome` / `RecoveryPointListResult` / `RecoveryPointInspectResult` / `RestoreOutcome` / `ProtectionStatus` / `StatusDimension` / 各端口 | 端口与 DTO |

W13-07 追加的**策略层**（`retention.ts` / `writeSpaceJudge.ts`，纯函数，无 IO / 无时钟）：

| 用例 | 入口 | 说明 |
|---|---|---|
| 保留策略 | `planRetention({entries, keepManual, keepSafety, protectIds})` | 手动/自动取最新 **3**、安全备份取最新 **2**（上限 3+2=5）；`protectIds`（本次恢复目标）永不删且不占名额；时间戳 NaN **不占最新位**，只在被保护时保留 |
| 安全备份闸 | `requiresSafetyBackupBeforeRestore({capturableObjects, datastoreReadable})` | 空库 / 丢库 → `required:false` 并给出原因，不拿「先备份」卡死恢复（#993） |
| 写盘预判 | `judgeWriteSpace({freeBytes, payloadBytes, headroomRatio})` | 空间已知：够 → `allow`、够但不足 15% 余量 → `allow-with-warning`、真不够 → `block-insufficient`；空间未知：≤8 MiB → `allow`、>8 MiB → `block-unknown-large`（文案是「**无法确认**」不是「空间不足」） |
| 写盘闸（不可忽略） | `assertWriteSpaceAllows(verdict)` | 阻断即抛 `WriteSpaceBlockedError`；URL 导入 / 附件落盘先过它再写 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| 现场数据（会话树 / 消息 / 原件） | 主库与 `attachments` / `history` 各自的端口 | **只读、且只经恢复端口整体替换**；本层没有写一条会话的能力 |
| **恢复点目录**（代 / `state` / 逐对象 sha256 / 计数） | `services/chat/protection/**`（生产 = `openRestoreRuntime()` 的 `list`/`preview`） | 只读经 `RecoveryPointCatalog`；本层不 setProtected、不改快照库 |
| 「已保存」证据（最后一次确认落盘时间） | 存储写入方（`SavedEvidencePort`） | 只读；拿不到 = `unknown` |
| 「用户已另存外部副本」 | 用户确认 / 导出落地的事实（`ExternalCopyPort`） | 只读；本层不推断、不因为「有恢复点」就说已另存 |
| 备份 / 恢复结论（`BackupOutcome` / `RestoreOutcome`） | **本模块** | 本层唯一产出物，纯派生、不落库 |

生产装配见 `index.ts` 头注释里的装配示例（`openRestoreRuntime` + `createPreRestoreSnapshotGuard`）。

## 依赖白名单

- 本目录内文件（`types.ts` ← `backup.ts` / `points.ts` / `status.ts` ← `index.ts`）。
- **零**外部 import：不 import `services/chat/db.ts`、`store.ts`、`protection/*`、`backup.ts` 的实现，
  也不 import `idb` / `@capacitor/*` / `src/app/**` —— 快照与恢复能力一律经端口注入。

禁止（有源码级断言）：本目录出现 `db` / `store` / `idb` 直连，或出现第二个可写主库的入口。

## 测试映射

`tests/unit/w8-10-feat-ops-protection.test.mjs` §2/§3：

- `listRecoveryPoints`：校验数如实统计；目录读不到**不许**返回空列表冒充「没有恢复点」；
- `inspect`：找到 / 找不到 / 未提交 / 校验不过各有明确原因；
- `restore`：成功带计数；失败带 `phase`/`code`；恢复点不存在时连端口都不调；
- `getProtectionStatus`：三态互不顶替（有恢复点 ≠ 已保存 ≠ 已另存）；
- `backupNow`：守卫 resolve 但目录没多一代 → 失败；新增的一代未通过校验 → 失败；只有校验通过才报成功；
- 负向对照：把「校验通过才标 committed」改成「守卫返回即成功」，同一断言立刻变红；
- `restore` 端口返回 `ok:true` 却缺计数 → 判失败（伪造成功）；
- 结构断言：本目录不拥有第二份可编辑主库（没有 db/store/idb 直连）。

W13-07 追加：

- `tests/unit/w13-07-retention.test.mjs`：0/3/5/7 份穷举；NaN 时间戳不占最新位；
  `protectIds` 命中不被删；3 手动 + 2 安全 = 5 上限；超出时删最旧且不删受保护项；
  空库 / 丢库不挡死恢复（#993）。
- `tests/unit/w13-07-write-space.test.mjs`：已知充足放行 / 已知不足阻断 / 未知 + 小负载放行 /
  未知 + 超大负载阻断且文案是「无法确认」而不是「空间不足」。
- `tests/unit/w13-07-backup-adapter.test.mjs`：`src/infrastructure/backup/privateDirBackupAdapter.ts`
  的往返（真压真解 + 内存 FilePort）、清单最后写、中断后半成品不算有效备份、正文与原件 MIME 往返。

## 与 `services/chat/protection/**` 内核的边界（W13-07）

| 层 | 位置 | 负责 | 不负责 |
|---|---|---|---|
| 内核（已验收，不重写） | `src/services/chat/protection/**`（24 文件）+ `services/chat/backup.ts` | 一致性快照、PBKDF2 600k + AES-GCM 加密归档、墓碑防复活、流式检查点、作用域隔离、恢复安全模式、快照代配额（`restoreRetention.ts`） | 备份**产品行为**（留几份、空间够不够、zip 里放什么） |
| 策略层（本模块，W13-07） | `retention.ts` / `writeSpaceJudge.ts` | 「留最新 3 + 安全备份 2、豁免恢复目标」「空间分级预判」的**判定**，纯函数、无 IO | 读写任何数据；不认识 IndexedDB / 文件系统 |
| 文件适配层（W13-07） | `src/infrastructure/backup/privateDirBackupAdapter.ts` | `b-<ts>.zip` / `.attachments.zip` / `.manifest.json` / `status.json` 的落盘与回读，清单最后原子提交 | 恢复现场数据（只把正文与 MIME 解出来交回调用方，换库归内核的原子恢复入口） |

一句话：**内核管「快照与恢复怎么做到不丢/不假」，本模块管「留哪几份、写不写得下、zip 长什么样」。**
两套并存是因为分工不同，不是两份实现 —— `retention.ts` 不复制 `restoreRetention.ts`（输入形状不同：
那边是 generation / dependsOn / quotaBytes 的快照代，这边是用户可见的备份文件清单），
也没有第二套加密 / 快照算法。
