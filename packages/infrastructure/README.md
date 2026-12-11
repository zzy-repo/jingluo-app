# `@jingluo/infrastructure` —— 平台实现包（字节、文件、库、归档都在这）

一句话：**把平台差异关进少数几个文件**。上层（`@jingluo/core`、`src/features/**`、`apps/mobile`）
只认识 `@jingluo/contracts/*` 的端口，不认识 `expo-file-system` / `idb` / `fflate` 的存在。

## Owner（谁负责）

| 项 | 内容 |
|---|---|
| Owner | Monorepo 解耦切片作者（Phase 2–5）。本目录的改动**只由**「基础设施 / 平台适配」类切片提交 |
| 谁可以改 | 只改 `packages/infrastructure/**` 本身；`apps/mobile`、根 `src/` 只能 import 下面 `exports` 列出的子路径 |
| 历史 owner 记录 | `filesystem/native`（W11-03 原生文件端口）、`storage/*`（W11-01 expo-sqlite 驱动 + 外发队列）、`archive` / `backup`（Phase 4 归档与加密切片）、`migration`（P4-m）、`parsers`（W13-04 子项 C） |
| 相关文档 | `docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md`、`docs/architecture/FILE-ENGINE-LAYER.md`、本目录 `src/storage/sqlite/README.md` |

## 公开 API（exports 清单）

真源 = `package.json` 的 `exports`，**只开放已落地的子路径，不写 `"./*"`**（通配会让包退化成
「可任意深层导入的内部目录」，`tests/unit/p5b-prod-no-fake.test.mjs` 守着这条）。

| 子路径 | 交付的东西 |
|---|---|
| `@jingluo/infrastructure/filesystem/web` | 浏览器基础 FilePort |
| `@jingluo/infrastructure/filesystem/opfs` | 浏览器 OPFS 原子持久化 DurableFilePort（含 256KiB 流式哈希与 IDB 降级） |
| `@jingluo/infrastructure/storage/sqlite/waSqliteDriver` | Web 端 wa-sqlite (OPFSCoopSyncVFS / IDBBatchAtomicVFS) 驱动与多标签页主从容灾 |
| `@jingluo/infrastructure/filesystem/idb` | IndexedDB 字节库（Web FilePort 的持久后端） |
| `@jingluo/infrastructure/filesystem/native` | **全仓唯一** import `expo-file-system` 之处：原生 FilePort |
| `@jingluo/infrastructure/filesystem/content-store` | 内容寻址原件仓（sha256 摘要 → 对象） |
| `@jingluo/infrastructure/filesystem/external-import` | 外部文件导入（SAF / DocumentPicker 侧） |
| `@jingluo/infrastructure/parsers` | DOCX / PDF / TXT 文本解析（DOCX 只用仓内 `fflate`） |
| `@jingluo/infrastructure/migration` | 迁移 `boot/`（判定与执行编排）+ `bridge/`（旧库桥接），含 schema 落库 |
| `@jingluo/infrastructure/storage/sqlite` | SQLite 驱动**接口** + 内存驱动（`expo-sqlite` 真驱动仍在根 `src`，见下） |
| `@jingluo/infrastructure/storage/outbox` | 外发队列（发件箱）的存储实现 |
| `@jingluo/infrastructure/backup/private-dir` | 私有目录备份包（ZIP 打包，`fflate`） |
| `@jingluo/infrastructure/backup/crypto` | 备份加密信封（WebCrypto AES-GCM / PBKDF2） |
| `@jingluo/infrastructure/archive` | 归档 ZIP 的**纯编解码** + 加密信封（Zip Slip / 压缩炸弹防线在这里） |

## 数据归属

本包**拥有字节，不拥有语义**：

- **归本包写盘 / 读盘的**：附件原件字节、内容寻址对象、导出与归档 ZIP、备份包与加密信封、
  外发队列记录、迁移目标库的 schema 落库。
- **不归本包决定的**：「哪些文件该留、什么时候删」由 `@jingluo/core` 的引用计数与保留策略决定；
  会话 / 账号 / 钱包等业务对象的结构与生命周期归 `src/features/**` 的仓储。
- **不归本包关心的**：用户可见文案、重试策略、是否给按钮 —— 那是表现层与 `core` 的事。
- 一句话判据：**本包只回答「字节怎么安全地落到介质上」**，不回答「这份数据意味着什么」。

## 依赖白名单

| 允许 | 说明 |
|---|---|
| `@jingluo/contracts/*` | 唯一允许的 workspace 依赖（端口与 DTO） |
| `fflate` | ZIP 编解码（`archive/`、`parsers/docx.ts`、`backup/`）。纯算法，无平台 API |
| `idb` | **仅** `filesystem/idb.ts` 与 `storage/idb/*` |
| `wa-sqlite` | **仅** `storage/sqlite/waSqliteWorkerRuntime.ts` |
| `expo-file-system` | **仅** `filesystem/native.ts` |
| WebCrypto（`globalThis.crypto`） | 加密信封；不 import `node:crypto`（WebView 里没有） |

| 禁止 | 门禁规则 |
|---|---|
| `@jingluo/core`（基础设施不得反向依赖业务用例） | `MONO-INFRA-NO-DOMAIN` |
| `react*` / `react-native` / `@capacitor/*` / DOM 全局在非 Web 子路径 | 代码评审 + `MONO-PLATFORM-ISOLATION` |
| 平台库出现在上表以外的文件里 | `MONO-PLATFORM-ISOLATION`（按路径字符串比对，`packages/infrastructure/src/filesystem/native.ts` 等已登记） |
| 用 `../..` 逃出包根去 import 别的包或根 `src/` | `MONO-CROSS-PKG-REL` |
| import 测试替身（`@jingluo/testing`、`*Fake`） | `MONO-NO-FAKE-IN-PROD` |

**存储与平台两批搬迁之后的状态**：`expo-sqlite` 真驱动已在本包 `src/storage/sqlite/expoSqliteDriver.ts`
（`@jingluo/infrastructure/storage/sqlite/expoSqliteDriver`），会话仓储 / 建库 DDL / Web 快照驱动 / KV 三件同在
`src/storage/sqlite/`、`src/storage/keyValue/`；根 `src/infrastructure/storage/` 整个目录已删除。
`expo-secure-store` 的模块对象只在本包 `src/security/native.ts` 取一处，平台适配器
`apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts` 经它取模块、自己不 import ——
该适配器依赖 `src/services/*`，按边界规则不能进本包，因此留在 `apps/mobile`。
门禁的 `PLATFORM_ISOLATION` 对上述两个 import 点分别登记。

## 测试映射

| 用例 | 覆盖的模块 |
|---|---|
| `tests/unit/p2a-content-store.test.mjs` | `filesystem/content-store.ts`（摘要、去重、引用） |
| `tests/unit/p3s-storage-location.test.mjs` | `storage/sqlite/index.ts`、`storage/outbox/index.ts`（包入口导出集合 = 硬编码子集） |
| `tests/unit/p3g-encrypted-archive.test.mjs` | `archive/encryptedArchive.ts`（加密信封往返） |
| `tests/unit/p4a-archive-codec.test.mjs` | `archive/zipReader.ts` / `zipWriter.ts`（Zip Slip、压缩炸弹、同名条目、导出体积闸） |
| `tests/unit/p4b-backup-crypto.test.mjs` | `backup/crypto.ts`、`backup/private-dir-adapter.ts` |
| `tests/unit/p4m-migration-ports.test.mjs` | `migration/boot/`、`migration/bridge/`（判定顺序与失败关闭） |
| `tests/unit/w11-03-native-net-secure-file.test.mjs` | `filesystem/native.ts`（`expo-file-system` 只此一处） |
| `tests/unit/w13-01-bridge-v15.test.mjs` | `storage/idb/idbSessionRepository.ts` |
| `node scripts/check-mono-boundaries.mjs` | 本包的边界与平台库隔离（含 `MONO-INFRA-NO-DOMAIN`） |

核对方法（不改用例也能复核）：`grep -rl 'packages/infrastructure/src' tests/unit`。

## 禁止事项

1. **不许把业务规则塞进来**：什么该删、什么该留、重试几次、给不给按钮 —— 全都不属于这里。
2. **不许在隔离文件之外 import 平台库**（新增平台库要先在 `scripts/check-mono-boundaries.mjs`
   的 `PLATFORM_ISOLATION` 登记路径，再落实现）。
3. **不许在这里 `import` 测试替身或提供「内存兜底」实现**：内存实现属于 `@jingluo/testing`，
   测试自己注入；生产包体里出现内存版 `FilePort` 等于把「真的落盘了吗」永久改成「是」。
4. **不许削弱归档安全防线**（Zip Slip / 解压总字节 / 压缩比 / 同名条目 / 清单首位 / 导出体积闸），
   搬家可以，删检查不行。
5. **不许 `export * from '../../src/...'` 反向门面**：本包是下沉终点，不是中转站。
