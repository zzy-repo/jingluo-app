# @jingluo/contracts

跨端**零依赖**契约包：文件、存储、备份、迁移的端口（Port）与 DTO 唯一真源。

## 为什么存在

`apps/mobile` 与根 `src/`（Web/Capacitor）共用同一套领域代码。在 Phase 1 之前，这些端口散落在
`src/services/platform/`、`src/services/chat/storage/migration/` 等处，被两端用 240+ 处相对路径
`../../../../src/...` 穿透引用 —— 边界只写在文档里，没有任何机制拦得住下一处越界。

本包把这些契约收敛到**一个物理位置**，并配一条门禁（`scripts/check-mono-boundaries.mjs` 的
`MONO-CONTRACTS-ZERO`）保证它不会演变成第二个 `shared` 垃圾桶。

## 硬约束（门禁强制，不是建议）

| 规则 | 含义 |
|---|---|
| `MONO-CONTRACTS-ZERO` | 本包**不得** import 任何第三方库、平台库（`react*` / `expo*` / `idb` / `@capacitor/*`）、Node 内置、DOM 全局，也不得 import 其它 workspace 包 |
| `MONO-CROSS-PKG-REL` | 不得用 `../..` 逃出本包根去引用别的包或根 `src/`（必须走包名） |

契约里只允许：`type` / `interface` 声明，`const` 字面量、纯函数（如 `normalizeLogicalPath`）。
**业务规则、IO、平台实现、用例编排一律不得放进来。**

## 入口

| 子路径 | 内容 |
|---|---|
| `@jingluo/contracts/files` | `FilePort`、`DurableFilePort`、`ContentAddressedStorePort`、`FilePortError`、`normalizeLogicalPath` |
| `@jingluo/contracts/security` | `SecureStorePort`、`SecureStoreError`（S 类数据唯一入口） |
| `@jingluo/contracts/storage` | `BinarySource`、`StoredFileObjectRef`、`OutboxRecord`、`TransactionContext`、`UnitOfWork`、`StorageCapabilities` |
| `@jingluo/contracts/migration` | `Clock`、`IdSource`、`Checksum`、`TextStore`、`StorageWitness`、`SnapshotPort`、`SourcePort`、`TargetPort`、`MigrationDeps` |
| `@jingluo/contracts/capability` | 端口能力词汇：`Capability`、`CapabilityStatus`、`CapabilityReason`、`CapabilityError`、`requireCapability`、`capabilityAvailable/Degraded/Blocked`、`isBlocked/isDegraded`、`describeCapability` |
| `@jingluo/contracts/diagnosticsPorts` | 诊断端口：`RedactorPort`、`LogRingBufferPort`、`DiagnosticsSinkPort`、`redactDeep`、`createRedactorPort` 及相关事件 / 导出 DTO |

## 过渡期状态（Phase 1）

旧路径保留一行 `export *` 门面，指向本包源码，保证既有调用方与 418 条测试零改动：

- `src/services/platform/filePort.ts` → `packages/contracts/src/files.ts`
- `src/services/platform/secureStore.ts` → `packages/contracts/src/security.ts`
- `src/services/chat/storage/migration/ports.ts` → `packages/contracts/src/migration.ts`
- `src/infrastructure/platform/capability.ts` → `packages/contracts/src/capability.ts`
- `src/services/diagnostics/ports.ts` → `packages/contracts/src/diagnosticsPorts.ts`

Phase 5 收口时把这些门面删掉，调用方改为 `@jingluo/contracts/<子路径>`。

> 说明：门面当前用**相对路径**而不是包名，是因为 Phase 1 还没让 `pnpm install` 建立
> workspace 链接（一次性换掉 240+ 处相对路径与解析器配置属于 Phase 5 的 write scope）。
> 包名解析在 Phase 1 已就位（`package.json` `exports` 已写好），切换只需改门面一行。

## 验收

```bash
node scripts/check-mono-boundaries.mjs   # 本包 0 违例
pnpm run type                            # 全仓 tsc 通过（门面与真源类型恒等）
pnpm test                                # 418 条用例行为不变
```

## Owner（谁负责）

| 项 | 内容 |
|---|---|
| Owner | Monorepo 解耦切片作者（Phase 1 起）。本包是**零依赖类型真源**，任何新增 import 都要在这里被拒 |
| 谁能改 | 只有「新增/调整端口契约」的切片能改；改端口 = 同时改 `packages/infrastructure` 的实现与 `packages/testing` 的替身，否则合同测试当场红 |
| 历史 owner 记录 | `files` / `security`（Phase 1 从 `src/services/platform/*` 抽离，W11 合并步收敛）、`storage` / `migration`（Phase 1 与 P4-m）、`attachments` / `limits`（Phase 2，D06 单一真源） |
| 相关文档 | `docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` §5.2、§六；`docs/architecture/FILE-ENGINE-LAYER.md` §3.3 |

## 公开 API（exports 清单）

真源 = `package.json` 的 `exports`，**不写 `"./*"` 通配**（`tests/unit/p5b-prod-no-fake.test.mjs`、
`tests/unit/p2c-fakes-isolation.test.mjs` 各守一遍）。

| 子路径 | 交付的东西 |
|---|---|
| `@jingluo/contracts/files` | `FilePort`、`DurableFilePort`、`ContentAddressedStorePort`、`FilePortError`、纯函数 `normalizeLogicalPath` |
| `@jingluo/contracts/security` | `SecureStorePort`、`SecureStoreError`（S 类数据唯一入口） |
| `@jingluo/contracts/storage` | `BinarySource`、`StoredFileObjectRef`、`OutboxRecord`、`TransactionContext`、`UnitOfWork`、`StorageCapabilities` |
| `@jingluo/contracts/migration` | `Clock`、`IdSource`、`Checksum`、`TextStore`、`StorageWitness`、`SnapshotPort`、`SourcePort`、`TargetPort`、`MigrationDeps` |
| `@jingluo/contracts/attachments` | 附件 DTO / 解析结果 / 引用结构 / 错误码（F08 与解析器的共同词汇） |
| `@jingluo/contracts/limits` | `ATTACHMENT_LIMITS` 等上限常量（附件、导入）。数值真源只此一处，`src/services/limits.ts` 必须与它逐项一致 |
| `@jingluo/contracts/capability` | 端口能力词汇（C08 / A29）：`Capability`、`CapabilityStatus`、`CapabilityReason`、`CapabilityError`、`requireCapability`、`capabilityAvailable/Degraded/Blocked`、`isBlocked/isDegraded`、`describeCapability` |
| `@jingluo/contracts/diagnosticsPorts` | 诊断端口（P3-e）：`RedactorPort`、`LogRingBufferPort`、`DiagnosticsSinkPort`、`DiagnosticsEvent`、`DiagnosticsExportBundle`、`redactDeep`、`createRedactorPort` |

## 数据归属

**本包不拥有任何数据，只拥有「数据长什么样」的定义。**

- 归本包**定义**的：端口方法签名、DTO 字段、错误码、上限常量、路径规范化规则。
- **不**归本包的：任何持久化状态、任何实例、任何 IO。本包里没有一个 `class` 持有连接或缓存。
- 真值归属链：**结构**由本包定义 → **字节**由 `@jingluo/infrastructure/*` 落盘 →
  **语义与生命周期**由 `@jingluo/core/*` 判定 → **展示**由表现层负责。
- 判据：把本包全部换成 `any`，仓库里**不该有任何运行时行为**发生变化（它只在编译期存在）。

## 依赖白名单

| 允许 | 说明 |
|---|---|
| 无 | 本包的白名单是**零**：`import` 任何第三方库、平台库、Node 内置、其它 workspace 包都不行 |

| 禁止 | 门禁规则 |
|---|---|
| 第三方 / 平台库（`expo*` / `idb` / `react*` / `@capacitor/*`） | `MONO-CONTRACTS-ZERO` |
| Node 内置（`node:fs` / `node:crypto`）与 DOM 全局 | `MONO-CONTRACTS-ZERO` |
| 其它 workspace 包（含 `@jingluo/core`、`@jingluo/infrastructure`） | `MONO-CONTRACTS-ZERO` |
| 业务规则、IO、平台实现、用例编排 | 代码评审（`AGENTS.md` AI 红线第 2 条） |
| 用 `../..` 逃出包根 | `MONO-CROSS-PKG-REL` |

允许的「实现」只有两种：`const` 字面量（上限、错误码表）与**纯函数**（如 `normalizeLogicalPath`）。
纯函数的判据：不读全局、不写参数、不抛平台错误、不依赖时间或随机数。

## 测试映射

| 用例 | 覆盖的模块 |
|---|---|
| `tests/unit/p2b-assets-contract.test.mjs` | `attachments.ts` + `limits.ts`（导出面与 `LIMITS.attachments` 的防漂移比对） |
| `tests/unit/p2c-fakes-isolation.test.mjs` | `packages/testing` 与 `contracts` 的门面/真源符号集合一致；`exports` 无通配 |
| `tests/unit/p4m-migration-ports.test.mjs` | `migration.ts` 的端口面（判定顺序、失败关闭）在搬家后不变 |
| `tests/unit/p2a-content-store.test.mjs` | `files.ts` 的 `ContentAddressedStorePort` / `normalizeLogicalPath` 行为 |
| `tests/unit/p5b-prod-no-fake.test.mjs` | 本包 README 的五个必填小节 + `exports` 不含 `"./*"` |
| `node scripts/check-mono-boundaries.mjs` | `MONO-CONTRACTS-ZERO`（零依赖硬约束） |

## 禁止事项

1. **不许 import 任何东西**（第三条红线：`packages/contracts` 只放契约）。写进本包的文件里出现
   `import ... from 'x'` 就是违规，没有例外。
2. **不许放实现**：开库、读写文件、ZIP/加密编解码、编排与时序决策一律不许进来 ——
   实现进 `@jingluo/infrastructure`，编排进 `@jingluo/core`，替身进 `@jingluo/testing`。
3. **不许在本包放「给某端专用」的字段**：契约是两端共用的；平台差异只能体现在**实现**里。
4. **不许用 `export *` 制造模糊导出**：同名符号（如两处 `MANIFEST_PATH`）会被 ESM 静默丢掉，
   导出清单要显式（`@jingluo/core/history` 的 `index.ts` 头注释里有同样的坑）。
5. **不许通配 `"./*"`**：一旦通配，外部就能深层穿透到 `src/` 内部文件，包边界等于不存在。
