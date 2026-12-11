import { DEFAULT_MAX_IMPORT_BYTES } from '@jingluo/contracts/limits'
export { DEFAULT_MAX_IMPORT_BYTES } from '@jingluo/contracts/limits'


/**
 * 运行期阈值总表（Issue #275）：超时 / 限量 / 阈值只在**这一处**写数字。
 * 为什么要这张表：这些数字是线上行为的分界线（#38 合法大包被预算判死、#41 首字 75s 却判失败、
 * #122 无上下文预算、#150 流式响应体无空闲超时、#152 预算与上限不自洽）。改动前它们散在 9 个
 * 文件里，改一个数要全仓 grep，而且没有任何地方能回答「当前线上生效的停滞阈值是多少秒」。
 *
 * 三条纪律（#275 的边界，改之前先读）：
 * 1. **只搬位置，不改数值。** 表里每个数字都是迁移前的原值（对照表见
 *    `tests/unit/limits-config.test.mjs` 的逐项断言）。改默认值属于行为变更，要单独拍板；
 * 2. **各单位看后缀**：`*Ms` 是毫秒、`*Mb` 是兆字节、`*Bytes` 是字节、纯净数量不带后缀（次数 / 个数）；
 * 3. **业务运行期阈值**在本文件唯一记录；跨 packages 的导入包大小契约由 `@jingluo/contracts/limits` 提供，其余文件引用。
 *    （`pnpm check:limits` 会扫 `scripts/check-limits.mjs` 里的 WATCHED 清单并逐条报 `文件:行`）。
 *
 * 三个「可配置 setter」（`setRequestTimeout` / `setStreamIdleTimeout` / `setContextBudget`）
 * 目前**没有任何生产调用点**，只被测试用到：本单不删（删掉是行为变更），在 PR 里记「疑似死代码，
 * 建议另开单」。它们的默认值就是下面表里的对应项。
 */

/**
 * W8-13 · L2 流式正文检查点阈值（10-recovery-safety.md:28）：**每 1 秒或 4 KiB，先达到者落一次**。
 *
 * 为什么写成模块级导出、而不是塞进下面的 `LIMITS` 表：`LIMITS` 被
 * `tests/unit/limits-config.test.mjs` 用 `assert.deepEqual(LIMITS, ORIGINAL_VALUES)` **逐项深比较锁死**
 * ——「表里新增任何一项都必须在那个用例里显式登记字面量」，而那个文件不在 W8-13 的 write scope 内
 * （跨 WP 依赖，见 W8-13-REPORT.md）。等登记责任方（w8-00 / limits 维护方）把两条数字写进那份用例
 * 的 ORIGINAL_VALUES，就可以把它们并进 `LIMITS`；在那之前与其让一条绿着的穷举用例变红，不如按
 * 本文件已有的同类先例（`DEFAULT_MAX_IMPORT_BYTES` / `MIN_ACCEPTABLE_BYTES_PER_SEC` 也是模块级导出）
 * 保持「数字只在这一个文件里写一次」。
 *
 * 纪律不变：`streamCheckpoint.ts` 与 `outboxJournal.ts` 里**不许**再出现 1000 / 4096 字面量。
 */
export const STREAM_CHECKPOINT_MS = 1000

/** 同上的体积阈值：4 KiB。字节口径按 UTF-8 编码后的字节数计（调用方用 `TextEncoder` 量）。 */
export const STREAM_CHECKPOINT_BYTES = 4096

/**
 * 流式回答的**三段预算**（2026-12 修「一个会话等 1000+ 秒没有任何返回」）。
 *
 * 为什么必须在这里写死三个数字、而不是只留一个「总超时」：一轮回答有三段完全不同的等待，
 * 混成一个数只能二选一地失败 —— 卡在 15s 会误杀深度思考的长回答，卡在 30min 就等于没设。
 *
 * - **首字**（`firstTokenMs`）：从这个请求开始到**第一个有效事件**。这段没有正文可显示，
 *   用户唯一感受是「点了没反应」，所以它是三段里最要紧的一段。
 * - **首字（深度思考）**：开了 thinking 的模型要先想再吐字，首字天然更慢。基准
 *   `zzy/main` 的 `providers.ts` 就是按 `thinking` 分档给首字预算的，这里沿用同一口径。
 * - **整轮总上限**（`totalMs`）：只防「一直在缓慢滴水但永远下不完」。
 *   它不是正常路径的判据 —— 正常回答不该碰到它，所以取值必须远大于任何真实回答的时长。
 *
 * 三者与 `LIMITS.streamIdleTimeoutMs`（正文空闲 45s）是**四段并列**关系，不是替换：
 * 空闲那段管「已经开始吐字、然后不动了」，是另一类故障。
 *
 * 数值口径的口径来源（为什么是这几个量级）：
 * - 首字 60s：弱网下首字 30~50s 是常态（#41 记录过首字 75s），给到 60s 才不会误杀，
 *   又短于「用户开始怀疑卡死」的 2 分钟；
 * - 思考首字 180s：基准里深度思考档就是这个量级，思考树越深首字越慢；
 * - 总上限 15min：单轮最长的真实回答（长文 + 多轮工具）量级在分钟级，15min 只拦真异常。
 *
 * 纪律同 `STREAM_CHECKPOINT_MS`：这两个数字**不许**在 `sse.ts` / `chatDeps.ts` 里再写一遍。
 */
export const STREAM_FIRST_TOKEN_MS = 60_000

/** 开了深度思考时的首字预算（见上：思考档天然更慢，与基准 `timeoutsFor(spec,{thinking})` 同口径） */
export const STREAM_FIRST_TOKEN_THINKING_MS = 180_000

/** 整轮墙钟硬上限：只防「永不停歇的缓慢滴水」，正常回答不该碰到它 */
export const STREAM_TOTAL_MS = 15 * 60_000

export const LIMITS = {
  /** 建连预算：只约束「拿到响应头」这一段，不限制流式正文（#41） */
  requestTimeoutMs: 15000,
  /** 流式正文的空闲超时：响应头到手后连多久没新数据算卡死（#150）。这是空闲口径，不是总时长 */
  streamIdleTimeoutMs: 45000,
  /**
   * SSE 单行上限（UTF-16 码元，W4-D 的 C3）：未完成行累计超过它按协议错误失败关闭，不静默截断。
   * 1MiB 而不是更小，是为了不去碰「一个 data 行装整段 JSON」这类合法大包。
   */
  streamMaxLineLength: 1024 * 1024,
  /** 自动重试的最多次数（不含首次请求）：附件补传、断网、5xx、超时共用这一个上限（#105） */
  streamRetryLimit: 2,
  /** 退避基数，第 n 次重试等待 2^n 倍 */
  retryBaseDelayMs: 1000,
  /** 请求侧上下文预算双闸：token 估算上限 + 轮次上限（#122） */
  contextBudget: { maxTokens: 120_000, maxRounds: 200 },
  /**
   * 单个导入包大小上限。唯一数值来源是 `@jingluo/contracts/limits`，这里转出兼容旧调用方（#34 的纪律：
   * 一个数字两条导入链路共用、改默认值要有人拍板），这里只做转出，不另写一遍数字。
   */
  importMaxBytes: DEFAULT_MAX_IMPORT_BYTES,
  /** 直链导入：连接超时 */
  importConnectMs: 10_000,
  /** 直链导入：单块读超时（断网最多等一块） */
  importChunkReadMs: 12_000,
  /** 直链导入：停滞判定窗口 —— 连续这么久没有任何新字节才判 stalled（#38：唯一的失败判据） */
  importStallMs: 40_000,
  /** 直链导入：防御性总上限，只防「一直在爬但永远下不完」。与 importMaxBytes 有可校验关系（#152） */
  importMaxTotalMs: 30 * 60_000,
  /** 直链导入：心跳日志间隔（在推进 / 已停滞的在线证据） */
  importHeartbeatMs: 5_000,
  /** 墙钟跳变判定阈值：超过它的一次读数跳变按「校时」处理，不计入耗时（#151） */
  clockJumpMs: 2 * 60_000,
  /** 会话自动标题（#112 的背压也在这组里） */
  autoTitle: {
    timeoutMs: 8000,
    maxOutputTokens: 32,
    maxInputBytes: 2048,
    concurrency: 2,
    maxQueue: 6,
  },
  /** 附件上传限制 */
  attachments: {
    maxSizeMb: 64,
    maxUserDataSizeMb: 32,
    maxCount: 50,
    maxConcurrent: 3,
  },
  /** 支付记录自动刷新 */
  paymentTrail: { pollIntervalMs: 4000, pollMaxMs: 120_000 },
  /**
   * 启动兜底：内联脚本（`src/index.html`）在 bundle 之前执行，没法 import 这个模块，
   * 所以那边保留字面量，由 `tests/unit/limits-config.test.mjs` 断言两处相等。
   */
  bootDeadlineMs: 12000,
} as const

/**
 * 导入链路的**可校验关系**（#152 / #275）：按现行上限与总时限，链路至少要稳定跑到这个速率
 * 才可能下完。现值 200MB ÷ 1800s ≈ 114KB/s ≈ 0.9Mbps，常见移动网络都够，所以两者自洽。
 *
 * 之所以留一条门槛而不是只写注释：这两个数字谁被单独调整、另一个没跟着动，这条不等式立刻不成立，
 * 而「不自洽」在线上表现为「合法的大包被预算判死」（#38 / #152 就是这么来的）。
 * 判定由 `tests/unit/limits-config.test.mjs` 承担（不放在运行期：加载即 assert 是行为变更）。
 */
export const MIN_ACCEPTABLE_BYTES_PER_SEC = 100_000

/** 现行上限 + 总时限是否仍能满足上面那条最低带宽门槛 */
export const isImportBudgetConsistent = (
  maxBytes: number = LIMITS.importMaxBytes,
  maxTotalMs: number = LIMITS.importMaxTotalMs
): boolean => maxBytes / (maxTotalMs / 1000) >= MIN_ACCEPTABLE_BYTES_PER_SEC
