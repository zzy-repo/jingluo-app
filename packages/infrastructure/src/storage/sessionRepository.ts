/**
 * 会话仓储端口（repository 合同的类型部分，无运行时代码）。
 * 签名与 `chat/db.ts` 现有导出一一对应；合同行为由 `tests/helpers/repository-contract.mjs` 定义，
 * IDB（db.ts）、内存 fake、SQLite 适配器共用同一套件。
 *
 * 为什么是泛型：`Session` / `SessionSummary` 的真源在根 `src/services/contracts/chat.ts`（业务域类型），而
 * `packages/infrastructure` 不得依赖业务域（`scripts/lib/boundary-rules.mjs`：只许依赖 contracts / core / app-config）。
 * 与 IDB 仓储（`idb/idbSessionRepository.ts`）同一做法：本包只要求「有 `id`」，具体形状由调用方实例化
 * （`SessionRepository<Session, SessionSummary>`）。仓储对 payload 本来就是「原样往返」，不解释字段，
 * 所以泛型只影响类型，不影响任何运行期行为。
 */

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 仓储对会话 / 摘要唯一的结构要求。 */
export type SessionLike = { readonly id: string }

export type SessionWriteGuard = () => boolean

export type SessionRepository<TSession extends SessionLike = SessionLike, TSummary extends SessionLike = SessionLike> = {
  loadSessionSummaries(): Promise<TSummary[]>
  loadSession(id: string): Promise<TSession | undefined>
  saveSession(session: TSession, files?: StoredFile[], guard?: SessionWriteGuard): Promise<void>
  pinSession(id: string, pinnedAt: number | undefined): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(sessionId: string): Promise<void>
}

/** 合同套件实际驱动的形状：会话端口 + 读取附件原件（验证字节往返与删除后的清理）。 */
export type SessionRepositoryWithFiles<
  TSession extends SessionLike = SessionLike,
  TSummary extends SessionLike = SessionLike,
> = SessionRepository<TSession, TSummary> & {
  loadFile(id: string): Promise<Blob | undefined>
}
