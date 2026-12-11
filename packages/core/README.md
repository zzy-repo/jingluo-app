# `@jingluo/core` —— 跨端业务用例层（只有纯逻辑，IO 一律走注入端口）

一句话：**回答「这份数据意味着什么、什么时候该做什么」，但不碰介质**。
字节怎么落盘归 `@jingluo/infrastructure`，端口长什么样归 `@jingluo/contracts`。

## Owner（谁负责）

| 项 | 内容 |
|---|---|
| Owner | Monorepo 解耦切片作者。三个域各有历史来源，改动时按域找人 |
| `assets`（F08 附件域） | W13-04 起的附件切片（原件收录 / 解析编排 / 引用计数 / 上下文注入 / 渠道能力闸门） |
| `data-protection`（F15） | 数据保护切片（五用例 + 保留策略 + 写盘空间判定），W13-07 追加策略层 |
| `history`（F09） | Phase 4 归档切片（`src/features/history/*` + `src/services/chat/history/*` 合并去重而来） |
| 相关文档 | `docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` §六（迁移表）、`docs/architecture/FILE-ENGINE-LAYER.md` |

## 公开 API（exports 清单）

真源 = `package.json` 的 `exports`。**不写 `"./*"` 通配**（`tests/unit/p5b-prod-no-fake.test.mjs` 守着）。

| 子路径 | 交付的东西 |
|---|---|
| `@jingluo/core/assets` | 附件用例：`add`（收录）/ `parse` / `upload` / `resolve` / `release`、`refCounts`（引用计数）、`contextBuilder`（发送前上下文注入计划）、`providerCapabilityGate`（渠道能力闸门与缺失附件降级）、`parserPort`（解析器端口面）、`errors`、`types` |
| `@jingluo/core/data-protection` | 五标准用例 `backupNow` / `listRecoveryPoints` / `inspectRecoveryPoint` / `restoreRecoveryPoint` / `getProtectionStatus`；策略层 `planRetention`（保留策略）、`requiresSafetyBackupBeforeRestore`（不拿「先备份」卡死恢复）、`judgeWriteSpace` / `assertWriteSpaceAllows`（写盘空间分级预判） |
| `@jingluo/core/history` | 归档**文档**语义：`inspect`（读归档清单）/ `planImport`（导入计划与限额）/ `merge` / `mergeSessions`（合并计划与破坏性判定）/ `commitImport`（导入事务编排）/ `export` / `protection`（导入前后的保护点）/ `format` / `paths` / `archive`（文档层编解码，字节层在 infrastructure） |

## 数据归属

**本包不拥有任何持久化数据**，只拥有判定：

- 归本包**决定**的：引用计数怎么变、哪些附件该被回收、上下文预算怎么裁、
  保留策略取哪几个恢复点、合并/导入是否具破坏性、写盘空间够不够开工、渠道不支持时降级成什么。
- 不归本包**存**的：会话、消息、附件正文、恢复点、归档 ZIP —— 全部通过注入端口读写，
  存储实现由 `@jingluo/infrastructure/*` 或应用层仓储给。
- 不归本包**说**的：用户看到的文案（i18n 在表现层）、按钮给不给（`10-recovery-safety.md §5.8`）。
- 一句话判据：**把本包的所有端口换成内存替身，行为断言应当完全不变** —— 变不变就是「有没有偷偷碰 IO」的判据。

## 依赖白名单

| 允许 | 说明 |
|---|---|
| `@jingluo/contracts/*` | 唯一允许的依赖。今天实际用到的：`@jingluo/contracts/attachments`、`@jingluo/contracts/limits` |
| 语言内置（`Date` / `TextEncoder` 等 ECMAScript 标准对象） | 时钟、摘要这类要通过端口注入，不要直接 `new Date()` 定业务时间 |

| 禁止 | 门禁规则 |
|---|---|
| `@jingluo/infrastructure`（用例不得反向依赖实现） | `MONO-CORE-PURE` |
| `react*` / `react-native` / `expo*` / `idb` / `@capacitor/*` | `MONO-CORE-PURE` |
| `fflate` / ZIP 编解码 / 加密原语 | `MONO-CORE-PURE`（字节层在 `@jingluo/infrastructure/archive`） |
| DOM 全局（`window` / `document` / `localStorage`）、Node 内置（`node:fs` 等） | `MONO-CORE-PURE` |
| `@jingluo/testing`、`*Fake` | `MONO-NO-FAKE-IN-PROD` |
| 用 `../..` 逃出包根 | `MONO-CROSS-PKG-REL` |

## 测试映射

| 用例 | 覆盖的模块 |
|---|---|
| `tests/unit/w8-09-feat-assets-history.test.mjs` | `history/commitImport.ts`（归档切片搬家后行为不变：导入事务编排） |
| `tests/unit/p4d-protection-policy.test.mjs` | `data-protection/policy/`（保留策略 / 安全备份 / 写盘空间判定） |
| `tests/unit/dp1-snapshot-core.test.mjs`、`dp1-snapshot-hardening.test.mjs` | 一致快照与对账（`data-protection` 端口契约下的判定） |
| `tests/unit/dp4-merge-plan.test.mjs`、`dp4-merge-wiring.test.mjs` | 合并破坏性判定与守卫编排（`history/merge*` 的策略面） |
| `tests/unit/w15-02-full-assembly.test.mjs` | 装配层把本包用例接进 15/15 Feature（端到端可调用） |
| `node scripts/check-mono-boundaries.mjs` | 本包的纯度（`MONO-CORE-PURE`） |

核对方法（不改用例也能复核）：`grep -rl 'packages/core/src\|jingluo/core/' tests/unit`。

## 禁止事项

1. **不许在这里 import 实现**：`infrastructure`、平台库、DOM、Node 内置都不行。要落盘就加端口，让装配方注入。
2. **不许在这里写「兜底默认值」**：能力缺失时不许返回 `{ ok: true }` / 空数组 / 猜出来的状态
   （`FILE-ENGINE-LAYER.md §3.3`）。要么按端口合同抛错，要么如实返回不可用。
3. **不许把表现层的判断搬进来**：按钮该不该显示、文案怎么写，都是表现层的事。
4. **不许在两个域里各写一份同名策略**（例如「保留几个恢复点」）：策略只有一个真源，另一个域调它。
5. **不许把 ZIP / 加密 / 解析的字节层搬进来**求「少一次 import」—— 那会让 Web 与移动端被迫共用一份平台假设。
