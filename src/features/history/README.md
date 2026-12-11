# F09 history（归档格式 / 导入计划 / 原子提交 / 导出）

逻辑模块：目录 + 公开 `index.ts`。IO 全部走端口：会话读取、原件读取、导入事务、保护点都由装配方提供；
本层只做「决定与校验」，不碰 IndexedDB、不起定时器、不写日志。

本层的**往返单位是自己定义的归档文档**（会话树 + 附件元数据 + 原件条目），不是数据库行的直拷。

## owner（负责人）

W8-09。改动必须同步 `tests/unit/w8-09-feat-assets-history.test.mjs`（A10/A11/B21/C05/C06/E10 + 保护点负向对照）。

## 公开 API（唯一入口 `index.ts`）

| 用例 | 入口 | 说明 |
|---|---|---|
| 归档编解码 | `encodeArchive` / `decodeArchive` / `canonicalJson` / `ARCHIVE_FORMAT_VERSION`(=1) / `MANIFEST_PATH` / `DOCUMENT_PATH` / `ORIGINAL_DIR` / `SUPPORTED_FEATURES` / `originalPathFor` | 固定输出顺序，同一份数据两次编码逐字节相等（A10 固定点） |
| 检查 | `inspectArchive(entries, limits?)` → `ArchiveInspection` | 先量后判：条目数 / 单条目 / 总量 / 会话数 / 消息数 / 路径字节；畸形与超限**先拒绝再解析** |
| 路径安全 | `assertPathSafe(path, maxPathBytes)` | 拦 Zip Slip：父目录、反斜杠、绝对路径、盘符、控制字符、空段 |
| 计划 | `planImport(inspection, {strategy, existing, ...})` → `ImportPlan` | `replace` / `merge` / `skip` 逐会话逐附件给出 `action` 与可见 `warnings`；**计划阶段不写** |
| 合并 | `mergeSessions(local, incoming)` | 保留本地消息，只并入归档多出来的分支 |
| 提交 | `commitImport(input, ports, protection)` → `ImportCommitResult` | 一个事务内落会话 + 附件元数据 + 原件，失败整体回滚；**必须经保护点** |
| 保护点 | `createImportProtection(overrides?)` / `IMPORT_PROTECTION_OPERATION`(='import-overwrite') | 接 `services/chat/protection/guard.ts`：捕获 → 对账 → 提交快照 → 才发凭据 |
| 导出 | `exportHistory(ports, {sessionIds?})` → `ExportResult` | 缺原件只写元数据并给 `original-missing` 警告；摘要不符整体失败（不导出一份「看起来备好了」的坏备份） |
| 错误/类型 | `HistoryError` / `historyFail` / `isHistoryError`；`ArchiveDocument` / `ArchiveSession` / `ArchiveMessage` / `ArchiveAttachment` / `ArchiveEntry` / `ArchiveStats` / `ArchiveWarning` / `ArchiveLimits` / `DEFAULT_ARCHIVE_LIMITS` / `ImportPlan` / `ImportSessionAction` / `ImportAttachmentAction` / `ImportTransaction` / `ImportCommitPorts` / `ProtectionPort` / `ExportPorts` | `code` 机器可读；`ArchiveWarning` 必须能被界面看到 |

## 数据归属

| 事实 | 归属 | 本模块的角色 |
|---|---|---|
| **归档文档格式**（版本 / 必需能力 / 路径约定 / 编码顺序） | **本模块**（`archive.ts` 的常量与 `encodeArchive`/`decodeArchive`） | 唯一所有者；格式升版只能在这里 |
| **未知非关键字段**（对象上多出来的键） | 归档自己（存进 `extras`） | 无损搬运，导出时写回同一层级（C06） |
| 会话树 / 消息正文 / 分支（`parentId`） | `sessions` / `messages`（经 `ExportPorts.readSessions` 与 `ImportTransaction.putSession`） | 只按归档文档读写，不持有第二份会话存储 |
| 附件元数据与原件 | `attachments`（`AttachmentMeta` 与 `ImportTransaction.putOriginal`） | 只搬运；摘要核对不符就整体失败 |
| 导入写入本身 | 目标库（`ImportTransaction`：单一事务，`commit`/`rollback`） | **没有第二写入口**：`commitImport` 里只有一个 `beginTransaction` 调用点，且写操作只在 `protection.run` 回调内 |
| 「破坏性导入前已有可验证快照」 | `services/chat/protection/guard.ts`（`ProtectionReceipt.verified`） | 只消费凭据；拿不到凭据就失败关闭（`historyImportUnprotected`） |
| 上限（条目数 / 字节 / 会话数 / 路径长度） | 本模块 `DEFAULT_ARCHIVE_LIMITS`（与现有导入上限同口径） | 唯一所有者，构造归档炸弹前先拒 |

## 依赖白名单

- `../../services/chat/protection/types.ts`（`HashFn`）
- `../../services/chat/protection/guard.ts`（`createHistoryCommitGuard` / `GuardOverrides`，只在 `protection.ts`）
- `../attachments/index.ts`（**跨 feature 只走公开入口**，取 `AttachmentMeta` 类型；已在 `types.ts` 头部 `// mod-deps: features/attachments` 声明）
- 本目录内文件

禁止：`services/chat/db.ts`、`store.ts`、`idb`、`@capacitor/*`、`src/app/**`、`attachments` 的深层路径、
任何绕过保护点的写库路径（有源码级断言：写入口必须在 `protection.run` 回调内）。

## 测试映射

`tests/unit/w8-09-feat-assets-history.test.mjs`：

- A10：多分支 + 附件的归档「导入 → 导出 → 再导入」，id / 树 / 正文 / 原件哈希一致；
- A11/B21 Zip Slip 与超限：越界路径一律拒绝；畸形归档先限资源再拒，目标库一个字节都不写；
- C05 未知关键格式（更高版本 / 不认识的必需能力）→ 拒绝恢复，原件不动；
- C06 未知非关键字段：会话 / 消息 / 附件级与文档级未知键往返无损，再编码逐字节相同；
- 负向对照：摘掉保护点 → 导入被拒且事务不开始；快照对不上（guard 不放行）→ 同样被拒；
- 结构断言：`commitImport` 的写入口只在 `protection.run` 回调内，且只有一个 `beginTransaction` 调用点；
- 事务原子性：写入中途失败 → 回滚，库保持导入前状态；
- 冲突口径：同 id 但摘要不同的原件在计划阶段就拒绝（不静默覆盖）；merge 保留本地消息只并入新分支。
