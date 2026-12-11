/**
 * 会话存储端口（业务域实例化）：端口形状的真源在
 * `packages/infrastructure/src/storage/sessionRepository.ts`（泛型，包不认识业务域的 `Session`）；
 * 本文件把它实例化成 `Session` / `SessionSummary`，签名与搬迁前逐字等价，调用方不用改。
 */
import type {
  SessionRepository as GenericSessionRepository,
  SessionRepositoryWithFiles as GenericSessionRepositoryWithFiles,
} from '../../../../packages/infrastructure/src/storage/sessionRepository.js'
import type { Session, SessionSummary } from '../types.js'

export type { StoredFile } from '../../../../packages/infrastructure/src/storage/sessionRepository.js'

export type SessionRepository = GenericSessionRepository<Session, SessionSummary>

/** 合同套件实际驱动的形状：会话端口 + 读取附件原件（验证字节往返与删除后的清理）。 */
export type SessionRepositoryWithFiles = GenericSessionRepositoryWithFiles<Session, SessionSummary>
