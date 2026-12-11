/**
 * `@jingluo/infrastructure/storage/idb` 的公开入口（Monorepo 解耦 Phase 3 · P3-i 的 IDB 切片）。
 *
 * 导出的东西分三类：
 *   · 库身份与结构：`CHAT_DB_NAME` / `DB_VERSION` / `upgradeChatDB` / `ChatDBSchema` / `ChatIdb`；
 *   · 连接：`getChatIdb`（建库+升级，进程内单例）/ `openChatIdbWithoutVersion`（只读探查，不升级）；
 *   · 仓储：`createIdbSessionRepository` + `IdbSessionMapper` / `IdbSessionRepository`
 *     （机制在包内，`Session` 的口径由调用方注入，见 `idbSessionRepository.ts` 文件头）。
 *
 * 为什么仓储是「工厂 + 映射端口」而不是「直接导出一组函数」：`packages/infrastructure` 不得
 * 依赖业务域，`Session` 的真源在 `src/services/contracts/chat.ts`。工厂让包内保持零业务类型，
 * 同时 `src/services/chat/db.ts` 仍能按名字导出同名函数（10 处调用方 + 11 条测试按名字 import，
 * 签名一个没变）。
 *
 * 平台库隔离：`idb` 的全仓唯一落点是 `idbSessionRepository.ts`（`scripts/check-mono-boundaries.mjs`
 * 的 PLATFORM_ISOLATION 按文件路径逐条比对）。本文件因此只做 `export *`，不自己 import 'idb'。
 */
export * from './idbSessionRepository.js'
