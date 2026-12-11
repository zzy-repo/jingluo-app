/**
 * W11-08：启动时的「未提交检查点恢复」—— 把 W10-03 的 `recoverInterruptedCheckpoints()`
 * 从「有函数但没人调」接到启动路径上，并把结果**变成界面能显示的事实**。
 *
 * 收的是什么缝：
 *   W10-03 已经能把「上次流式回复写到一半就崩了」的检查点恢复成 `stopped` 态的消息，
 *   并给出盘上那条的字数（`savedChars`）。但它没有任何启动挂载点 —— 用户第二天打开应用，
 *   那条回复永远停在「生成中」，而且没人告诉他盘上究竟存了多少字。
 *
 * 三条口径（每条都有负向对照用例）：
 *   1. **不阻塞启动**：恢复失败只是「这次没接上」，`blocking` 恒 `false`。启动拦截（迁移 / 安全模式）
 *      是另一件事，不能被恢复失败拖住 —— 那会让一次读检查点失败变成「应用进不去」。
 *   2. **失败必须说出来**：抛错不许被吞成「没有待恢复内容」。返回结果里带 `failure` 与一条
 *      `未保存内容可能丢失` 的提示；界面照抄这句话，不许换成「启动完成」。
 *   3. **字数只认盘上那条**：`savedChars` 原样搬运，不补估、不四舍五入；恢复出来的条目
 *      只含 id 与字数（不含正文，脱敏）。
 *
 * 本文件不 import react / react-native / expo，也不 import chat store（store 是 Web 单例、
 * 带 IndexedDB 依赖）：恢复入口以**端口**形式注入，见 {@link registerChatRecoveryPort}。
 */
/**
 * 端口里的一条。字段与根 `src/services/chat/store.ts` 的 `RecoveredCheckpoint` 逐字一致
 * （结构类型，真实实现可以直接注入）。
 *
 * 为什么写成结构类型、不 import 那个文件：`store.ts` 是**另一个包**的内部文件，`apps/mobile`
 * 每 import 一次就多一条越过包边界的相对 import（#import 收口切片之前，这一条是 shell-core
 * 作用域里最后一条「只借一个类型」的越界边）；而且它连带 zustand 与 `chat/db.ts`（idb），
 * 借个类型却把整条依赖拖进来不划算。同 `apps/mobile/src/presentation/chat/checkpointRecovery.ts`
 * 的 `InterruptedCheckpointView` 口径（那边早就这么做了）。
 */
export type RecoveryCheckpointView = {
  readonly messageId: string
  readonly sessionId: string
  /** 盘上那条检查点的字数：不补估、不按内存算 */
  readonly savedChars: number
}

/**
 * 界面要显示的一条：哪条消息、属于哪个会话、盘上存了多少字。
 * 故意**不含正文** —— 启动恢复的提示只需要「有几条、多少字」，正文由聊天页自己读。
 */
export type RecoveredEntry = {
  readonly messageId: string
  readonly sessionId: string
  readonly savedChars: number
}

/** 恢复端口的形状：与 `store.recoverInterruptedCheckpoints()` 完全同形，可以直接包起来注册。 */
export type ChatRecoveryPort = () => Promise<readonly RecoveryCheckpointView[]>

/**
 * 进程级注册点（零实现）。装配入口在拿到 chat store 之后调一次：
 *   `registerChatRecoveryPort(() => recoverInterruptedCheckpoints())`
 * 没注册 = 如实报 `not-wired`（并显示「未保存内容可能丢失」），不是「没有待恢复内容」。
 */
let recoveryPort: ChatRecoveryPort | null = null

export const registerChatRecoveryPort = (port: ChatRecoveryPort | null): void => {
  recoveryPort = port
}

export const registeredChatRecoveryPort = (): ChatRecoveryPort | null => recoveryPort

/** 失败时界面必须原样显示的那句话。测试与报告都引用这个常量，避免两处措辞各写一遍。 */
export const UNSAVED_MAY_BE_LOST = '启动恢复没能执行：上次中断的回复可能没有保存，未保存内容可能丢失'

export const STARTUP_RECOVERY_STATUSES = ['recovered', 'clear', 'not-wired', 'failed'] as const
export type StartupRecoveryStatus = (typeof STARTUP_RECOVERY_STATUSES)[number]

export type StartupRecoveryNotice = {
  readonly level: 'info' | 'warning'
  readonly text: string
}

export type StartupRecoveryReport = {
  readonly status: StartupRecoveryStatus
  /** 逐条：消息 id / 会话 id / 盘上字数。顺序与端口给出的顺序一致。 */
  readonly recovered: readonly RecoveredEntry[]
  /** 恢复出来的总字数（= 各条 `savedChars` 之和；没有条目时为 0）。 */
  readonly totalSavedChars: number
  /** 端口给了但形状不认识、因而被丢掉的行数（不静默：这是「有东西没恢复」的证据）。 */
  readonly dropped: number
  /** 失败原因；`status` 为 `failed` / `not-wired` 时非 null。 */
  readonly failure: { readonly code: string; readonly message: string } | null
  /** 恒为 false：恢复失败不许挡住启动（迁移 / 安全模式才是挡启动的理由）。 */
  readonly blocking: false
  /** 给界面的一句话；`clear` 时为 null。 */
  readonly notice: StartupRecoveryNotice | null
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : 'recovery-failed'
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * 把端口的行规整成界面视图。形状不认识的行**丢掉并计数**（`dropped`），
 * 不猜字段、不把 `undefined` 当 0 —— 一个字都没存的行不该显示成「已保存 0 字」。
 */
const normalize = (
  raw: readonly RecoveryCheckpointView[],
): { readonly entries: readonly RecoveredEntry[]; readonly dropped: number } => {
  const entries: RecoveredEntry[] = []
  let dropped = 0
  for (const item of raw) {
    const row = item as { messageId?: unknown; sessionId?: unknown; savedChars?: unknown } | null
    if (
      row === null ||
      typeof row !== 'object' ||
      typeof row.messageId !== 'string' ||
      row.messageId.length === 0 ||
      typeof row.sessionId !== 'string' ||
      row.sessionId.length === 0 ||
      !isCount(row.savedChars) ||
      row.savedChars <= 0
    ) {
      dropped += 1
      continue
    }
    entries.push({ messageId: row.messageId, sessionId: row.sessionId, savedChars: row.savedChars })
  }
  return { entries, dropped }
}

/**
 * 跑一次启动恢复。**永不抛错**（调用方在根布局里，抛出去就是白屏）。
 *
 * `deps.recover` 显式给了就用手上的（测试 / 别处装配）；`undefined` 时回落到注册端口；
 * 显式给 `null` 表示「这次没有 chat store」，同样报 `not-wired`。
 */
export const runStartupRecovery = async (
  deps: { readonly recover?: ChatRecoveryPort | null } = {},
): Promise<StartupRecoveryReport> => {
  const recover = deps.recover === undefined ? recoveryPort : deps.recover
  if (recover === null) {
    return {
      status: 'not-wired',
      recovered: [],
      totalSavedChars: 0,
      dropped: 0,
      failure: {
        code: 'recovery-not-wired',
        message: '启动恢复端口未接线（chat store 未装配）：本次启动没有检查任何未提交的回复',
      },
      blocking: false,
      notice: { level: 'warning', text: UNSAVED_MAY_BE_LOST },
    }
  }

  let raw: readonly RecoveryCheckpointView[]
  try {
    raw = await recover()
  } catch (error) {
    // 失败关闭：不折成「没有待恢复内容」的安静成功，而是带原因 + 那条明确的丢失提示。
    return {
      status: 'failed',
      recovered: [],
      totalSavedChars: 0,
      dropped: 0,
      failure: { code: errorCode(error), message: errorMessage(error) },
      blocking: false,
      notice: { level: 'warning', text: `${UNSAVED_MAY_BE_LOST}（${errorMessage(error)}）` },
    }
  }

  if (!Array.isArray(raw)) {
    return {
      status: 'failed',
      recovered: [],
      totalSavedChars: 0,
      dropped: 0,
      failure: { code: 'recovery-invalid-result', message: `恢复端口返回的不是数组（${typeof raw}）` },
      blocking: false,
      notice: { level: 'warning', text: UNSAVED_MAY_BE_LOST },
    }
  }

  const { entries, dropped } = normalize(raw)
  const totalSavedChars = entries.reduce((sum, entry) => sum + entry.savedChars, 0)
  if (entries.length === 0) {
    return {
      status: 'clear',
      recovered: [],
      totalSavedChars: 0,
      dropped,
      failure: null,
      blocking: false,
      // 丢掉的行也要说出来：那是「有东西没恢复」，不是「什么都没有」。
      notice: dropped > 0 ? { level: 'warning', text: `有 ${dropped} 条待恢复记录形状不认识，已跳过（未保存内容可能丢失）` } : null,
    }
  }
  const droppedNote = dropped > 0 ? `；另有 ${dropped} 条形状不认识已跳过` : ''
  return {
    status: 'recovered',
    recovered: entries,
    totalSavedChars,
    dropped,
    failure: null,
    blocking: false,
    notice: {
      level: 'info',
      text: `已恢复 ${entries.length} 条中断的回复（盘上共 ${totalSavedChars} 字）${droppedNote}`,
    },
  }
}
