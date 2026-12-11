/** Default ZIP import size cap (200 MiB), shared by import and export paths. */
export const DEFAULT_MAX_IMPORT_BYTES = 200 * 1024 * 1024


/**
 * 附件相关的运行期限值（Phase 2 解耦的**唯一真源**）。
 * 为什么这份数字搬到 contracts：`@jingluo/core` 里的附件业务域（`DEFAULT_ATTACHMENT_LIMITS` /
 * `DEFAULT_PARSER_LIMITS`）必须能解析到阈值，而 core **不得** import 根 `src/`（MONO-CORE-PURE）。
 * 阈值本身是纯数字契约，没有平台依赖，所以它的正确归属是 contracts。
 *
 * 数值纪律（#275）：这里与 `src/services/limits.ts` 的 `LIMITS.attachments` 必须逐项相同 ——
 * `tests/unit/limits-config.test.mjs` 用 `assert.deepEqual(LIMITS, ORIGINAL_VALUES)` 逐项锁死，
 * `tests/unit/p2b-assets-contract.test.mjs` 再断言本文件与 `LIMITS.attachments` 三项一致（双向防漂移）。
 * 单位：`*Mb` 是兆字节、`maxCount` 是份数。
 *
 * 收口方向：`src/services/limits.ts` 的 `attachments` 应改为从本文件再导出（只搬位置、不改数值），
 * 之后这个文件就是阈值真源，本仓库不再需要两处数字。
 */
export const ATTACHMENT_LIMITS = {
  /** 单份附件上传上限（MB） */
  maxSizeMb: 64,
  /** 用户数据总量上限（MB） */
  maxUserDataSizeMb: 32,
  /** 单个会话/消息可挂的附件份数上限 */
  maxCount: 50,
} as const

/**
 * 解析预算默认值（字节上限 + 字符上限）。
 *
 * 放在这里而不是 `attachments.ts` 契约里：它是**带数值的策略**，而契约文件只谈形状。
 * 字节上限与上传口径一致（`ATTACHMENT_LIMITS.maxSizeMb`）—— 能上传的文件就必须能解析，
 * 否则「传上去了但永远解析不了」会变成一个看不见的死角；字符上限只拦「把二进制当文本」这类误用。
 */
export const DEFAULT_PARSER_LIMITS = {
  maxBytes: ATTACHMENT_LIMITS.maxSizeMb * 1024 * 1024,
  maxChars: 4_000_000,
} as const
