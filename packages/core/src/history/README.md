# F09 history（归档格式 / 导入计划 / 原子提交 / 导出）—— 真源 `@jingluo/core/history`

Phase 4 归档切片：业务归档逻辑从根 `src/` 合并进本包；**ZIP 字节编解码另在
`@jingluo/infrastructure/archive`**（`zipReader` / `zipWriter` / 加密信封），本包只吃「有序条目 + 字节」。

IO 全部走端口：会话读取、原件读取、导入事务、保护点都由装配方提供；本层只做「决定与校验」，
不碰 IndexedDB、不起定时器、不写日志、**不碰网络**。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 归档编解码 | `encodeArchive` / `decodeArchive` / `canonicalJson` / `ARCHIVE_FORMAT_VERSION`(=1) / `MANIFEST_PATH` / `DOCUMENT_PATH` / `ORIGINAL_DIR` / `SUPPORTED_FEATURES` / `originalPathFor` | 固定输出顺序，同一份数据两次编码逐字节相等（A10 固定点）；`decodeArchive` 负责「清单必须在首位」 |
| 检查 | `inspectArchive(entries, limits?)` → `ArchiveInspection` | 先量后判：条目数 / 单条目 / 总量 / 会话数 / 消息数 / 路径字节；畸形与超限**先拒绝再解析** |
| 路径安全 | `assertPathSafe(path, maxPathBytes)` | 拦 Zip Slip：父目录、反斜杠、绝对路径、盘符、控制字符、空段 |
| 计划 | `planImport(inspection, existing, {strategy})` → `ImportPlan` | `replace` / `merge` / `skip` 逐会话逐附件给出 `action` 与可见 `warnings`；**计划阶段不写** |
| 合并 | `mergeSessions(local, incoming)`（对外形状）/ `planMerge` / `resolveConflict`（格式适配层的导入模式判定） | 保留本地消息，只并入归档多出来的分支 |
| 提交 | `commitImport(input, ports, protection)` → `ImportCommitResult` | 一个事务内落会话 + 附件元数据 + 原件，失败整体回滚；**必须经保护点** |
| 保护点 | `createImportProtection(guard)` / `IMPORT_PROTECTION_OPERATION`(='import-overwrite') | 只收**注入的**守卫；组合根在 `src/features/history/protection.ts` |
| 导出 | `exportHistory(ports, {sessionIds?})` → `ExportResult` | 缺原件只写元数据并给 `original-missing` 警告；摘要不符整体失败 |
| 归档格式类型 | `EXPORT_FORMAT_VERSION`(=3) / `Manifest` / `SessionFile` / `ChatMessage` / `Fragment` / `FileEntry` / `ArchiveSessionFile` / `ArchiveExtras` / `ArchiveFragment` … | 本机历史导出产物的 v3 格式定义（实现细节，供 `schema` / `toArchive` / `toLocal` 适配层用） |
| 条目路径 | `INDEX_PATH` / `USER_PATH` / `sessionPath` / `sessionFilesDir` / `parseSessionPath` / `imagePath` | ZIP 条目名约定（与 `@jingluo/infrastructure/archive` 的读写规则一致） |
| 错误/类型 | `HistoryError` / `historyFail` / `isHistoryError`；`ArchiveDocument` / `ArchiveSession` / `ArchiveMessage` / `ArchiveAttachment` / `ArchiveEntry` / `ArchiveStats` / `ArchiveWarning` / `ArchiveLimits` / `DEFAULT_ARCHIVE_LIMITS` / `ImportPlan` / `ImportTransaction` / `ImportCommitPorts` / `ProtectionPort` / `ExportPorts` | `code` 机器可读；`ArchiveWarning` 必须能被界面看到 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **归档文档格式**（版本 / 必需能力 / 路径约定 / 编码顺序） | **本模块**（`archive.ts`） | 唯一所有者；格式升版只能在这里 |
| **ZIP 容器与加密信封**（ZIP32 字段、deflate、AES-GCM 头部） | `@jingluo/infrastructure/archive` | 只消费其条目流；本包不认识 ZIP 字节 |
| 未知非关键字段 | 归档自己（`extras`） | 无损搬运，导出时写回同一层级（C06） |
| 会话树 / 正文 / 分支 | `ExportPorts.readSessions` 与 `ImportTransaction.putSession` | 只按归档文档读写，不持有第二份会话存储 |
| 附件元数据与原件 | `attachments`（`AttachmentMeta` / `putOriginal`） | 只搬运；摘要不符整体失败 |
| 导入写入本身 | 目标库（单一事务，`commit`/`rollback`） | **没有第二写入口**：只有一个 `beginTransaction` 调用点，且只在 `protection.run` 回调内 |
| 「破坏性导入前已有可验证快照」 | 数据保护切片（`ProtectionReceipt.verified`） | 只消费凭据；拿不到就失败关闭（`historyImportUnprotected`） |
| 上限（条目数 / 字节 / 会话数 / 路径长度） | 本模块 `DEFAULT_ARCHIVE_LIMITS` | 唯一所有者，构造归档炸弹前先拒 |

## 依赖白名单

- `@jingluo/contracts/attachments`（`HashFn` 类型；contracts 是零依赖纯契约，本包只取形状）
- 本包内相对路径（`../assets/index.js` 取 `AttachmentMeta` 类型 —— core 包内走相对路径，跨包才用裸包名）
- 禁止：根 `src/**`、`@jingluo/infrastructure/**`、`@jingluo/core/data-protection`（会成环）、
  `react*` / `expo*` / `idb` / `fflate` / DOM 全局 / Node 内置（MONO-CORE-PURE 强制）、任何网络 IO。
  守卫实现由装配方注入（见 `protection.ts`）。

## 测试映射

- `tests/unit/w8-09-feat-assets-history.test.mjs`：A10 / A11 / B21 / C05 / C06 / E10 + 保护点负向对照
  （源码级断言：`packages/core/src/history/commitImport.ts` 只有一个 `beginTransaction` 调用点，
  写入口在 `protection.run` 回调内）。
- `tests/unit/p4a-archive-codec.test.mjs`：编解码下沉后的往返 / Zip Slip / 炸弹双闸 / 同名条目 /
  清单首位 / 加密口令失败关闭。
- `tests/unit/domain05-archive-reject-matrix.test.mjs`、`tests/unit/archive-fixture-roundtrip.test.mjs`：
  既有归档导入矩阵，迁移后仍须全绿。
