# 鲸落（WhaleFall）文件与存储引擎层 Monorepo 解耦实施方案

> **审阅基线**：`pkpm:~/jingluo-core`（分支 `core-only` / `fdf703f`），对齐 `FILE-ENGINE-LAYER.md`（源自 `jingluo-refactor-v1.3-split.zip`）及 Monorepo + Modular Monolith + Feature-Based Architecture 规范。
> **核心原则**：**数据安全优先于重构速度**；增量纵向切片、不打断 Web/Capacitor 当前唯一出包链（`pnpm build` + `build-apk.sh`）、消灭双套并行实现与 AI 隐性跨层耦合。

---

## 一、现状盘点与源码级耦合诊断

当前仓库文件、存储、附件、归档、备份、迁移相关代码约 **19,500+ 行**，横跨 `src/services/`、`src/features/`、`src/infrastructure/`、`apps/mobile/` 四大区域。通过静态依赖图扫描，已暴露出 **7 个结构性耦合病灶**：

### 1.1 当前代码资产分布

| 区域 | 路径 | 规模 | 当前角色与消费方 |
|---|---|---|---|
| Web 遗留主库与历史 | `src/services/chat/db.ts` | 813 行 | IndexedDB (`idb`) 主库，被 `src/services/chat/store.ts`、`src/main.tsx` 等 10 处引用 |
| Web/通用存储端口与迁移 | `src/services/chat/storage/`（`sessionRepository.ts`、`integrity.ts`、`capabilities.ts`、`migration/*`） | 14 文件 / 1,680 行 | `SessionRepositoryWithFiles` 定义、boot/launch/migrator/journal 逻辑；被 Web 和 `apps/mobile` 双端引用 |
| 保护/快照/加密核心 | `src/services/chat/protection/`（24 文件） | ~6,000 行 | `idbAdapter.ts`、`restoreSnapshot.ts`、`snapshotCrypto.ts`、`streamCheckpointWiring.ts`、`tombstoneStore.ts`、`deletionContract.ts`；被 `src` 16 处 + `apps/mobile` 8 处引用 |
| 归档与导入导出 | `src/services/chat/history/`（17 文件） | ~4,600 行 | `zipReader/zipWriter`、`encryptedArchive`、`exportArchive`、`importArchive`、`urlImport`（1,446 行）；仅 Web `src` 11 处引用 |
| Web 附件与平台端口 | `src/services/attachments.ts`（356）、`uploadExts.ts`（986）、`exportText.ts`（102）、`src/services/platform/`（`filePort*`、`secureStore*`） | 13 文件 / 2,500 行 | `FilePort` / `SecureStorePort` 契约 + Web/IDB/Fake 实现；`filePort.ts` 被 `infrastructure/platform/native/filePortNative.ts`、`infrastructure/backup/privateDirBackupAdapter.ts` 和 `apps/mobile` 引用 |
| 新业务域（F08/F09/F15） | `src/features/{attachments,history,data-protection}/` | 30 文件 / 4,200 行 | 纯 TS 业务域，仅 `apps/mobile` 消费，**Web 端 0 引用** |
| 新基础设施层 | `src/infrastructure/{storage,attachments,backup,platform}/` | ~45 文件 / 11,500 行 | `sqlite/*`（742+483 行）、`outboxJournal.ts`（486 行）、`bridgeMigration/*`（12 文件 / 3,500 行）、`attachments/parsers/*`、`backup/privateDirBackupAdapter.ts`（783 行）、`platform/native/*` |
| Mobile 壳与适配层 | `apps/mobile/src/shell/{composeRoot,featureWiring,featurePorts,adapters/*}`、`apps/mobile/app/_layout.tsx`、`apps/mobile/app/(main)/data-protection.tsx` | ~30 文件 | 负责将 `src/features/*` 与 `src/infrastructure/*` 粘合 |
| 原生壳插件 | `android/app/src/main/java/.../{ExportTextPlugin,AppUpdatePlugin,...}.java`、`apps/mobile/plugins/` | 12 文件 | Capacitor 现有出包插件 + Expo config plugins |

### 1.2 实证查出的 7 大耦合病灶

1. **病灶 1：伪 Monorepo —— `apps/mobile` 用相对路径穿透根 `src/`（总计 240+ 处）**
   - `pnpm-workspace.yaml` 只声明了 `apps/*` 和 `packages/*`，核心代码仍滞留在根 `src/`。
   - `apps/mobile/metro.config.js:35` 靠 `watchFolders = [repoRoot]` 强行把根 `src/` 拖进打包；`apps/mobile/tsconfig.json:37-40` 靠 `paths` 手动把 `expo-file-system` / `expo-secure-store` / `expo-sqlite` 硬指回 `./node_modules/...`，因为根 `src/infrastructure/platform/native/*` 往上找 `node_modules` 找不到兄弟目录的原生包。
   - **更严重的越界**：`apps/mobile/app/(main)/data-protection.tsx:19`（路由/页面层）直接 `import { readAvailableDiskSpaceBytes } from '../../../../src/infrastructure/platform/native/filePortNative.js'`；`apps/mobile/src/presentation/data-protection/protectionRuntime.ts:31-36` 直接 import `src/infrastructure/backup/privateDirBackupAdapter.ts`（当时以 `.js` 说明符 import）；`apps/mobile/src/presentation/settings/dataManagementRuntime.ts:17-18` 深层穿透 `src/features/history/inspect.ts`（当时以 `.js` 说明符 import；真源现为 `packages/core/src/history/inspect.ts`） 和 `types.js`（违反 D01 & D03）。
2. **病灶 2：契约层（Contracts）与旧 Services 反向纠缠**
   - 本应零依赖的 `src/features/attachments/types.ts`、`src/features/history/types.ts`、`src/features/attachments/parserPort.ts`（行号见基线 `fdf703f`；三者现已改为指向 `packages/core/src/{assets,history}/` 的一行门面，反向依赖随之消除） 反向 import 了 `../../services/chat/protection/types.js`（取 `HashFn`）与 `../../services/limits.js`。
   - `src/infrastructure/storage/sqlite/repository.ts:17-24` 反向 import `../../../services/chat/storage/{capabilities,integrity,sessionRepository}.js` 和 `../../../services/chat/types.js`。
   - 底层原语 `FilePort` / `SecureStorePort` 散落在 `src/services/platform/`，而同类端口 `DataProtectionPort` / `LifecyclePort` 却在 `src/infrastructure/platform/` —— 契约没有统一真源。
3. **病灶 3：存储与文件存在「双套并行实现」，Web 与 Mobile 语义分裂**
   - **附件**：Web 用 `src/services/attachments.ts`（耦合 Zustand + `ApiError` + `File` DOM 对象）+ `db.ts` 的 `files` object store；Mobile 用 `src/features/attachments/*` + `src/infrastructure/attachments/attachmentRepository.ts`（SQLite 三表 `attachment_meta`/`file_objects`/`attachment_texts`）。
   - **原件落盘违背真机约束**：`src/infrastructure/storage/sqlite/schema.ts:58` 注释已明写 `file_objects` 当前把整份原件 `bytes BLOB` 塞进了 SQLite（`src/infrastructure/storage/sqlite/repository.ts` 当时有两处直接 `new Blob([bytes])`，行号见基线 `fdf703f`；路径化后只剩读旧 BLOB 兼容行的一处），而非「`FilePort` 落盘路径 + `sha256` + SQLite 存引用」，100MB 附件场景极易 OOM 且违背 `FILE-ENGINE-LAYER.md §4.2`（staging + flush + hash 后提交引用）。
   - **备份/恢复两套机制**：Web 用 `src/services/chat/protection/idbAdapter.ts` + `restoreIdb.ts` + `snapshotCrypto.ts`（存在 IDB 里）；Mobile 用 `src/infrastructure/backup/privateDirBackupAdapter.ts`（通过 `FilePort` 写私有目录 ZIP），二者在 manifest 结构、加密封装、tombstone/deletionContract 接线上未统一到同一套 `BackupRepository` 契约。
   - **归档两套实现**：Web 用 `src/services/chat/history/*`（含 1,446 行 `urlImport.ts`、自研 `zipReader/zipWriter` + `encryptedArchive`）；Mobile 用 `src/features/history/*`（依赖自造 `ArchiveDocument` 与 `fflate`）。
   - **两套迁移子系统**：`src/services/chat/storage/migration/*`（boot/journal/migrator/state）与 `src/infrastructure/storage/bridgeMigration/*`（12 文件 / 3,500 行，目前仅 `expoSqliteDriver.ts` 单点引用）职责重叠，定义重复的 `Clock`/`IdSource`/`Checksum` 端口。
4. **病灶 4：生产入口混入 Fake 实现 & 打包边界风险**
   - `apps/mobile/app/_layout.tsx:35-39` 静态导入了 5 个 `createFake*Port`；`src/infrastructure/platform/index.ts:22-60` 把 `Fake` 与 `Web` 一起 barrel 导出；`src/infrastructure/storage/sqlite/index.ts:15-16` 同时导出 `memoryDriver.ts`（测试替身）和 `expoSqliteDriver.ts`（静态 import `expo-sqlite`），极易污染 Web bundle 或把测试替身带入生产包。
5. **病灶 5：`SessionRepositoryWithFiles` 契约泄漏 Web `Blob` 类型**
   - `src/services/chat/storage/sessionRepository.ts:9-11` 定义 `StoredFile = { id: string; blob: Blob }`、`loadFile(id): Promise<Blob | undefined>`。纯 TS 业务/存储契约绑定了浏览器 `Blob`，迫使 SQLite 仓库在 Node/RN 环境里构造或模拟 `Blob`，且无法流式分块读写大附件。
6. **病灶 6：架构门禁只覆盖根 `src/`，对 `apps/mobile` 和 `packages/*` 盲区**
   - `scripts/check-architecture.mjs:43` 的 `srcDir` 硬编码为 `'src'`；`scripts/check-module-boundaries.mjs:46` 只扫 `src/features`。因此 `apps/mobile` 越界 import `infrastructure`、深层穿透 `features/history/inspect.js`、直接碰 `filePortNative.ts` 全部绿灯放行。
7. **病灶 7：跨模块 `outboxJournal` 未与 SQLite 事务绑定**
   - `src/infrastructure/storage/outboxJournal.ts` 目前仅被 Web 的 `src/services/chat/store.ts:23` 与 `streamCheckpointWiring.ts` 使用，Mobile 侧流式检查点未接入同事务 outbox/journal，无法满足 `FILE-ENGINE-LAYER.md` L2 / B02 要求。

---

## 二、目标 Monorepo 边界与目录设计（文件与存储专题）

遵循用户提出的**轻量级 Monorepo + Modular Monolith + Feature-Based + 分层依赖倒置**原则：不一次性拆出几十个碎包，只建立 **5 个职责清晰的 workspace 包**（加上已有 `ui-native`、`design-tokens`），利用 `package.json` `exports` 形成物理边界。

### 2.1 目标依赖流向图

```mermaid
flowchart TD
    subgraph Apps["Apps · 应用装配与表现层"]
        AM["apps/mobile (Expo RN)<br/>app/ · presentation/ · shell/ · platform/"]
        AW["Web 过渡根 src/ (后期迁 apps/web)<br/>app/ · components/ · services/chat/store"]
    end

    subgraph Packages["Packages · 轻量级 Monorepo 共享包"]
        CORE["@jingluo/core<br/>(Modular Monolith)<br/>assets/ · history/ · data-protection/ · creation/"]
        INFRA["@jingluo/infrastructure<br/>storage/ · filesystem/ · backup/ · parsers/ · security/ · migration/"]
        CONTRACTS["@jingluo/contracts<br/>纯 TS 零依赖端口/DTO/错误码/Limits"]
        TEST["@jingluo/testing<br/>Fake Ports · 合同测试套件 · 故障注入器"]
    end

    AM --> CORE
    AM --> INFRA
    AM --> CONTRACTS
    AW --> CORE
    AW --> INFRA
    AW --> CONTRACTS

    CORE --> CONTRACTS
    INFRA --> CONTRACTS
    TEST --> CONTRACTS
    TEST -.验证.-> INFRA
    TEST -.验证.-> CORE
```

### 2.2 包边界、数据所有权与依赖矩阵

| Workspace 包 | 内部子路径 (`exports`) | 唯一数据所有权 | 允许依赖 | 严禁依赖 |
|---|---|---|---|---|
| **`@jingluo/contracts`** (`packages/contracts`) | `./storage`, `./files`, `./backup`, `./migration`, `./attachments`, `./history`, `./security`, `./primitives` | 公共 DTO、Port 接口、错误码枚举、Limits 常量真源 | **零依赖**（纯 TS 类型 + 极少纯函数如 `normalizeLogicalPath`） | 一切第三方库、`react*`、`expo*`、`idb`、DOM、Node 内置 |
| **`@jingluo/core`** (`packages/core`) | `./assets` (原 F08 attachments), `./history` (原 F09), `./data-protection` (原 F15), `./creation` (后续 F01-F03 渐进迁入) | **assets**: 附件元数据/引用计数/解析编排<br>**history**: 归档格式/校验/合并计划<br>**data-protection**: 备份策略/保留/恢复计划/空间判定 | `@jingluo/contracts`；允许显式白名单的同包 sibling public entry（如 `history → assets`），严禁成环 | `@jingluo/infrastructure`、`react*`、`expo*`、`idb`、`fflate` 直接 IO、DOM/globalThis、不可确定性全局(`Date.now`/`Math.random`) |
| **`@jingluo/infrastructure`** (`packages/infrastructure`) | `./storage/sqlite`, `./storage/idb`, `./storage/outbox`, `./filesystem/web`, `./filesystem/native`, `./filesystem/content-store`, `./backup/private-dir`, `./backup/idb`, `./backup/crypto`, `./parsers`, `./security/web`, `./security/native`, `./migration/bridge`, `./migration/boot` | **无业务规则所有权**；只负责 SQLite DDL/事务、IDB 事务、原子文件 staging、ZIP/加密编解码、PDF/DOCX/TXT 解析器、桥接抽取器 | `@jingluo/contracts`、必要的纯算法库（`fflate`）、各子路径对应的平台库（仅限各自隔离入口：`./storage/sqlite` 才可 peer 依赖 `expo-sqlite`；`./filesystem/native` 才可 peer 依赖 `expo-file-system`；`./storage/idb` 才可依赖 `idb`） | `@jingluo/core`（禁止反向依赖业务用例，除非仅引用已下沉至 `@jingluo/contracts` 的 DTO）、`react`、UI 组件、`apps/*` |
| **`@jingluo/testing`** (`packages/testing`) | `./fakes/file-port`, `./fakes/sqlite`, `./fakes/secure-store`, `./fakes/backup`, `./contracts/repository`, `./contracts/file-port`, `./contracts/backup`, `./faults` | Fake 端口、跨端共享合同测试套件、故障注入器（kill/disk-full/corrupt） | `@jingluo/contracts`、`@jingluo/infrastructure`（仅限测试驱动）、`fake-indexeddb` | 严禁被 `apps/*` 生产构建入口或 `@jingluo/core` import |
| **`apps/mobile/platform`** & **根 `src/` (Web 壳)** | 应用级装配 | 应用生命周期、原生插件桥接（`expo-document-picker`/`expo-sharing`/SAF/Capacitor `ExportTextPlugin`）、依赖注入 | `@jingluo/contracts`、`@jingluo/core`、`@jingluo/infrastructure/<对应端入口>` | 页面层 (`app/**`, `presentation/**`) 严禁直连 `@jingluo/infrastructure/*` |

> **关键设计决定（解决 Metro / Rspack 双端打包隔离）**：
> `@jingluo/infrastructure` **绝不提供顶层大 barrel (`"."`) 导出全部实现**！必须强制按环境拆分子路径导出（`./storage/sqlite`、`./storage/idb`、`./filesystem/native`、`./filesystem/web`），从物理上杜绝 Web 打包误拉 `expo-sqlite` / `expo-file-system`，也杜绝 Mobile 打包误拉 `idb` 或测试 `Fake`。

### 2.3 现有代码「旧路径 → 新路径」完整映射表

| 旧路径（当前 `~/jingluo-core`） | 目标路径（Monorepo） | 处置策略 |
|---|---|---|
| `src/services/platform/filePort.ts` | `packages/contracts/src/files.ts` | **抽离迁移**：契约 + `normalizeLogicalPath` + `FilePortError` 进 contracts；旧路径过渡期保留 `export * from '@jingluo/contracts/files'` |
| `src/services/platform/secureStore.ts` | `packages/contracts/src/security.ts` | **抽离迁移**：同上 |
| `src/services/chat/storage/sessionRepository.ts`、`capabilities.ts`、`integrity.ts` | `packages/contracts/src/storage.ts` + 原定落点 infrastructure 包 storage/shared 下的 integrity 模块（未建）——实际仍在 `src/services/chat/storage/integrity.ts` | **升级迁移**：去掉 `Blob` 泄漏，改为 `BinarySource`/`Uint8Array` + 显式 `FileObjectRef`；Web 侧保留薄兼容适配器 |
| `src/services/chat/protection/types.ts`、`canonical.ts`、`restoreTypes.ts`、`snapshotCryptoTypes.ts` | 原定落点 contracts 包的 backup 契约 + infrastructure 包 backup 下的 canonical 模块（均未建）——实际：契约在 `packages/core/src/data-protection/backup.ts`，规范化落在 `packages/infrastructure/src/migration/canonical.ts` | **抽离收敛**：统一 `HashFn`、`SnapshotManifest`、`RecordCounts`、`DestructiveOperation` |
| `src/services/chat/storage/migration/{ports,types}.ts` + `src/infrastructure/storage/bridgeMigration/{ports,types,errors}.ts` | `packages/contracts/src/migration.ts` | **合并去重**：消灭重复的 `Clock`/`IdSource`/`Checksum` 端口，统一迁移状态机与 journal 契约 |
| `src/services/limits.ts`（附件/导入上限部分）、`src/services/uploadExts.ts` | `packages/contracts/src/limits.ts`、原定落点 contracts 包的 uploadExts 模块（未建）——实际仍在 `src/services/uploadExts.ts` | **抽离为单一真源**（D06），供 Web `attachments.ts` 与 `@jingluo/core/assets` 共同消费 |
| `src/features/attachments/*` | `packages/core/src/assets/*` | **整体迁入**：业务编排（add/parse/upload/resolve/release/refCounts/contextBuilder/providerCapabilityGate）；清零对 `src/services/*` 的反向 import |
| `src/features/history/*` + `src/services/chat/history/{format,schema,mergeSessions,importLimit,paths,toArchive,toLocal,errors}.ts` | `packages/core/src/history/*` | **合并去重**：归档逻辑校验、合并计划、导入限额统一归 `@jingluo/core/history`；ZIP/加密字节编解码下沉至 `infrastructure` |
| `src/features/data-protection/*` + `src/services/chat/protection/{guard,mergeGuard,restorePreview,restoreRetention,restoreSafeMode,scopeIsolation,deletionContract,verifySnapshot,activeScope,streamCheckpoint}.ts` | `packages/core/src/data-protection/*` | **合并收敛**：纯逻辑策略（保留期、空间判断、恢复准入、删除契约、验证、检查点节奏）统一归 core，**零存储库依赖** |
| `src/services/chat/protection/{idbAdapter,idbBackends,restoreIdb,restoreSnapshot,snapshotCrypto,snapshotKeyManager,tombstoneStore,streamCheckpointWiring}.ts` | `packages/infrastructure/src/backup/{idb-adapter,crypto,key-manager,tombstone,checkpoint-wiring}.ts` | **下沉至 infrastructure**：与 `privateDirBackupAdapter.ts` 实现同一套 `BackupRepository` + `ConsistentSnapshotPort` |
| `src/infrastructure/backup/privateDirBackupAdapter.ts` | `packages/infrastructure/src/backup/private-dir-adapter.ts` | **迁入并补齐认证加密**：接入统一 `BackupCryptoPort`（替代当前纯明文 ZIP），落齐 `FILE-ENGINE-LAYER.md §4.3/4.5` |
| `src/infrastructure/storage/sqlite/{driver,schema,repository,expoSqliteDriver}.ts` | `packages/infrastructure/src/storage/sqlite/*` | **迁入并改造 `file_objects`**：`file_objects` 改为「外部 `ContentAddressedFileStore` 路径 + `sha256` + `byte_length`」，停止把大附件字节直接塞 SQLite BLOB |
| `src/infrastructure/storage/outboxJournal.ts` | `packages/infrastructure/src/storage/outbox/*` | **迁入并接双端**：同时实现 IDB 事务型 Outbox 与 SQLite 事务型 Outbox |
| `src/infrastructure/storage/bridgeMigration/*` + `src/services/chat/storage/migration/{boot,journal,launch,migrator,state,idbPorts}.ts` | `packages/infrastructure/src/migration/*` | **收敛合并**：一套启动决策（boot/state/journal）+ 一套桥接抽取（WebView IDB extractor → staging SQLite + staging files → reconcile → atomic commit） |
| `src/services/chat/db.ts` | 原定名 legacyIdbRepository（未采用）——实际落在 `packages/infrastructure/src/storage/idb/idbSessionRepository.ts`（过渡期保留 `src/services/chat/db.ts` 薄门面） | **分阶段瘦身**：先抽离 `idb` 仓库实现，保留现有 `db.ts` 导出签名保障 Web 零回归 |
| `src/services/platform/{filePortWeb,filePortIdb,secureStoreWeb}.ts` | `packages/infrastructure/src/filesystem/{web,idb}.ts`、原定落点 infrastructure 包 security 下的 web 实现（未建）——Web 安全存储实际仍在 `src/services/platform/secureStoreWeb.ts` | **迁入 Web 端隔离入口** |
| `src/infrastructure/platform/native/{filePortNative,secureStoreNative}.ts` | `packages/infrastructure/src/filesystem/native.ts`、`packages/infrastructure/src/security/native.ts` | **迁入 Native 端隔离入口**；抽离 `expo-file-system` / `expo-secure-store` 声明为 optional peerDependencies |
| `src/infrastructure/attachments/{attachmentRepository,externalImportPort,parsers/*}` | 原定落点 infrastructure 包 storage/sqlite 下的附件仓储（未建）——实际仍在 `src/infrastructure/attachments/attachmentRepository.ts`、`packages/infrastructure/src/parsers/*`、`packages/infrastructure/src/filesystem/external-import.ts`（实际文件名用连字符） | **按职责拆清**：仓储归 `storage/sqlite`，解析器归 `parsers/`，外部文件导入归 `filesystem/` |
| `src/services/chat/history/{zipReader,zipWriter,encryptedArchive,encryptedArchiveWebCrypto,urlImport}.ts` | `packages/infrastructure/src/archive/{zip,encrypted-archive,url-import}.ts` | **下沉基础设施**：统一 ZIP（含 Zip Slip / 炸弹防护）与加密归档编解码，供 Web 与 Mobile 共享 |
| `src/services/platform/{filePortFake,secureStoreFake}.ts`、`src/infrastructure/storage/sqlite/memoryDriver.ts`、`src/infrastructure/platform/*Fake.ts` | `packages/testing/src/fakes/*` | **彻底剥离出生产代码树**（解决病灶 4） |
| `src/services/attachments.ts`、`src/services/exportText.ts` | 保留在 Web 应用层（瘦身为调用 `@jingluo/core/assets` + `@jingluo/infrastructure/filesystem/web` 的 UI Store 胶水） | **去重瘦身**：移除重复校验与上传分类逻辑 |
| `src/infrastructure/platform/dataProtectionPort*.ts` | 合并入 原定落点 contracts 包的 backup 契约（未建）——实际契约在 `packages/core/src/data-protection/backup.ts` + `packages/core/src/data-protection/` | **合并去重**：消灭与 F15 `data-protection` 重叠的第二套快照确认票据编排 |

---

## 三、核心契约与端口接口设计（`@jingluo/contracts`）

围绕 `FILE-ENGINE-LAYER.md` 的硬约束（单一权威、原件先 durable 写入再提交引用、staging + journal、content-addressed 去重、跨端零 `Blob` 泄漏），将当前零散的 10+ 份接口收敛为 **6 组正交核心端口**：

### 3.1 基础文件原语与内容寻址原件仓（`@jingluo/contracts/files`）

保留现有已验证的 `FilePort`（`normalizeLogicalPath` 路径安全不变量极好，直接复用），向上补齐**原子发布、流式分块、磁盘空间探测与内容寻址原件仓**：

```ts
// packages/contracts/src/files.ts
export interface FilePort {
  readBytes(path: string): Promise<Uint8Array>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  exists(path: string): Promise<boolean>
  remove(path: string): Promise<void>
  list(prefix?: string): Promise<string[]>
}

/** 大文件/原生/备份必备扩展能力（由具体平台 adapter 提供，不支持时显式报 CapabilityBlocked） */
export interface DurableFilePort extends FilePort {
  /** 写临时文件 -> flush/fsync -> 原子重命名覆盖目标（失败不留半文件） */
  writeAtomic(targetPath: string, bytes: Uint8Array): Promise<void>
  renameAtomic(fromPath: string, toPath: string): Promise<void>
  /** 流式分块复制，避免 100MB 附件整块进 JS 堆（对齐 filePortNative DEFAULT_COPY_CHUNK_BYTES） */
  copyStream(fromPath: string, toPath: string, onProgress?: (written: number) => void): Promise<{ byteLength: number; sha256: string }>
  stat(path: string): Promise<{ byteLength: number; mtimeMs: number } | null>
  /** 无法确认时必须返回 null，严禁编造数字（对齐 data-protection.tsx:45） */
  availableDiskBytes(): Promise<number | null>
}

/** 内容寻址原件仓（Content-Addressed Object Store）—— L1 文件侧唯一写入口 */
export interface ContentAddressedStorePort {
  /**
   * 写入流程（强制）：写 staging/<txId>/<tmp> -> 边写边算 sha256 -> flush -> 原子 rename 到
   * objects/<scopeHash>/<sha256[0..2]>/<sha256> -> 回读校验。
   * 跨账号严格按 scopeHash 物理目录隔离，杜绝跨账号去重泄露（FILE-ENGINE-LAYER §4.4）。
   */
  putObject(scopeId: string, source: Uint8Array | { logicalPath: string }): Promise<StoredObjectReceipt>
  getObjectBytes(scopeId: string, sha256: string): Promise<Uint8Array | undefined>
  verifyObject(scopeId: string, sha256: string, expectedBytes: number): Promise<'ok' | 'missing' | 'hash-mismatch'>
  /** 仅允许在确认「主库引用数=0 且 无任何未过期备份 manifest 依赖」后由 GC 调用 */
  sweepUnreferenced(scopeId: string, activeSha256Set: ReadonlySet<string>): Promise<{ removed: number; freedBytes: number }>
}

export interface StoredObjectReceipt {
  readonly sha256: string
  readonly byteLength: number
  readonly storagePath: string
}
```

### 3.2 统一事务与仓储契约（`@jingluo/contracts/storage`）

解决当前 `SessionRepositoryWithFiles` 泄漏浏览器 `Blob`、且跨表/跨文件无统一事务边界的问题：

```ts
// packages/contracts/src/storage.ts
/** 跨端二进制载体：严禁出现 DOM Blob，Web 适配器在边缘完成 Blob <-> Uint8Array 转换 */
export interface StoredFileObjectRef {
  readonly attachmentId: string
  readonly sha256: string
  readonly byteLength: number
  readonly mimeType: string
  readonly storagePath: string // 逻辑路径，由 ContentAddressedStorePort 持有
}

export interface UnitOfWork {
  /** 保证 SQLite 单事务 / IDB 单事务；内部任何失败整笔回滚 */
  runInTransaction<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T>
}

export interface StorageTx {
  readonly sessions: SessionTxStore
  readonly attachments: AttachmentTxStore
  readonly outbox: OutboxTxStore // 强制同事务写入 L2 journal/outbox（DS01 / B02）
}

/**
 * 跨资源一致性写入规则（DB + File）：
 *   Step 1: ContentAddressedStorePort.putObject() 先 durable 落盘并校验 sha256（位于 DB 事务外）
 *   Step 2: UnitOfWork.runInTransaction() 写入 sessions + attachment_meta + message_attachments + file_objects(仅存 path+sha256) + outbox
 *   Step 3: 若 Step 2 失败，Step 1 的未引用对象由下次 GC 清理，主库绝不产生悬空引用；
 *           若 Step 2 成功，原件必已 durable 落盘（FILE-ENGINE-LAYER §4.1/4.2）。
 */
```

### 3.3 附件解析与缓存端口（`@jingluo/contracts/attachments`）

直接继承现有 `src/features/attachments/parserPort.ts` 优秀的 fail-closed 设计（5 类机器码 `encrypted | corrupt | unsupported | too-large | no-capability`，绝不返回空正文伪装成功），将其迁入 `@jingluo/contracts/attachments` 并解除对 `src/services/limits.ts` 的反向依赖：
- `DocumentParserPort.parse(input, signal)`（支持 `Cancellation` 分批取消）
- `ParserCachePort`（缓存键 = `(sha256, parserVersion)`，对应 `attachment_texts` 表，属 B 类可重建数据）
- `AttachmentRefPort`（查询跨会话/跨消息分支引用计数，确保删父/子分支时不误删共享原件）

### 3.4 统一备份、快照与恢复端口（`@jingluo/contracts/backup`）

将当前分裂的 `src/services/chat/protection/idbAdapter.ts`、`src/infrastructure/backup/privateDirBackupAdapter.ts`、`src/infrastructure/platform/dataProtectionPort.ts` 与 `src/features/data-protection/types.ts` 收敛为同一套协议：

- `ConsistentSnapshotPort.capture(scope, operation)`：产生只读一致快照（SQLite 走一致读事务/backup API，严禁拷贝正在写入的 `.db` 忽略 WAL/SHM；IDB 走单只读事务）。
- `BackupCryptoPort`：认证加密（AES-GCM / 经审查方案 + 随机唯一 nonce + KDF 参数版本登记），同时覆盖设备内快照加密与用户主动导出可移植归档（口令派发，严禁依赖设备绑定密钥）。
- `BackupRepositoryPort`：`putStaging` → `verifyClosure`（全量对象 sha256 + manifest 认证 + 读回校验）→ `commitAtomic`（唯一标记 `COMMITTED` 出口）→ `list` → `prune`（严守 DS04 永不删最后一个有效点及受保护升级前点）。
- `RecoveryPort`：`inspect` → `plan`（生成一次性确认票据 + 冲突/影响预览）→ `restoreToStaging` → `validate`（全量对象哈希与 tombstone 删除契约校验）→ `activate`（操作前强制先做 `pre-restore` 快照，再原子切换）。

### 3.5 原地升级与迁移端口（`@jingluo/contracts/migration`）

收敛 `src/services/chat/storage/migration/ports.ts` 与 `src/infrastructure/storage/bridgeMigration/ports.ts`：
- 统一 `Clock`、`IdSource`、`HashFn`、`MigrationJournalPort`、`LegacySourcePort`（覆盖 IDB v12–v15 桥接抽取）、`StagingTargetPort`、`ReconcilePort`。
- 明确「只读保留旧库 + staging 写入 + 100% 对账 + 原子切换 + 断点续传」五步接口。

### 3.6 安全凭证与归档编解码端口（`@jingluo/contracts/security` & `./history`）

- `SecureStorePort`：明确 S 类数据隔离边界，绝对不接入 `BackupRepositoryPort` 与 `ArchiveCodecPort`。
- `ArchiveCodecPort`（ZIP + 加密封装）：统一内置防 Zip Slip、压缩比/条目数/总解压字节炸弹熔断、同名条目拒绝、清单首位校验，由 `@jingluo/infrastructure/archive` 实现，Web 与 Mobile 共用同一套防线。

---

## 四、分阶段详细实施路线（具体怎么做）

坚持 **6 个最小纵向切片**，每个 Phase 独立提交、独立验收、独立回滚点；**Web 端 `pnpm build` / `build-apk.sh` 在任意一个提交上都必须可构建且零回归**。

### Phase 0：基线冻结与工具链准备（不改业务逻辑）

- **目标**：建立可对比基线，补齐工作区装包环境，修复已知外围小问题。
- **具体操作**：
  1. 在 `pkpm:~/jingluo-core` 执行 `pnpm install --frozen-lockfile`，确认 Web 构建基线：`pnpm build`、`pnpm run check:legacy`、`pnpm run check:bundle-target`、`pnpm run type`、`pnpm test`。
  2. 记录当前基线指标到 `docs/architecture/decouple-baseline.json`（受管文件数、`apps/mobile` 跨进 `src/` 的相对 import 总数、现有测试通过数、`dist/` 产物体积）。
  3. 同步更新 `tests/unit/w8-19-hygiene.test.mjs` 和 `scripts/check-repo-hygiene.mjs` 里对已删 `docs/repro`、`tests/adversarial` 的旧豁免项，使门禁回归全绿。
- **回滚点**：git tag `pre-decouple-p0`。

### Phase 1：建立轻量级 Monorepo 包骨架与 `@jingluo/contracts`

- **目标**：让 pnpm workspace 真正接管共享包，把全部文件/存储/备份/迁移契约抽到 `@jingluo/contracts`，**旧路径保留 re-export 兼容层**。
- **具体改动清单**：
  1. 新建 4 个 workspace 包目录与 `package.json`（均 `"type": "module"`, `"private": true`，显式 `"exports"` 字段禁止深层路径导入）：
     - `packages/contracts/package.json` (`@jingluo/contracts`)
     - `packages/core/package.json` (`@jingluo/core`)
     - `packages/infrastructure/package.json` (`@jingluo/infrastructure`)
     - `packages/testing/package.json` (`@jingluo/testing`)
     - 顺手给 `packages/design-tokens/` 补上 `package.json` (`@jingluo/design-tokens`)，消灭深相对路径 `../../../../../packages/design-tokens/...`。
  2. 根目录 `package.json` 与 `apps/mobile/package.json` 通过 `"workspace:*"` 声明对 `@jingluo/contracts`、`@jingluo/core`、`@jingluo/infrastructure` 的依赖（`@jingluo/testing` 仅写进 `devDependencies`）。
  3. 同步改造配置文件：
     - `pnpm-workspace.yaml`：保持 `apps/*`、`packages/*`（自然命中新增 4 包）。
     - `rspack.config.ts`：确认 TS/JS loader 包含 `packages/{contracts,core,infrastructure}/src` 的编译规则，且通过 alias/exports 正确解析 NodeNext `.js` 后缀。
     - `apps/mobile/metro.config.js`：启用 `config.resolver.unstable_enablePackageExports = true`（或校验 Expo SDK 58 默认开启的 package exports 解析），让 Metro 严格按 `package.json` `exports` 解析 workspace 包。
     - `tsconfig.json` & `apps/mobile/tsconfig.json`：移除 `apps/mobile/tsconfig.json` 中指向 `../../packages/ui-native/src` 的临时 `paths` 补丁，逐步迁移到标准 workspace 包解析。
  4. 迁移以下契约文件进入 `packages/contracts/src/`：
     - `files.ts`（含 `FilePort`、`DurableFilePort`、`ContentAddressedStorePort`、`normalizeLogicalPath`、`FilePortError`）
     - `security.ts`（`SecureStorePort`）
     - `storage.ts`（无 `Blob` 版本的 `SessionRepository`、`StoredFileObjectRef`、`UnitOfWork`、`RepositoryCapabilities`）
     - `attachments.ts`（`AttachmentMeta`、`AttachmentPorts`、`DocumentParserPort`、`ParserCachePort`、`AttachmentParseError`）
     - `backup.ts`（统一 `HashFn`、`SnapshotManifest`、`ConsistentSnapshotPort`、`BackupRepositoryPort`、`RecoveryPort`、`BackupCryptoPort`）
     - `migration.ts`（统一 `Clock`、`IdSource`、`MigrationJournalPort`、`LegacySourcePort`、`StagingPort`）
     - `limits.ts` & `uploadExts.ts`（唯一真源）
  5. **零破坏过渡手法**：旧路径（如 `src/services/platform/filePort.ts`、`src/services/chat/protection/types.ts`）改为一行 `export * from '@jingluo/contracts/...'`，确保旧代码和测试无需一次性大改即可全绿。
- **验收命令**：`pnpm install && pnpm run type && pnpm --filter @jingluo/mobile typecheck && pnpm build && pnpm test`。
- **回滚点**：独立 commit + tag `decouple-p1-contracts`。

### Phase 2：文件原件、内容寻址仓与附件解析域解耦

- **目标**：把「文件读写 + 原件落盘 + 解析器 + 附件引用计数」完整解耦到 `@jingluo/core/assets` 与 `@jingluo/infrastructure/{filesystem,parsers}`，并**根治 SQLite `file_objects` 存大 BLOB 的隐患**。
- **具体操作**：
  1. **基础设施下沉 (`packages/infrastructure/src/filesystem/`)**：
     - 迁入 `filePortWeb.ts` + `filePortIdb.ts` → `./filesystem/web.ts`（对外导出 `createWebFilePort`、`createIdbByteStore`）。
     - 迁入 `filePortNative.ts` → `./filesystem/native.ts`（全仓唯一 import `expo-file-system` 之处，补齐 `writeAtomic`/`renameAtomic`/`copyStream`/`availableDiskBytes`）。
     - 新增 `./filesystem/content-store.ts`：实现 `ContentAddressedStorePort`，严格执行：
       `staging/<scopeHash>/<txId>.tmp` → 流式写入 + SHA-256 → flush → `renameAtomic` 到 `objects/<scopeHash>/<h0..1>/<sha256>` → 大小/哈希核对。
     - 迁入 `src/infrastructure/attachments/externalImportPort.ts` → `./filesystem/external-import.ts`。
  2. **解析器下沉 (`packages/infrastructure/src/parsers/`)**：
     - 迁入 `src/infrastructure/attachments/parsers/{index,txt,docx,pdf}.ts`，全部只依赖 `@jingluo/contracts/attachments` + `fflate`，保持 fail-closed 契约（PDF 在无实现时显式抛 `no-capability`）。
  3. **业务域迁入 (`packages/core/src/assets/`)**：
     - 迁入 `src/features/attachments/*`（`add`, `parse`, `upload`, `resolve`, `release`, `refCounts`, `contextBuilder`, `providerCapabilityGate`）。
     - 解除对 `src/services/*` 的全部反向依赖，改为仅依赖 `@jingluo/contracts/{attachments,files,limits}`。
  4. **Mobile 页面越界摘除**：
     - 修改 `apps/mobile/app/(main)/data-protection.tsx:19`：禁止直接 import `filePortNative.ts`；改为从 `ShellRuntime` 注入的 `diskSpacePort.availableDiskBytes()` 读取。
  5. **Web 侧薄适配**：
     - `src/services/attachments.ts` 瘦身，复用 `@jingluo/contracts/uploadExts`、`@jingluo/contracts/limits` 与 `@jingluo/core/assets` 的校验逻辑，保留 Zustand UI 状态壳。
  6. **Fake 迁入测试包**：
     - `filePortFake.ts` 迁入 `packages/testing/src/fakes/file-port.ts`；生产 barrel 彻底清零 Fake 导出。
- **验收命令**：
  - `pnpm test -- --only p3d-file-port-contract`
  - `pnpm test -- --only w13-04-parsers && pnpm test -- --only w13-04-attachment-gate && pnpm test -- --only w16-attachment-orphan-cleanup`
  - 新增 `ContentAddressedStorePort` 单元测试（含跨账号隔离、写中途强杀不留脏对象、损坏回读检出）。
- **回滚点**：tag `decouple-p2-filesystem-assets`。

### Phase 3：结构化存储（SQLite / IDB Repository）与 Outbox L2 解耦

- **目标**：把 SQLite 仓储、IDB 仓储、附件仓储、Outbox/Journal 全部收口到 `@jingluo/infrastructure/storage/*`，实现 `file_objects` 路径化（告别 SQLite 大 BLOB），并在双端打通同事务 L2 Outbox。
- **具体操作**：
  1. **SQLite Schema v2 演进 (原定迁入 infrastructure 包 storage/sqlite（未迁）——schema 实际仍在 `src/infrastructure/storage/sqlite/schema.ts`)**：
     - 按 `FILE-ENGINE-LAYER.md §2.1` 演进纪律：`file_objects` 表版本 `1 -> 2`，新增 `storage_path TEXT` 列与迁移脚本（不直接删旧 `bytes` 列，先增列 + 回填导出到 `ContentAddressedStorePort` + 校验哈希一致 + 独立清理，旧列保留至过渡窗口结束）。
     - 新增 `stream_outbox` 表（或统一 `outbox_journal` 表），确保流式检查点与主消息写入在同一 SQLite 事务提交（满足 DS01 / B02）。
     - 未知更高 `schema_version` 继续严格 fail-closed 抛 `UnsupportedSchemaVersionError`。
  2. **仓储迁入与解耦 (`packages/infrastructure/src/storage/sqlite/`)**：
     - 迁入 `driver.ts`、`schema.ts`、`repository.ts`、`expoSqliteDriver.ts` 与 `attachmentRepository.ts`。
     - 将 `repository.ts` 中的 `Blob` 依赖替换为 `@jingluo/contracts/storage` 的 `StoredFileObjectRef` + 注入 `ContentAddressedStorePort`；`saveSession` 严格执行「Step 1 原件先 durable 写入 → Step 2 SQLite 事务提交引用 + Outbox」。
     - 将 `memoryDriver.ts` 移至 原定移入 testing 包 fakes 下的 sqlite 内存驱动（未建）——内存驱动实际落在 `packages/infrastructure/src/storage/sqlite/memoryDriver.ts`；`@jingluo/infrastructure/storage/sqlite` 仅导出真实 driver/schema/repository，不导出 memoryDriver。
  3. **Web IDB 适配层 (`packages/infrastructure/src/storage/idb/`)**：
     - 将 `src/services/chat/db.ts` 拆为两层：核心 IDB 事务实现迁入 `packages/infrastructure/src/storage/idb/idbSessionRepository.ts`（实现与 SQLite 完全一致的 `@jingluo/contracts/storage` 契约，在边缘做 `Blob <-> Uint8Array` 转换）；原 `src/services/chat/db.ts` 保留为兼容门面，不破坏 `src/services/chat/store.ts` 及现有 10 处调用方。
  4. **Outbox/Journal 双端统一 (`packages/infrastructure/src/storage/outbox/`)**：
     - 迁入 `src/infrastructure/storage/outboxJournal.ts`，抽象 `OutboxStore` 的 IDB 与 SQLite 两套实现；将 Mobile 侧流式运行器接入 L2 检查点（1 秒或 4 KiB 先到者触发）。
  5. **Mobile 装配层更新**：
     - `apps/mobile/src/shell/adapters/{sql,sessionStore,attachmentDeps,productionAssembly}.ts` 全部改从 `@jingluo/infrastructure/storage/sqlite` 与 `@jingluo/contracts/storage` 导入，消除 `../../../../../src/...`。
- **验收命令**：
  - `pnpm test -- --only contract-c10-tri-storage-parity`（IDB / SQLite / Memory 三端仓储同套件 100% 行为一致）
  - `pnpm test -- --only p3a-idb-repository-contract && pnpm test -- --only w11-01-expo-sqlite-driver && pnpm test -- --only w5-storage-wiring`
  - `pnpm build && pnpm run check:legacy`
- **回滚点**：tag `decouple-p3-storage-outbox`。

### Phase 4：备份、恢复、归档与桥接迁移收敛

- **目标**：消灭 Web/Mobile 两套分裂的备份/归档/迁移实现，补齐 `privateDirBackupAdapter` 的认证加密与删除契约校验，落地 Capacitor→Expo 桥接迁移唯一链路。
- **具体操作**：
  1. **数据保护业务策略迁入 (`packages/core/src/data-protection/`)**：
     - 合并 `src/features/data-protection/*` 与 `src/services/chat/protection/` 下的纯策略文件（`guard`、`mergeGuard`、`restorePreview`、`restoreRetention`、`restoreSafeMode`、`scopeIsolation`、`deletionContract`、`verifySnapshot`、`activeScope`、`streamCheckpoint`）。
     - 删除与 F15 重叠的 `src/infrastructure/platform/dataProtectionPortCore.ts` 的第二套编排，由 `@jingluo/core/data-protection` 统一发行一次性恢复确认票据。
  2. **归档业务与编解码分离**：
     - `packages/core/src/history/*`：合并 `src/features/history/*` 与 `src/services/chat/history/{format,schema,mergeSessions,importLimit,paths,toArchive,toLocal}.ts`。
     - `packages/infrastructure/src/archive/*`：迁入 `zipReader`、`zipWriter`、`encryptedArchive`、`encryptedArchiveWebCrypto`、`urlImport`，统一对 Zip Slip、压缩炸弹、超限、同名条目、清单首位的防线。
  3. **备份基础设施统一 (`packages/infrastructure/src/backup/`)**：
     - 迁入 `privateDirBackupAdapter.ts`、`idbAdapter.ts`、`idbBackends.ts`、`restoreIdb.ts`、`snapshotCrypto.ts`、`snapshotKeyManager.ts`、`tombstoneStore.ts`。
     - **关键补齐**：给 `privateDirBackupAdapter.ts` 接入 `BackupCryptoPort`（认证加密 manifest + 对象，不再裸存明文 ZIP）和 `tombstoneStore`（永久删除/注销记录在恢复时防复活，满足 DS07 / B12）；在 `commit` 前执行「写回读检验 + 全量对象闭包校验」（满足 DS05 / B05 / B06）。
     - 严守 `FILE-ENGINE-LAYER.md §10`：**绝不创建空的 `RemoteBackup` 实现**，仅保持端口可替换。
  4. **迁移引擎收敛 (`packages/infrastructure/src/migration/`)**：
     - 合并 `src/services/chat/storage/migration/*` 与 `src/infrastructure/storage/bridgeMigration/*`：
       - `boot/`（启动决策 + 安全模式判定）
       - `bridge/`（WebView IDB v12–v15 抽取 → staging SQLite + staging 附件目录 → 100% 哈希与树结构对账 → 原子切换 → 只读保留旧库）
     - 确保 `apps/mobile/src/shell/composeRoot.ts` 与 `featureWiring.ts` 统一走 `@jingluo/infrastructure/migration`。
  5. **清理 Mobile Presentation 越界**：
     - 修改 `apps/mobile/src/presentation/data-protection/protectionRuntime.ts` 与 `apps/mobile/src/presentation/settings/dataManagementRuntime.ts`：不再直接 import `privateDirBackupAdapter.js` 或 `features/history/inspect.js`，只通过注入的 `@jingluo/core/data-protection` & `@jingluo/core/history` 用例端口调用。
- **验收命令**：
  - `pnpm run test:backup && pnpm run test:recovery && pnpm run test:migration`
  - `pnpm test -- --only w11-02-webview-idb-extractor && pnpm test -- --only w13-01-bridge-v15`
  - `pnpm test -- --only domain05-archive-reject-matrix && pnpm test -- --only p3g-encrypted-archive`
- **回滚点**：tag `decouple-p4-backup-archive-migration`。

### Phase 5：剥离测试替身、收口根 `src/` 过渡壳与相对路径清零

- **目标**：消灭所有过渡期 re-export 残留、彻底隔离生产与测试代码、封堵 `apps/mobile` 跨仓库根的非法相对路径。
- **具体操作**：
  1. 清理 `apps/mobile/app/_layout.tsx:35-39` 中静态导入的 5 个 `createFake*Port`：未就绪的原生能力应显式返回 `capabilityBlocked('not-implemented', ...)`（符合 `FILE-ENGINE-LAYER.md §3.3`「禁止随意返回假成功」），绝不用测试 Fake 充当生产默认实现。
  2. 将 `src/infrastructure/platform/*Fake.ts`、`src/services/platform/*Fake.ts` 全部迁入 `packages/testing/src/fakes/`，并从 `src/infrastructure/platform/index.ts` 移除 Fake 导出（根治 tree-shaking 泄漏风险）。
  3. 扫描并清零 `apps/mobile` 中所有指向文件/存储/备份/附件/归档/迁移的 `../../../src/*` 相对路径，全部替换为 `@jingluo/contracts/*`、`@jingluo/core/*`、`@jingluo/infrastructure/*`。
  4. 清理 Phase 1–4 留下的旧路径转发文件（确认零外部引用后删除；Web `src/services/chat/db.ts` 仅保留面向 `store.ts` 的最小适配门面，待未来 `src/` 迁入 `apps/web` 时一并退场）。
  5. 更新 `AGENTS.md` 与各包 `README.md`（写清 owner、公开 API、数据归属、依赖白名单、测试映射，满足 D08）。
- **验收命令**：全套静态门禁 + 全量单测 + 回归 + 集成 + Web 构建 + APK 构建。
- **回滚点**：tag `decouple-p5-clean-cutover`。

---

## 五、架构门禁与 AI 防回退机制

Monorepo 在高频 AI 编程下最大的风险是**AI 为了省事写一条 `../../../../packages/infrastructure/.../internal.ts` 或把逻辑塞进 `contracts`**。必须把现有门禁升级为**覆盖全 workspace 的硬拦截**：

### 5.1 物理封装：利用 `package.json` `exports` 锁死内部文件

每个 workspace 包只暴露白名单子路径，**不写通配符 `"./*"`**：

```json
{
  "name": "@jingluo/infrastructure",
  "private": true,
  "type": "module",
  "exports": {
    "./storage/sqlite": "./src/storage/sqlite/index.ts",
    "./storage/idb": "./src/storage/idb/index.ts",
    "./storage/outbox": "./src/storage/outbox/index.ts",
    "./filesystem/web": "./src/filesystem/web.ts",
    "./filesystem/native": "./src/filesystem/native.ts",
    "./filesystem/content-store": "./src/filesystem/content-store.ts",
    "./backup/private-dir": "./src/backup/private-dir-adapter.ts",
    "./backup/idb": "./src/backup/idb-adapter.ts",
    "./backup/crypto": "./src/backup/crypto.ts",
    "./parsers": "./src/parsers/index.ts",
    "./archive": "./src/archive/index.ts",
    "./migration": "./src/migration/index.ts",
    "./security/web": "./src/security/web.ts",
    "./security/native": "./src/security/native.ts"
  }
}
```

在 NodeNext + `metro.config.js` 启用 Package Exports 后，任何深层导入 `@jingluo/infrastructure/src/storage/sqlite/repository.js` 在编译期和打包期都会直接报错。

### 5.2 升级现有 `check-architecture.mjs` 与 `check-module-boundaries.mjs`

当前两个脚本都是零依赖纯 Node，维护成本极低，只需将扫描范围从 `src` 扩展至全 Monorepo（`apps/**`、`packages/**`、`src/**`），新增 **6 条硬规则**（全部 `ALLOW_MAX = 0`）：

| 新规则 ID | 对齐规范 | 拦截内容 |
|---|---|---|
| `MONO-NO-CROSS-ROOT-REL` | D01 | 禁止 `apps/*` 或 `packages/*` 使用 `..` 跨越自身包根目录去引用另一个包或根 `src/` 的内部文件（必须走 `@jingluo/*` 包名） |
| `MONO-CORE-PURE` | D02 | `packages/core/**` 禁止 import `@jingluo/infrastructure`、`@jingluo/testing`、`react*`、`expo*`、`idb`、`@capacitor/*`、`fflate` 及任何 DOM/非确定性全局 |
| `MONO-CONTRACTS-ZERO` | §2 | `packages/contracts/**` 禁止任何外部依赖与上层包导入，纯 TS 零依赖 |
| `MONO-PRES-NO-INFRA` | D03 | `apps/mobile/app/**`、`apps/mobile/src/presentation/**`、`src/components/**`、`src/app/**` 禁止直接 import `@jingluo/infrastructure/*` 或 `expo-sqlite` / `expo-file-system` / `idb` |
| `MONO-NO-FAKE-IN-PROD` | §6.2 | `apps/**`（不含 `*.test.*`）、`packages/core/**`、`packages/infrastructure/**` 严禁 import `@jingluo/testing` 或 `*Fake*` / `memoryDriver` |
| `MONO-PLATFORM-ISOLATION` | D05 | `expo-file-system` 只允许出现在 `packages/infrastructure/src/filesystem/native.ts`；`expo-sqlite` 只允许出现在 infrastructure 包 storage/sqlite 下的 expoSqliteDriver（门禁 `scripts/check-mono-boundaries.mjs` 已预留该位，文件未建）；真实驱动仍在 `src/infrastructure/storage/sqlite/expoSqliteDriver.ts`；`expo-secure-store` 只允许出现在 `packages/infrastructure/src/security/native.ts`；`idb` 只允许出现在 `packages/infrastructure/src/storage/idb/` 与 `filesystem/idb.ts` |

### 5.3 引入 `dependency-cruiser` 作为独立第二道防线

按用户推荐技术栈，在根 `devDependencies` 引入 `dependency-cruiser`（`.dependency-cruiser.cjs`），增加脚本 `"check:deps": "depcruise --config .dependency-cruiser.cjs packages apps src"`：
- 自动检测 **跨包及模块内所有循环依赖**（含 `import type`、re-export、barrel 间接环，对应 D04）。
- 自动检测 **孤儿模块（orphans）**（防止 AI 迁移时把旧实现忘在原地形成死代码）。
- 强制 **反例门禁（Negative Control）**：在 `tests/gates/` 下为上述每条新规则各建 1 个故意违规的临时 fixture，由 `tests/unit/guard-check-architecture.test.mjs` 验证门禁必须返回 `exit 1`，修复 fixture 后返回 `exit 0`（防止门禁静默失效）。

### 5.4 `AGENTS.md` AI 协作红线补丁

在 `AGENTS.md` 中明文写入 4 条面向 AI 编程的防劣化约束：
1. 新增文件/存储能力前，先在 `@jingluo/contracts` 定义或复用 Port，严禁在 `apps/mobile/src/presentation/` 或 `src/components/` 中写存储读写代码。
2. 严禁把平台实现或业务用例塞进 `@jingluo/contracts`（防止 `contracts` 演变成垃圾桶 `shared`）。
3. 严禁修改 `ALLOW_MAX` 抬高豁免上限；若改动触发边界报错，必须修正依赖方向而非加白名单。
4. 每次涉及文件/存储 schema 或归档格式修改，必须同步跑 `pnpm run check:architecture && pnpm run check:module-boundaries && pnpm run check:deps && pnpm run test:contracts`。

---

## 六、完整验收方案与放行标准（怎么验收）

验收严格按 **5 层漏斗** 执行，每一层必须产出机器可读证据（退出码、JSON 报告、对账清单）；**任何 P0 项缺失证据均视为 BLOCKED（阻塞放行），绝不以"看起来没问题"或"仅跑通 Mock"放行**。

### Layer 1：静态类型、构建与架构门禁验收（全量 0 违例）

| 验收项 | 执行命令 | 强制通过标准 |
|---|---|---|
| 全仓类型检查 | `pnpm run type && pnpm --filter @jingluo/mobile typecheck && pnpm -r run typecheck` | exit 0，0 TS 错误，strict 全开 |
| 架构与包边界门禁 | `pnpm run check:architecture && pnpm run check:module-boundaries && pnpm run check:deps` | exit 0；`ALLOWLIST` 条目数 = 0；负向 fixture 测试全红转绿 |
| 重复实现与卫生门禁 | `pnpm run check:dup-impl && pnpm run check:hygiene && pnpm run check:identity && pnpm run check:endpoints` | exit 0 |
| Web 产物与低内核兼容 | `pnpm build && pnpm run check:legacy && pnpm run check:bundle-target && pnpm run check:matrix` | exit 0；`dist/` 不含 `expo-*` / `*Fake*` 代码（需 grep bundle 验证） |
| Android APK 出包链 | `./build-apk.sh`（debug）+ `pnpm run check:keystore` | 成功出包且 `cap sync android` 无报错 |
| Mobile Metro 打包验证 | `pnpm --filter @jingluo/mobile exec expo export --platform android` | 成功生成 Hermes/JS bundle，无 `Unable to resolve` |

### Layer 2：跨端同套件合同测试验收（Repository + FilePort + Backup）

| 合同套件 | 必须通过的实现矩阵 | 核心断言 |
|---|---|---|
| `SessionRepository` + `AttachmentRepository` 合同 (`contract-c10-tri-storage-parity`) | 1. Web IDB (`@jingluo/infrastructure/storage/idb`)<br>2. Mobile SQLite (`@jingluo/infrastructure/storage/sqlite` on real SQLite / Expo)<br>3. Memory Fake (`@jingluo/testing/fakes`) | 会话/消息树/分支/置顶/未知字段 `payload` 字节级无损往返；跨分支共享附件引用计数准确（删父/子会话不误删仍在引用的原件）；高版本 `schemaVersion` 失败关闭 |
| `FilePort` + `ContentAddressedStorePort` 合同 (`p3d-file-port-contract` 升级版) | 1. Web IDB ByteStore<br>2. Native Expo FileSystem (`filePortNative`)<br>3. Memory Fake | 非法路径（绝对路径、`..`、`//`、`\`、`:`、NUL、超长）全部抛 `invalid_path`；写入先 staging 再原子 rename；跨账号 `scopeId` 物理隔离；损坏文件回读检出 `hash-mismatch` |
| `DocumentParserPort` 合同 (`w13-04-parsers`) | `txt` / `docx` / `pdf` | 缓存键 `(sha256, parserVersion)` 命中准确；加密/损坏/超限/不支持/PDF 无能力严格返回 5 类机器码，**绝不返回空字符串** |
| `BackupRepository` + `RecoveryPort` 合同 | 1. IDB Snapshot Backend<br>2. PrivateDir FilePort Backend | 未 `commit` 代次不可见；破坏 manifest 或任意对象字节必检出认证/哈希失败；一次性确认票据重放被拒 |

### Layer 3：数据安全与故障注入验收（对齐 `FILE-ENGINE-LAYER.md` §8 & DS01–DS10）

在数据库提交、文件发布、快照 commit、导出完成、迁移切换、轮换、恢复切换 7 个边界逐一注入 `kill` / `disk-full` / `corrupt` / `permission-denied`（使用固定种子合成 fixture，不使用真实用户数据）：

| 用例组 | 对应编号 | 必须验证的故障场景与通过断言 |
|---|---|---|
| **持久化与 L2 检查点** | **B01, B02, DS01** | 提交前后杀进程：已确认 A 类事务 RPO=0，未完成事务无半记录，重放无重复；SSE 流式断网/强杀恢复至最近 1s / 4KiB 检查点，不伪造终态 |
| **损坏与并发一致性** | **B03, B04, DS03** | 截断/破坏主库或 WAL：禁止静默清库建空库，自动进入恢复安全模式并保留坏库证据；备份并发写/删/追加附件与分支切换：revision 一致、0 悬空附件 |
| **快照原子性与回退** | **B05, B06, B07, DS04, DS05** | 写快照中途强杀/磁盘满：未完成代次不可用，旧有效点可读，主数据无损；最新快照或增量对象被篡改/丢失：认证失败并回退至合法旧代次；轮换/超配额永不删最后一个有效点与受保护点 |
| **恢复原子性与防复活** | **B08, B11, B12, DS02, DS07** | 恢复前必先落盘并校验 `pre-restore` 快照；恢复中途强杀/并发新写入/重复恢复：journal 可续传、切换原子、不静默覆盖新增内容；永久删除/注销后的 tombstone 在应用内恢复时不可复活 |
| **安全、隔离与恶意输入** | **B13, B14, B21, B22, DS06, DS10** | 错误口令/篡改 manifest/旧密钥轮换：认证失败关闭、合法旧版本可解密；切换账号/游客/越权读取：0 串号、0 跨 scope 泄露、0 扣费/自动上传；恶意归档（`../evil.json` Zip Slip、压缩炸弹、超大文件、同名条目、清单不在首位）：资源熔断拒绝且不触碰主库；全日志/诊断/归档扫描 0 明文密钥/JWT/正文 |
| **跨端主动导出与演进** | **B16, B23, B24, E02, E07, E09, E10, DS09** | 加密归档 iOS↔Android / Web 双向导入干净安装：A 类数据、口令、引用 100% 对账；无归档反例明确不可恢复；同归档重复导入不产生重复会话；未知媒体类型/未知字段无损保留且不崩溃；人为跳过校验或伪造成功报告时，门禁汇总器必须拒绝放行 |

> 注：B15 / B18（远端云备份）按规范明确标注为 `DEFERRED_SCOPE`，不执行、不伪造 PASS。

### Layer 4：原地升级迁移与性能容量验收（真机必测）

1. **Capacitor → Expo 原地升级真机演练（B09, B10）**：
   - 真机安装旧版 Capacitor APK → 写入合成数据（覆盖 IDB **v12–v15** 路径 + 缺原件合法态 + 多分支消息 + 设置/草稿 + 100MB 附件）→ 升级安装新包。
   - **强对账断言**：迁移前后记录数、ID、父子分支树、可用原件 `sha256`、正文、设置语义 **100% 一致**；升级前固定快照真实可恢复且保留 ≥30 天；迁移中途强杀/磁盘不足重试不产生重复数据。
2. **性能与容量门槛（B20 / §10）**：
   - **标准样本**（1,000 条消息、50 万中文字符、100MB 附件）+ **大附件 / 大量小文件** + **10x 样本**实测报告：
     - 迁移耗时主流设备 ≤ 60s（超标必须有真实进度与断点恢复，完整性零妥协）；
     - 本地快照损坏恢复 RTO ≤ 5 分钟；主动加密归档恢复 RTO ≤ 15 分钟；
     - 反复备份/恢复与 20 次进出大对话无 OOM / ANR，记录磁盘峰值与 RSS/PSS；
     - 低磁盘空间实测：只清可重建缓存与过期非依赖备份，不重用户正文，空间不足时安全降级提示。

### Layer 5：最终放行 Checklist（硬门槛）

合并入主干/发布前，必须齐备以下 **6 项机器可读交付物**（任缺一项自动拦截）：
- [ ] `architecture-gate.json`：`check:architecture` + `check:module-boundaries` + `check:deps` 全 0 违例，负向控制全部拦截成功。
- [ ] `contract-parity-report.json`：IDB / SQLite / Memory 仓储与 FilePort / Parser / Backup 合同测试 100% PASS。
- [ ] `data-safety-matrix.json`：B01–B24（除延期项 B15/B18）与 E02/E07/E09/E10 逐项带故障注入点、随机种子、复现命令与前后对账清单。
- [ ] `upgrade-reconcile-report.json`：Android（及 iOS）真机旧包→新包原地升级 100% 对账日志与截屏/hash 证据。
- [ ] `perf-and-bundle-report.json`：Web `dist/` 产物体积与兼容扫描（无 `expo-*`/Fake 泄漏）、100MB 附件迁移与备份恢复耗时/磁盘峰值实测。
- [ ] `doc-and-ownership-check`：`packages/{contracts,core,infrastructure,testing}` 各模块 `README.md` 与 `AGENTS.md` 边界红线同步更新完毕。
