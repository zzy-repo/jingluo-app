/**
 * 上下文增强模式的**唯一真源**（V1 = 纯窗口；压缩 / 记忆属 V2 增强能力）。
 *
 * ── 为什么要有这个开关 ─────────────────────────────────────────────────────────
 * `feat/context-compaction` 已经把端云压缩整条链（70% 后台预压 / 90% 同步兜底 / 五段摘要纪元 /
 * 纠偏）实现并接线。V1 的验收口径是「简单但稳定」，而压缩与记忆都是**增强能力**：
 * 它们值得保留，但必须能在装配层**整体关掉** —— 而不是靠每个调用点各自记得「这次别用」。
 * 所以把「用哪种上下文增强」收敛成一个类型 + 一个缺省值：
 *   · 装配层只读这一个值，决定装不装重型依赖（执行端口 / 派生库 / 后台轨道）；
 *   · 关掉时**代码一行不删**（单测继续绿、作为 V2 资产），只是没有任何生产路径会走到它。
 *
 * ── 三条纪律 ──────────────────────────────────────────────────────────────────
 *   1. **零 import**：与包内其它契约一致（`MONO-CONTRACTS-ZERO` 一条都不放行），
 *      所以这里不读环境变量、不碰设置表、不认识任何宿主 API；
 *   2. **只放形状与缺省值**：「怎么读用户设置」留在各宿主的读取口
 *      （移动端 `apps/mobile/src/shell/adapters/contextMode.ts`；Web 端的装配处同理），
 *      否则契约会反向依赖设置存储，而设置存储又要依赖契约；
 *   3. **缺省取最安全的那一档**：`window-only` —— 不发任何压缩 / 记忆请求。
 *      数据安全红线是不许丢 A 类原文（Fail-Closed），增强能力的红线是不许阻塞主聊天链路
 *      （Fail-Open）；「不发请求」同时满足两者，所以它必须是默认值。
 */

/** 上下文增强模式：V1 只有 window-only；其余为 V2 预留。 */
export type ContextEnhancementMode = 'window-only' | 'epoch-compaction' | 'gateway-memory'

/**
 * V1 缺省值：只做迟滞窗口裁剪，不发任何压缩/记忆请求。
 *
 * 为什么是一个常量而不是 `let` / 环境变量：模式是**产品决策**，改它应当是一次显式的代码改动
 * （连同单测与验收口径一起改），而不是某个环境少配一个变量就悄悄把重型链路打开。
 */
export const DEFAULT_CONTEXT_ENHANCEMENT_MODE: ContextEnhancementMode = 'window-only'

/**
 * 全部合法取值的清单（读设置 / 启动自检时用来校验）。
 *
 * 为什么不靠 `Object.values` 扫类型：运行期没有类型，读到一个拼错的字符串必须能被**识别出来**，
 * 然后由调用方按最安全的一档（`window-only`）处理 —— 静默当成「开着」是最坏的那一档。
 */
export const CONTEXT_ENHANCEMENT_MODES: readonly ContextEnhancementMode[] = [
  'window-only',
  'epoch-compaction',
  'gateway-memory',
]

/** 判定任意值是否是合法模式（读设置 / 环境变量之后用；不合法一律由调用方回落到缺省）。 */
export const isContextEnhancementMode = (raw: unknown): raw is ContextEnhancementMode =>
  typeof raw === 'string' && (CONTEXT_ENHANCEMENT_MODES as readonly string[]).includes(raw)
