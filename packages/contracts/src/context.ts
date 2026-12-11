/**
 * 上下文压缩（Epoch Compaction）契约 —— **全仓库唯一真源**（方案 §4.1 / §4.2 / §5.2 / §5.3）。
 *
 * ── 为什么这个文件是收口点 ─────────────────────────────────────────────────────
 * 并发开发期间同一批形状被镜像了三份，字段名与判别式已经开始分叉：
 *   · `packages/infrastructure/src/providers/compactionBackendAdapter.ts`（C3 镜像）：
 *     `kind` 判别式 / 降级原因 / 计费 / 413 二分 / 端点表 / 附件引用；
 *   · `apps/mobile/src/presentation/chat/compactionContracts.ts`（C4 镜像）：
 *     `SUMMARY_SECTION_IDS` 与纪元只读视图；
 *   · `apps/mobile/src/presentation/settings/compactionSettingsViewModel.ts` +
 *     `apps/mobile/src/shell/adapters/compactionDeps.ts`（C4/C3 装配镜像）：
 *     `CompactionModelSource` / `CompactionPortKind` / 水位输入。
 * 上面这些镜像**全部作废**。后续切片必须删掉本地定义，改成
 *     import type { CompactionEpoch, CompactionExecuteInput, ... } from '@jingluo/contracts/context'
 * 并保留各自的**行为**（解析函数、取消作用域的 AbortController 实现、`isEpochEffective` 判定、
 * `config/endpoints.json` 的读取与校验）在原包内。谁再在别处写下第二份同名类型，漂移就从那里开始。
 *
 * ── 本文件的三条纪律（与包内其它契约文件一致）──────────────────────────────────
 *   1. **纯形状 + 协议常量，零 import**（`MONO-CONTRACTS-ZERO` 一条都不放行），
 *      不碰网络 / 存储 / 策略阈值，也不引用 DOM 全局类型（见 `CompactionCancellation` 的说明）；
 *   2. **不写业务阈值**：水位比例、裁剪策略在 `@jingluo/core/context` 与 `config/endpoints.json`；
 *      这里只有形状与**协议级**常量（schema 版本、算法版本、路径哈希分隔符、提示词参考上限）——
 *      它们是线上字节的一部分，不是可调策略；
 *   3. **B 类派生数据的边界写在注释里**：`CompactionEpoch` 随时可丢弃并由 A 类原文重建，
 *      任何路径都不允许它反向覆盖原文。
 *
 * ── 本次合并进来的字段来源（逐条可追溯）─────────────────────────────────────────
 *   · 协议常量 `COMPACTION_SCHEMA_VERSION` / `BRANCH_PATH_TURN_SEPARATOR` / `CompactionEpoch` /
 *     `StructuredCompactionSummary` / `CompactionEntityRef` / 四段式装配形状：C1 已有，保留不变；
 *   · `kind` 判别式结果 / `CompactionMetrics` / `CompactionBilling` / `CompactionDegradeReason` /
 *     `CompactionDegradedResult` / `CompactionPhase` / `ContextCompactionEndpoints`：
 *     合并自 C3 镜像（`compactionBackendAdapter.ts`）；
 *   · `CompactionAttachmentRef`、`CompactionSourceTurn` 的 `'system'` 角色与 `attachments`：
 *     合并自 C3 镜像；
 *   · `SUMMARY_SECTION_IDS` / `SummarySectionId`、`CompactionModelSource` / `CompactionPortKind`：
 *     合并自 C4 镜像（`compactionContracts.ts` / `compactionSettingsViewModel.ts`）；
 *   · `CompactionStorePort.listEvictable` / `deleteEpochs`：对齐 `storage/compaction/shared.ts` 的既有实现；
 *   · `CompactionExecuteInput` 的 `scopeId` / `schemaVersion` 来自 C1，`phase` 来自 C3，本文件合并。
 * 文件末尾 `CONTEXT_CONTRACT_KEYS` 把「有哪些字段」变成机器可核对的常量，供后续切片自检镜像是否已删净。
 */

// ══════════════════════════════════════════════════════════════════════════════
// §1 协议级常量
// ══════════════════════════════════════════════════════════════════════════════

/**
 * 请求 / 响应体、落盘行、纪元共用的结构版本（方案 §5.2 请求体的 `schemaVersion`）。
 *
 * 它进三个地方：幂等键之外的请求体字段、`session_compactions.schema_version` 列、
 * `CompactionEpoch.schemaVersion`。改它意味着「旧派生数据要按新结构重建」，不是加个注释就能过的改动。
 */
export const COMPACTION_SCHEMA_VERSION = 1

/**
 * 压缩算法与提示词模板版本。**换值等于换协议**，逐项都要一起改：
 *   ① 幂等键（`sha256(scopeId + sessionId + branchPathHash + algorithmVersion)`）——
 *      换值 = 换键，否则旧算法分段的 24h 幂等窗口会串到新算法上，服务端就不再扣费也认不出差异；
 *   ② `renderedBlock` 里的 `algorithm="…"` 属性 —— 换值 = 冻结文本块逐字节变化 = 上游前缀缓存全失效；
 *   ③ `CompactionEpoch.algorithmVersion` —— 换值 = 库里旧纪元全部作废待重建。
 *
 * 取值为什么是 `'compact-v1'` 而不是 `'v1'` 或方案样例里的 `'compact-v1.2'`：
 *   · `'v1'` 太泛，日志 / 幂等键 / 落盘行里分不清是哪个组件的 v1；
 *   · `'compact-v1'` 已是后端适配器与 BYOK 直连适配器（以及相关单测）的既有取值，后端同口径；
 *   · 方案 §5.2 里的 `'compact-v1.2'` 只是响应体样例，不是既有取值。
 * 常量名也只留这一个：镜像里的 `DEFAULT_COMPACTION_ALGORITHM_VERSION` 必须删除，
 * 否则「协议值」与「默认值」会第二次分叉。
 */
export const COMPACTION_ALGORITHM_VERSION = 'compact-v1'

/**
 * 分支路径哈希的拼接分隔符：`sha256(coveredTurnIds.join(BRANCH_PATH_TURN_SEPARATOR))`。
 *
 * 用 NUL 而不是换行：turn id 是标识符、不含控制字符，只有 NUL 能保证「ids 拼接」是单射
 * （`['a','b']` 与 `['ab']` 不会撞成同一个哈希）。换它 = 全库 `branchPathHash` 失配 = 全部纪元不被选中。
 */
export const BRANCH_PATH_TURN_SEPARATOR = '\u0000'

/**
 * `priorContextHint` 的字符上限（方案 §5.2：上一纪元的关键人物 / 术语表，上限 1000 字符）。
 *
 * 放在契约里而不是只放在适配器里，是因为它约束的是**请求体协议**：后端按同一上限校验，
 * 客户端超限就是 413/400，两边数字必须一致。它是协议常量，不是「要不要更省 token」的策略。
 */
export const PRIOR_CONTEXT_HINT_MAX_CHARS = 1000

// ══════════════════════════════════════════════════════════════════════════════
// §2 摘要与纪元（B 类派生数据）
// ══════════════════════════════════════════════════════════════════════════════

/** 纪元状态：`ready` 可挂载；`superseded` 已被二级归并取代；`invalidated` 算法升级后作废待重建。 */
export type CompactionStatus = 'ready' | 'superseded' | 'invalidated'

/**
 * 关键实体 / 附件引用：只存 `id` + 要点，不丢文件索引。
 *
 * 为什么 `id` 必须是附件 id 而不是可读名：摘要里的引用是**引用计数**的唯一凭据，
 * 一旦摘要把附件写成纯文本名，CAS 侧就看不到「还有摘要引用着它」，GC 会把这个文件真删掉。
 */
export interface CompactionEntityRef {
  readonly id: string
  readonly label: string
  readonly note: string
}

/**
 * 请求里 `turns[].attachments` 的引用：只带引用与摘录，正文归内容寻址原件仓（CAS）。
 *
 * 合并自 C3 镜像。为什么不在这里放正文：压缩请求是**零留存**的（后端内存算完即丢），
 * 把原文件正文塞进请求体既撑爆 413 的边界，又把「原文主权在客户端」这条不变量让渡出去。
 */
export interface CompactionAttachmentRef {
  readonly id: string
  readonly name: string
  /** 与本段对话相关的一小段摘录（给模型理解引用为何出现），不是全文 */
  readonly excerpt?: string
}

/**
 * 结构化摘要：防信息坍缩，并为角色 / 设定 / 时间线演进留好锚点。
 * 五个字段都是**有序字符串数组**（不是集合）：顺序本身是信息（时间线、约束优先级）。
 */
export interface StructuredCompactionSummary {
  /** 核心事实与已定前提（人物设定、约束、约定、关键决策） */
  readonly establishedFacts: readonly string[]
  /** 剧情 / 任务进展时间线（按先后顺序） */
  readonly timelineEvents: readonly string[]
  /** 未解决问题、伏笔、待办 */
  readonly openThreads: readonly string[]
  /** 关键实体与附件引用 */
  readonly referencedEntities: readonly CompactionEntityRef[]
  /** 用户显式偏好与风格约束（语气、格式、禁忌） */
  readonly styleConstraints: readonly string[]
}

/**
 * 摘要的五个段落 id，**顺序即界面顺序**（合并自 C4 镜像 `presentation/chat/compactionContracts.ts`）。
 *
 * 为什么需要一份「段 id 数组」而不是只靠类型：界面要渲染折叠条、要按段做空段折叠、
 * 单测要断言「五段都渲染了」，都需要一个运行时可枚举的序列表。
 */
export const SUMMARY_SECTION_IDS = [
  'establishedFacts',
  'timelineEvents',
  'openThreads',
  'referencedEntities',
  'styleConstraints',
] as const

/**
 * 摘要段落 id（= `StructuredCompactionSummary` 的五个字段名）。
 *
 * 判定口径不在这里：「这枚纪元现在真的生效吗」（`status === 'ready'`，`superseded` / `invalidated`
 * 都还在库里但不得算作「已压缩到第 N 轮」）是**纯函数**，属于业务内核
 * `@jingluo/core/context`（`isEpochEffective`）。契约只放形状，不放判定。
 */
export type SummarySectionId = (typeof SUMMARY_SECTION_IDS)[number]

/**
 * 一段被冻结的压缩纪元 —— 严格属 B 类派生数据，随时可丢弃并由 A 类原文重建。
 *
 * 不可变约定：一旦落盘，除 `status` 之外**任何字段都不再改写**。追加式只增不改，
 * 是「上游前缀缓存逐字节命中」的唯一来源（见方案 §2.1）。
 *
 * 界面层只能**读**它（折叠条、五段摘要、把用户纠偏升级成 A 类显式记忆）；
 * 「把用户编辑写回本对象」的路径不存在 —— 那是 A 类记忆的活，不是 B 类派生的活。
 */
export interface CompactionEpoch {
  readonly epochId: string
  /** 双重作用域隔离：账号 + 会话（S06 / F11 不变量） */
  readonly scopeId: string
  readonly sessionId: string
  /**
   * 绑定具体消息分支祖先链：`sha256(coveredTurnIds.join(BRANCH_PATH_TURN_SEPARATOR))`。
   * 编辑历史 / 重新生成 / 切分支都会改变路径哈希 → 旧 Epoch 自动不被选中，绝不串戏。
   */
  readonly branchPathHash: string
  readonly coveredTurnIds: readonly string[]
  readonly startMessageId: string
  readonly endMessageId: string
  /** 纪元层级：1 = 原文压缩纪元；2 = 二级归并纪元 */
  readonly level: 1 | 2
  /** 压缩算法与提示词模板版本；算法升级后据此识别旧派生并按需重建（取值见 `COMPACTION_ALGORITHM_VERSION`） */
  readonly algorithmVersion: string
  readonly summary: StructuredCompactionSummary
  /** 渲染为固定不可变文本块后的规范化字符串（锁定字节，保护前缀缓存） */
  readonly renderedBlock: string
  readonly sourceTokensEst: number
  readonly compressedTokensEst: number
  readonly status: CompactionStatus
  readonly createdAt: number
  readonly schemaVersion: number
}

// ══════════════════════════════════════════════════════════════════════════════
// §3 执行请求
// ══════════════════════════════════════════════════════════════════════════════

/** 压缩模式：决定后端路由与提示词模板（客户端只传模式，不传模板）。 */
export type CompactionMode = 'creative' | 'general' | 'coding'

/**
 * 模型来源：决定装配层注入哪个压缩端口（`official` → 后端服务；`byok` → 直连用户端点或 `disabled`）。
 * 合并自 C4 镜像，与聊天设置里「模型来源」同一口径，全仓只此一处定义。
 */
export type CompactionModelSource = 'official' | 'byok'

/**
 * 本轮走哪条轨道，决定用哪一档超时（`config/endpoints.json` 的 `timeoutMs.background` / `.sync`）。
 * **缺省 `background`**：后台预压缩是长切片，用同步档的短超时会把正常请求误判成超时并熔断。
 */
export type CompactionPhase = 'background' | 'sync'

/** 本次要冻结的一段原文（delta，不重发全历史 —— 方案 §4.2）。 */
export interface CompactionSourceTurn {
  readonly turnId: string
  /**
   * 允许 `'system'`：被冻结的切片里可能夹着历史系统提示（例如创作卡的设定段），
   * 摘要必须能表达它，否则「设定在第 3 轮被改过」这类事实会在压缩时丢掉。
   */
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string
  /**
   * 本段引用的附件（只带引用与摘录）。
   * 附件引用必须能进摘要 —— 否则引用计数归零会被 GC 误删，这正是 `CompactionEntityRef` 注释里的约束。
   */
  readonly attachments?: readonly CompactionAttachmentRef[]
}

/** 压缩执行输入（C1 + C3 的并集：字段一个不丢，各自保留为什么需要它的注释）。 */
export interface CompactionExecuteInput {
  /**
   * 幂等键 = `sha256(scopeId + sessionId + branchPathHash + algorithmVersion)`，64 位小写十六进制。
   * 三段作用域全进哈希，所以换账号 / 换会话 / 切分支 / 换算法键必然不同；
   * 反过来**同一分段的重试拿到的键逐字节相同**，服务端据此在 24h 窗口内只扣一次费。
   * 哈希本身要 sha256，计算留在 infrastructure（`computeCompactionIdempotencyKey`），契约只规定拼接口径。
   */
  readonly idempotencyKey: string
  /**
   * 账号作用域（S06 / F11 双重隔离的第一维）。
   * 必须有、不可省：少了它，压缩请求与派生行就没有「属于谁」的凭据，跨账号串数据无从拒绝。
   */
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  /** 仅发送本次要冻结的这一段原文（delta） */
  readonly turns: readonly CompactionSourceTurn[]
  /** 上一纪元摘要的只读参考（保证专名 / 译法一致，但不重写它；上限见 `PRIOR_CONTEXT_HINT_MAX_CHARS`） */
  readonly priorContextHint?: string
  readonly targetMaxTokens: number
  readonly mode: CompactionMode
  readonly locale: string
  /** 与服务端同口径的结构版本（见 `COMPACTION_SCHEMA_VERSION`），进请求体 */
  readonly schemaVersion: number
  /** 轨道（缺省 `background`），决定超时档位；见 `CompactionPhase` */
  readonly phase?: CompactionPhase
  /**
   * 压缩层级（缺省 1 = 原文压缩；2 = 二级归并，把多枚旧摘要合并成一枚）。
   * V1 恒不发；为 V2 预留，复用同一个端点，不再开新路由。缺省时请求体里**不出现**该键，
   * 所以老服务端 / 老单测看到的请求字节与改动前逐字节相同。
   */
  readonly level?: 1 | 2
}

// ══════════════════════════════════════════════════════════════════════════════
// §4 执行结果（判别式 `kind`）
// ══════════════════════════════════════════════════════════════════════════════

/**
 * 压缩失败 / 降级的**下层机器码**。每一个都是独立分支：调用方据此决定
 * 「重试 / 二分重试 / 降级到窗口裁剪 / 直接失败」，不靠匹配报错文案。
 *
 * 与 `CompactionDegradeReason` 的分工（务必分清，别再用混）：
 *   · `CompactionErrorCode` = **下层**（适配器 / 存储 / 协议）的机器码，回答「技术上出了什么事」，
 *     用于日志、诊断、重试决策；
 *   · `CompactionDegradeReason` = **上层**的用户体验分类，回答「这一轮给用户看什么、要不要暂停后台压缩」，
 *     是 `CompactionDegradedResult.reason` 的取值。
 * 两者有交叠但不是同一张表：下层一个 `429` 可以只因熔断计数不同而上报成 `rate-limited` 或 `circuit-open`。
 */
export const COMPACTION_ERROR_CODES = [
  'unauthorized',       // 401/403；上层对应 `CompactionDegradeReason` 的 'auth-invalid'
  'payment-required',   // 402；上层对应 'insufficient-credit'
  'payload-too-large',  // 413；上层对应 'payload-too-large'（客户端会先二分重试一次）
  'rate-limited',       // 429
  'server-error',       // 5xx
  'timeout',
  'cancelled',
  'schema-invalid',     // 响应结构不符；上层对应 'protocol'
  'cross-scope',        // 存储层拒绝跨作用域读写（B 类派生数据的硬边界）
  'disabled',           // 端口未配置 / 被关闭；上层对应 'not-configured'
  'unknown',
] as const

export type CompactionErrorCode = (typeof COMPACTION_ERROR_CODES)[number]

/** 计费信息（后端权威计费的凭据；`requestId` 是对账用的，不是日志用的）。 */
export interface CompactionBilling {
  readonly charged: boolean
  readonly costCredits?: number
  readonly requestId?: string
}

/**
 * 本次压缩的用量。
 *
 * 为什么权威计数与本地估算**并存**：后端 tokenizer 的 `inputTokens` / `outputTokens` 是计费与
 * 压缩比的口径；本地 `sourceTokensEst` / `compressedTokensEst` 是「客户端在没拿到响应时也能量水位」的
 * 粗估（`estimateTokens`，中文约 1.5 字符/token）。两者数值本来就不同，混用会让水位忽高忽低 ——
 * 所以分成两组字段，谁也别冒充谁。本地估算为可选：BYOK 直连或后端降级时可能没有。
 */
export interface CompactionMetrics {
  readonly inputTokens: number
  readonly outputTokens: number
  /** `outputTokens / inputTokens`：越小说明摘要越省（不是「压缩了几倍」的倒数，注意别用反） */
  readonly compressionRatio: number
  /** 本地估算的原文 token（C1 口径；缺省时以 `inputTokens` 为准） */
  readonly sourceTokensEst?: number
  /** 本地估算的压缩后 token（C1 口径；缺省时以 `outputTokens` 为准） */
  readonly compressedTokensEst?: number
}

/** 压缩成功：摘要 + 冻结文本块（`renderedBlock` 由服务端渲染，客户端逐字节透传）。 */
export interface CompactionCompactedResult {
  readonly kind: 'compacted'
  readonly schemaVersion: number
  readonly algorithmVersion: string
  readonly summary: StructuredCompactionSummary
  /** 固定文本块：客户端不得再格式化、不得改空白，否则前缀缓存失效 */
  readonly renderedBlock: string
  readonly metrics: CompactionMetrics
  readonly billing?: CompactionBilling
  /** 本次结果是 413 二分后的合并产物（两半各自单发、摘要合并），仅用于诊断 */
  readonly bisected?: boolean
}

/**
 * 降级原因：**上层只按这张表**决定「提示什么 + 是否暂停后台压缩」，不再去猜错误码。
 *
 * 每一档对应一种确定的用户可见行为，新增一档就等于新增一种 UX，不是加个字符串。
 */
export type CompactionDegradeReason =
  | 'auth-invalid'          // 401/403：提示重新登录并刷新账户态，本轮降级
  | 'insufficient-credit'   // 402：余额不足，**绝不重发**，该会话本轮暂停后台压缩
  | 'payload-too-large'     // 413：二分后仍过大，本轮降级
  | 'rate-limited'          // 429：本轮降级（退避交给下一轮，不在前台干等）
  | 'server-error'          // 5xx
  | 'timeout'
  | 'network'               // 连不上 / DNS / 断网
  | 'protocol'              // 响应结构不符（schema 校验失败）
  | 'cancelled'             // 用户取消 / 账号切换 / 删会话：不算失败、不重试
  | 'circuit-open'          // 熔断期内直接降级，一条请求都不发
  | 'not-configured'        // 端口未配置或未开启（含 BYOK 未打开「自定义模型压缩」）

/**
 * 本轮降级：语义等同「这个端口此刻不可用」，上层走既有 `contextBudget.ts` 窗口裁剪。
 * 绝不阻塞发送、绝不静默截断当前提问（方案 §2.2 轨道 B）。
 */
export interface CompactionDegradedResult {
  readonly kind: 'disabled'
  readonly reason: CompactionDegradeReason
  /** 可直接展示的一句话（已本地化）；不要在这里塞堆栈或原始响应体 */
  readonly message: string
  /** HTTP 状态码（有的话）：诊断用，不参与 UX 决策 */
  readonly status?: number
  /** 服务端建议的重试间隔（`Retry-After`） */
  readonly retryAfterMs?: number
  /** 鉴权失效（401/403）：上层应触发账户态刷新 */
  readonly authInvalid?: boolean
  /** 该会话本轮暂停后台压缩（402：余额不足，反复重发只会反复被拒） */
  readonly pauseBackgroundForSession?: boolean
}

/**
 * 压缩执行结果：**`kind` 判别式**，采用 C3 的形态而不是 C1 的 `ok: boolean`。
 *
 * 理由：真实语义不止「成功 / 失败」二分 —— 降级要带原因、是否暂停后台、是否鉴权失效、
 * 是否 413 二分合并、计费凭据。`ok` 版本装不下这些，调用方只能去猜字符串，那是漂移的温床。
 */
export type CompactionExecuteResult = CompactionCompactedResult | CompactionDegradedResult

/**
 * @deprecated C1 早期草案的成功分支，**由 `CompactionCompactedResult`（`kind: 'compacted'`）取代**。
 * 保留仅为不打断 C1 单测对旧形状的断言；新代码一律用 `CompactionExecuteResult`。
 * 后续切片删除本类型时，记得同时把用它的用例改到 `kind` 判别式上。
 */
export interface CompactionExecuteSuccess {
  readonly ok: true
  readonly summary: StructuredCompactionSummary
  readonly renderedBlock: string
  readonly algorithmVersion: string
  readonly sourceTokensEst: number
  readonly compressedTokensEst: number
}

/**
 * @deprecated C1 早期草案的失败分支，**由 `CompactionDegradedResult`（`kind: 'disabled'`）取代**
 * （机器码 `CompactionErrorCode` 本身仍然有效，只是不再作为顶层判别式）。
 * 保留仅为不打断 C1 单测；新代码一律用 `CompactionExecuteResult`。
 */
export interface CompactionExecuteFailure {
  readonly ok: false
  readonly code: CompactionErrorCode
  readonly detail?: string
}

// ══════════════════════════════════════════════════════════════════════════════
// §5 端口
// ══════════════════════════════════════════════════════════════════════════════

/**
 * 取消句柄（业务只读，**不拥有** `AbortController` —— 那是装配层的事）。
 *
 * 为什么契约里**故意没有** `signal: AbortSignal`（C3 镜像里有）：
 *   · 契约必须零依赖、且不能让 `@jingluo/core` 为了一个类型被迫依赖 DOM lib
 *     （`AbortSignal` 虽是全局类型不算 import，但 `lib.dom` 一进来，core 就不再是「纯内核」）；
 *   · 谁需要信号谁自己扩：infrastructure 侧声明本地类型
 *     `type AdapterCancellation = CompactionCancellation & { signal: AbortSignal }`，
 *     `NetworkPort` 只认那个本地类型。
 * 因此契约这边**只保留** `cancelled` + `onCancel()`：业务只问「取消了没」和「取消时通知我」。
 */
export interface CompactionCancellation {
  readonly cancelled: boolean
  onCancel(listener: () => void): () => void
}

/** 压缩执行端口 —— 业务层不关心是后端服务还是直连模型。 */
export interface CompactionPort {
  readonly kind: 'backend-service' | 'direct-model' | 'disabled'
  compact(input: CompactionExecuteInput, cancel: CompactionCancellation): Promise<CompactionExecuteResult>
}

/** 端口三态的别名：装配层只说「我要注入哪种端口」，不重复抄字面量联合（避免与 `CompactionPort` 漂移）。 */
export type CompactionPortKind = CompactionPort['kind']

/**
 * B 类派生存储端口 —— 必须显式指名 `scopeId` + `sessionId`，禁止无作用域全表读。
 * 故意没有「局部改字段」的写口：纪元只能整条落盘。
 *
 * 后两个方法是 C2 / S08 的硬需求（对齐 `storage/compaction/shared.ts` 的既有实现）：
 *   · `listEvictable`：低空间回收时**只**给出非活跃会话的 epoch id；
 *     活跃会话（用户正在看的那个）一枚都不给 —— 清掉它等于把正在读的摘要抽走；
 *   · `deleteEpochs`：审计发现的缺口 —— 拿到 `listEvictable` 的 epochId 之后，端口里
 *     **没有按 epoch 删除的口子**，S08 的低空间回收因此接不上（只能整会话 `dropBySession`，
 *     那是「删会话」而不是「回收派生数据」）。作用域必填、返回**实际删除条数**，与既有实现同风格。
 */
export interface CompactionStorePort {
  listBySession(scopeId: string, sessionId: string): Promise<readonly CompactionEpoch[]>
  saveEpoch(epoch: CompactionEpoch): Promise<void>
  markSuperseded(scopeId: string, sessionId: string, epochIds: readonly string[]): Promise<void>
  dropBySession(scopeId: string, sessionId: string): Promise<number>
  /** 低空间回收：返回**非活跃会话**的 epoch id（有序，便于逐字断言）；活跃会话一枚不给 */
  listEvictable(scopeId: string, activeSessionIds: readonly string[]): Promise<readonly string[]>
  /** 按 epoch 删除（S08 回收用）：返回实际删除条数；跨作用域的 id 一律拒绝，不做静默过滤 */
  deleteEpochs(scopeId: string, sessionId: string, epochIds: readonly string[]): Promise<number>
}

// ══════════════════════════════════════════════════════════════════════════════
// §6 端点表（配置的**形状**，不是配置本身）
// ══════════════════════════════════════════════════════════════════════════════

/**
 * `config/endpoints.json` 的 `contextCompaction` 域**规整后的形状**（D06 单一配置真源）。
 *
 * 这里只放形状：读 JSON、校验、失败快、给默认值 —— 全部留在 infrastructure
 * （`resolveContextCompactionEndpoints`）。契约不认识「哪个环境」，也不含任何 URL 字面量；
 * 因为「改超时」应当只改那份 JSON，改代码本身就是第二个真源。
 *
 * 与 JSON 键的映射（解析器照这张表 1:1 转，别自己发明字段语义）：
 *   `baseUrl`       ← `baseUrl`
 *   `apiVersion`    ← `apiV1Prefix`（**整段前缀，含前导 `/`**，当前 `/api/v1`）
 *   `compactPath`   ← `endpoint`（含前导 `/`，当前 `/context/compact`）
 *   `targetMaxTokens` / `timeoutMs` / `retry` / `watermarks` 同名字段直接搬。
 * 请求 URL 的唯一拼接口径：`baseUrl + apiVersion + compactPath`，中间不加任何分隔符
 * （→ `https://apia.ecsafe.cn/api/v1/context/compact`）。
 */
export interface ContextCompactionEndpoints {
  readonly baseUrl: string
  /** 版本前缀，含前导 `/`（例如 `/api/v1`） */
  readonly apiVersion: string
  /** 压缩路由，含前导 `/`（例如 `/context/compact`） */
  readonly compactPath: string
  /** 单次请求期望的摘要长度预算 */
  readonly targetMaxTokens: number
  /** 两档超时：后台预压缩给长档，同步兜底给短档 */
  readonly timeoutMs: { readonly background: number; readonly sync: number }
  /** 重试与熔断参数（指数退避：`baseDelayMs` 起，`maxDelayMs` 封顶，连续 `breakerThreshold` 次失败开闸 `breakerCooldownMs`） */
  readonly retry: {
    readonly maxAttempts: number
    readonly baseDelayMs: number
    readonly maxDelayMs: number
    readonly breakerThreshold: number
    readonly breakerCooldownMs: number
  }
  /** 两条轨道各自的水位触发比例（(0, 1] 区间） */
  readonly watermarks: { readonly backgroundRatio: number; readonly syncRatio: number }
}

// ══════════════════════════════════════════════════════════════════════════════
// §7 四段式装配结果（纯业务内核的对外形状）
// ══════════════════════════════════════════════════════════════════════════════

/** 装配出来的单条消息（四段式拼装的最小单位，内容逐字节来自原文 / 纪元块 / 本轮输入）。 */
export interface ContextAssemblyMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
}

/**
 * 水位档位：比例由 `@jingluo/core/context` 决定，这里的联合类型只说档位名。
 *
 * 权威定义在本文件；`packages/core/src/context/types.ts` 里那份是重导出（该文件负责
 * `export type { CompactionWatermarkLevel, ContextTrimReason } from '@jingluo/contracts/context'`），
 * 两处都写一遍联合字面量就是漂移，别这么干。
 */
export type CompactionWatermarkLevel = 'normal' | 'warn' | 'high' | 'hard'

/** 越线时撞到的闸：tokens / rounds / both；没越线为 none。权威定义同样在本文件（见上）。 */
export type ContextTrimReason = 'none' | 'tokens' | 'rounds' | 'both'

/** 四段式分段结果：段内顺序即消息顺序，`messages` 是四段顺序拼接的结果。 */
export interface ContextAssemblySegments {
  /** Segment 0 · 静态系统前缀 */
  readonly system: readonly ContextAssemblyMessage[]
  /** Segment 1 · 冻结的压缩纪元（追加式，旧块逐字节不变） */
  readonly epochs: readonly ContextAssemblyMessage[]
  /** Segment 2 · 活跃原文窗口（逐字节透传，不改空白与排版） */
  readonly hotWindow: readonly ContextAssemblyMessage[]
  /** Segment 3 · 本轮输入与续写前缀 */
  readonly input: readonly ContextAssemblyMessage[]
}

/** 裁剪统计：给日志 / 诊断看的「本轮裁掉了多少」。 */
export interface ContextAssemblyTrim {
  readonly roundsTotal: number
  readonly roundsKept: number
  readonly roundsDropped: number
  readonly charsBefore: number
  readonly charsAfter: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly maxTokens: number
  readonly maxRounds: number
  readonly reason: ContextTrimReason
}

/** 装配计划摘要：水位、冻结段、锚点 —— 下一轮迟滞的输入与 UI 折叠条的展示依据。 */
export interface ContextAssemblyPlanSummary {
  readonly level: CompactionWatermarkLevel
  readonly usageRatio: number
  readonly roundsTotal: number
  readonly roundsKept: number
  /** 本轮窗口第一轮的首个 turnId；下一轮原样回传它，边界就不移动 */
  readonly anchorTurnId: string | undefined
  /** 应当冻结成新 Epoch 的那一段原文（有序；没越线时为空） */
  readonly frozenTurnIds: readonly string[]
  /** 本轮窗口里真正发送出去的原文 turnId（有序） */
  readonly keptTurnIds: readonly string[]
}

/** 装配结果：`messages` 就是最终请求体的 messages 数组。 */
export interface ContextAssemblyResult {
  readonly messages: readonly ContextAssemblyMessage[]
  readonly segments: ContextAssemblySegments
  /** 实际挂载的纪元（按 Segment 1 顺序） */
  readonly epochs: readonly CompactionEpoch[]
  readonly plan: ContextAssemblyPlanSummary
  readonly trim: ContextAssemblyTrim
}

// ══════════════════════════════════════════════════════════════════════════════
// §8 机器可核对的字段集
// ══════════════════════════════════════════════════════════════════════════════

/**
 * 各契约形状的**字段清单**（运行时可见，`as const` 冻结）。
 *
 * 它解决的是「收口之后怎么确认镜像真的删干净」这个问题：
 *   · 后续切片可以用它做快照断言（"上游多了一个字段" = 契约变了，用例就该红）；
 *   · code review 时不必逐行比对类型定义，读一张表即可看出本文件到底承诺了哪些字段；
 *   · 谁想悄悄在自己的包里加一个"本地字段"，只要对一眼这里就露馅。
 *
 * 顺序即「声明顺序 / 序列化时建议顺序」，不承载语义（唯一例外：`structuredSummary` 的顺序
 * 与 `SUMMARY_SECTION_IDS` 一致，那是界面顺序）。
 */
export const CONTEXT_CONTRACT_KEYS = {
  /** 与 `SUMMARY_SECTION_IDS` 逐项相同（顺序 = 界面顺序） */
  structuredSummary: [
    'establishedFacts',
    'timelineEvents',
    'openThreads',
    'referencedEntities',
    'styleConstraints',
  ],
  compactionEpoch: [
    'epochId',
    'scopeId',
    'sessionId',
    'branchPathHash',
    'coveredTurnIds',
    'startMessageId',
    'endMessageId',
    'level',
    'algorithmVersion',
    'summary',
    'renderedBlock',
    'sourceTokensEst',
    'compressedTokensEst',
    'status',
    'createdAt',
    'schemaVersion',
  ],
  sourceTurn: ['turnId', 'role', 'content', 'attachments'],
  executeInput: [
    'idempotencyKey',
    'scopeId',
    'sessionId',
    'branchPathHash',
    'turns',
    'priorContextHint',
    'targetMaxTokens',
    'mode',
    'locale',
    'schemaVersion',
    'phase',
    'level',
  ],
  metrics: ['inputTokens', 'outputTokens', 'compressionRatio', 'sourceTokensEst', 'compressedTokensEst'],
  compactedResult: [
    'kind',
    'schemaVersion',
    'algorithmVersion',
    'summary',
    'renderedBlock',
    'metrics',
    'billing',
    'bisected',
  ],
  degradedResult: ['kind', 'reason', 'message', 'status', 'retryAfterMs', 'authInvalid', 'pauseBackgroundForSession'],
  storePort: [
    'listBySession',
    'saveEpoch',
    'markSuperseded',
    'dropBySession',
    'listEvictable',
    'deleteEpochs',
  ],
  endpoints: ['baseUrl', 'apiVersion', 'compactPath', 'targetMaxTokens', 'timeoutMs', 'retry', 'watermarks'],
} as const
