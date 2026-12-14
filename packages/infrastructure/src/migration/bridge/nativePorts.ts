/**
 * C 线：原生宿主接入桥接迁移所需的**只读目标端口**（不依赖 `IDBFactory` / `localStorage`）。
 *
 * 为什么这些端口单独成文件而不是塞进 `ports.ts`：
 *  · `ports.ts` 描述的是「迁移引擎往外要什么」（读源、staging、磁盘、journal、搬运），
 *    它必须保持宿主无关，连「目标库里已经有什么」这种问题都不该出现在里面；
 *  · 合并（新旧记录冲突）与读回校验是 **C 线新增的两件独立的事**，它们需要的是「按 id 读回主库现状」，
 *    与「把 staging 搬进主库」是两个方向。放在这里，`merge.ts` / `readBack.ts` 只依赖本文件的类型，
 *    `targetApply.ts` 连 import 都不需要 —— 边单向，`check:cycles` 不会红。
 *
 * 三条口径：
 *  1. **读回一律走仓储读路径**（`repository.loadSession` / `loadFile`），不是 `SELECT * FROM sessions`。
 *     直接读表会把「payload 是不是原样往返」「块与附件是不是按 ordinal 拼回原位」这些
 *     迁移最该被证伪的东西跳过 —— 那正是「迁移成功、主界面空白」的成因。
 *  2. **查不出来必须显式**：`existingSessions` 返回的映射里没有某个 id = 目标库没有这条；
 *     实现**不得**用「读失败 → 当成不存在」来吞错（那会让冲突判定退化成「全部当新数据插入」，
 *     于是同一个 id 的两份不同内容互相覆盖）。
 *  3. 墓碑按账号 scope 读（`deletion_tombstones` 的主键是 `(scope_id, kind, object_id)`）：
 *     没有 scope 的墓碑不是一个「全局删除」，而是**不可用**，所以 `scopeId` 是必填参数。
 */
import type { MergeChecksum } from './merge.js'

/** 一条「目标库已有的记录」：id 与其内容（会话是读回来的对象，原件是字节摘要）。 */
export type TargetExistingRecord = {
  readonly id: string
  readonly digest: string
}

/**
 * 主库的**读路径**端口（读回校验与合并判定共用）。
 *
 * `loadSession` 返回的是仓储 hydrate 之后的整份会话对象（会话信封 + 按 ordinal 排好的消息，
 * 消息上的 `blocks` / `files` 已经从各自的表拼回原位），C 线拿它与旧库那份比。
 */
export type TargetReadBackPort = {
  readonly loadSession: (id: string) => Promise<unknown | undefined>
  /** 可选的批量会话读路径（语义与逐条 `loadSession` 一致，单条损坏时调用方回退逐条定位）。 */
  readonly loadSessionsBatch?: (ids: readonly string[]) => Promise<ReadonlyMap<string, unknown>>
  /** 会话摘要列表（可选）：有就顺带核对标题/时间戳这条读路径。 */
  readonly loadSessionSummaries?: () => Promise<readonly unknown[]>
  /** 附件原件字节（走 `repository.loadFile` 的 Blob → 字节）；不存在返回 undefined。 */
  readonly loadFileDigest?: (id: string) => Promise<{ sha256: string; byteLength: number } | undefined>
  readonly loadFileBytes: (id: string) => Promise<Uint8Array | undefined>
}

/**
 * 合并判定用的探测端口。
 *
 * 为什么是「批量问一批 id」而不是「给我整库」：主库可能有几万条会话，
 * 把整库读进内存只为判几条冲突，既慢又会把「读了一半内存不够」变成迁移失败的新理由。
 * 批量问 id 也让调用方可以按需换成一条 `WHERE id IN (…)` 的查询（真机）或逐条 `loadSession`（用例）。
 */
export type TargetMergeProbePort = {
  /**
   * 这些会话 id 上已经有的**内容**（读回路径拿到的会话对象；不在返回映射里 = 目标库没有这条）。
   *
   * 返回内容而不是摘要：摘要口径（`merge.sessionContentOf`）属于合并逻辑，
   * 端口自己算摘要就会有两份口径，漂移后的症状是「永远判成内容不同 ⇒ 每次启动复制一份」。
   */
  readonly existingSessions: (ids: readonly string[]) => Promise<Readonly<Record<string, unknown>>>
  /** 这些附件 id 的原件字节摘要（不在返回映射里 = 目标库没有字节）。 */
  readonly existingFileDigests: (ids: readonly string[]) => Promise<Readonly<Record<string, string>>>
  /**
   * 该账号 scope 下已被删除的会话 id（墓碑）。
   *
   * 不给 = 调用方没有墓碑后端，合并按「没有删除记录」处理并**在报告里标注**（`tombstonesChecked: false`）；
   * 给了就必须如实返回，且**读失败必须抛** —— 「读不到墓碑」当成「没删过」正是 B12（删掉的会话被
   * 旧快照装回来）的复现路径。
   */
  readonly tombstonedSessions?: (scopeId: string) => Promise<readonly string[]>
  /** 该 scope 是否已被整体擦除（注销）。true ⇒ 迁移必须拒绝，不能把旧数据写回一个被擦除的账号。 */
  readonly scopeErased?: (scopeId: string) => Promise<boolean>
}

/** 摘要能力（与 `merge.ts` 的同一个口径，这里只做类型转发，避免两处各写一份）。 */
export type { MergeChecksum }
