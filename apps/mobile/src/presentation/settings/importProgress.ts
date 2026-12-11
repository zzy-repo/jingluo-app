/**
 * 「旧版鲸落备份导入」的进度模型 + 设置页导入互斥门（工作包 G）。
 *
 * 与 `shell/adapters/legacyBackupImport.ts` 的分工（一条不许越界）：
 * 1. **适配器只报事实**：它在真实阶段的起止点推 `LegacyImportProgressEvent`（读取 / 解包 /
 *    核对清单 / 比对已有数据 / 提交 / 完成 / 失败 / 已取消），不知道界面要显示哪句话，
 *    也不做限频（它不认识 React）；
 * 2. **本文件只做聚合**：阶段枚举、已完成条数（或字节）、开始时间、限频通知、结束时清空。
 *    不碰 IO、不碰 RN、不 import `packages/*` —— 纯逻辑，单测见
 *    `tests/unit/settings-import-progress.test.mjs`；
 * 3. **界面只读快照**：`useImportProgress(store)` 拿 `ImportProgressSnapshot`，绝不自己算百分比。
 *
 * 依赖方向：presentation 依赖 shell（既有方向，`LegacyJingluoImportSection.tsx` 一直这样取类型）；
 * 反向不行，所以阶段枚举在适配器那边另有一份「事实名」，映射表 `IMPORT_PHASE_OF_LEGACY` 在这里，
 * 适配器一行都不用改就能加新阶段（未知阶段一律忽略，不猜）。
 *
 * 「不出现假百分比」的机械保证：`completed` / `total` 只有**上游真给了数字**时才非 null；
 * 任一为 null 时界面画不确定进度（滑动窗口），绝不用 0 条 / 0% 冒充「还没读到」。
 * 终态与 idle 一律清空条数与开始时间，避免把上一轮的「12/30」继续画在屏幕上。
 */
import { useEffect, useState } from 'react'

import type {
  LegacyImportPhase,
  LegacyImportProgressEvent,
  LegacyImportProgressPort,
} from '../../shell/adapters/legacyBackupImport.js'

export const IMPORT_PHASES = [
  'idle',
  'reading',
  'unpacking',
  'verifyingManifest',
  'comparing',
  'committing',
  'done',
  'failed',
  'cancelled',
] as const
export type ImportPhase = (typeof IMPORT_PHASES)[number]
export type ImportTerminalPhase = Extract<ImportPhase, 'done' | 'failed' | 'cancelled'>

const TERMINAL_PHASES: readonly ImportPhase[] = ['done', 'failed', 'cancelled']
const isTerminal = (phase: ImportPhase): phase is ImportTerminalPhase =>
  TERMINAL_PHASES.includes(phase)

/**
 * 适配器的事实阶段 → 界面阶段。
 *
 * `prepared` = 准备阶段结束（预览已就绪）：进度清空，界面改看预览块 —— 这不是「导入完成」，
 * 所以映射成 `idle` 而不是 `done`。`committing` 一个阶段同时覆盖「写入」与「回读核验」：
 * 桥层把两件事放在同一个事务里（`manualBackupMerge.ts` 的 `runInTransaction` + `verifyTargetReadBack`），
 * 中间没有任何可观察的分界点 —— 拆成两阶段就只能是编的。
 */
export const IMPORT_PHASE_OF_LEGACY: Readonly<Record<LegacyImportPhase, ImportPhase>> = Object.freeze({
  reading: 'reading',
  unpacking: 'unpacking',
  'verifying-manifest': 'verifyingManifest',
  comparing: 'comparing',
  committing: 'committing',
  prepared: 'idle',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
})

export type ImportProgressSnapshot = Readonly<{
  phase: ImportPhase
  /** 已完成条数或字节。**上游没给就是 null**，界面不许当 0 用。 */
  completed: number | null
  /** 总量（条数或字节）。**上游没给就是 null**。 */
  total: number | null
  /** 本轮开始的时刻（毫秒）；未开始 / 已结束为 null */
  startedAt: number | null
  /** 快照时刻（限频后与最近一次真实事件对齐） */
  updatedAt: number
  /** 准备阶段可取消；提交阶段（`committing`）恒为 false —— 按钮据此换成「正在核验/提交」 */
  cancellable: boolean
  /** 有导人在跑（活动态）；终态与 idle 都是 false */
  active: boolean
}>

export type ImportProgressUpdate = Readonly<{
  phase: ImportPhase
  completed?: number | null
  total?: number | null
}>

export interface ImportProgressStore {
  /** `useSyncExternalStore` 的快照位（引用稳定：只在真的变了的时候换对象） */
  getSnapshot(): ImportProgressSnapshot
  /** `useSyncExternalStore` 的订阅位；返回退订函数 */
  subscribe(listener: () => void): () => void
  /** 接上适配器进度源（幂等：先退订上一条）；传 null/undefined 等于断开 */
  connect(port: LegacyImportProgressPort | null | undefined): void
  /** 直接报一次阶段（B/E 拿到条数/字节时用这个补 `completed` / `total`） */
  report(update: ImportProgressUpdate): void
  /** 结束并清空计数（done / failed / cancelled） */
  finish(phase: ImportTerminalPhase): void
  /** 把适配器事件翻成快照（`connect` 内部用；单测直接调它，不必搭假端口） */
  apply(event: LegacyImportProgressEvent): void
  /** 回到 idle（重新开始 / 准备阶段结束 / 卸载时调用） */
  reset(): void
  /** 停掉定时器、断开事件源、清空订阅者 */
  dispose(): void
}

/** 限频窗口：阶段文字变化不追求帧级实时，100ms 足够，且能挡住「一次解包推几百条」的抖动 */
export const IMPORT_PROGRESS_THROTTLE_MS = 100

type Timer = ReturnType<typeof setTimeout>

const idleSnapshot = (at: number): ImportProgressSnapshot =>
  Object.freeze({
    phase: 'idle',
    completed: null,
    total: null,
    startedAt: null,
    updatedAt: at,
    cancellable: false,
    active: false,
  })

export const createImportProgress = (
  options: {
    readonly now?: () => number
    readonly throttleMs?: number
    /** 测试注入：默认 `setTimeout`；注入后可用假时钟同步验证限频，不靠真实等待 */
    readonly schedule?: (run: () => void, ms: number) => Timer
    readonly cancelSchedule?: (timer: Timer) => void
  } = {},
): ImportProgressStore => {
  const now = options.now ?? Date.now
  const throttleMs = Math.max(0, options.throttleMs ?? IMPORT_PROGRESS_THROTTLE_MS)
  const schedule = options.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const cancelSchedule = options.cancelSchedule ?? ((timer: Timer) => clearTimeout(timer))

  let state = idleSnapshot(now())
  let connected: (() => void) | null = null
  let timer: Timer | null = null
  let pending = false
  let live = true
  const listeners = new Set<() => void>()

  const publish = (): void => {
    state = Object.freeze({ ...state, updatedAt: now() })
    for (const listener of [...listeners]) listener()
  }

  const clearTimer = (): void => {
    if (timer === null) return
    cancelSchedule(timer)
    timer = null
  }

  const flush = (): void => {
    timer = null
    if (!pending || !live) return
    pending = false
    publish()
  }

  const requestPublish = (immediate: boolean): void => {
    if (!live) return
    if (immediate || throttleMs === 0) {
      clearTimer()
      pending = false
      publish()
      return
    }
    pending = true
    timer ??= schedule(flush, throttleMs)
  }

  const nextState = (update: ImportProgressUpdate): ImportProgressSnapshot => {
    const terminal = isTerminal(update.phase)
    const active = !terminal && update.phase !== 'idle'
    return Object.freeze({
      phase: update.phase,
      // 结束时清空：终态 / idle 都不留条数与开始时间
      completed: active ? update.completed ?? null : null,
      total: active ? update.total ?? null : null,
      startedAt: active ? state.startedAt ?? now() : null,
      updatedAt: state.updatedAt,
      cancellable: active && update.phase !== 'committing',
      active,
    })
  }

  const applyUpdate = (update: ImportProgressUpdate, forceImmediate = false): void => {
    if (!live) return
    const wasActive = state.active
    const next = nextState(update)
    if (next.phase === state.phase && next.completed === state.completed && next.total === state.total) return
    state = next
    // 阶段第一次出现必须立刻可见（用户按下按钮就要看到「正在读取」），
    // 同阶段的计数抖动才走限频窗口。
    requestPublish(forceImmediate || !wasActive || !next.active)
  }

  const applyEvent = (event: LegacyImportProgressEvent): void => {
    // 未知阶段不猜：直接忽略，等适配器承认了新阶段、这里补上映射再说
    if (!Object.hasOwn(IMPORT_PHASE_OF_LEGACY, event.phase)) return
    applyUpdate({
      phase: IMPORT_PHASE_OF_LEGACY[event.phase],
      completed: event.completed,
      total: event.total,
    })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    connect(port) {
      connected?.()
      connected = null
      if (port === null || port === undefined) return
      connected = port.subscribe(applyEvent)
    },
    report(update) {
      applyUpdate(update)
    },
    finish(phase) {
      applyUpdate({ phase }, true)
    },
    apply: applyEvent,
    reset() {
      if (!live) return
      clearTimer()
      pending = false
      if (!state.active && state.phase === 'idle' && state.startedAt === null) return
      state = idleSnapshot(now())
      publish()
    },
    dispose() {
      live = false
      clearTimer()
      pending = false
      connected?.()
      connected = null
      listeners.clear()
    },
  }
}

/**
 * React 侧只读快照。
 *
 * 为什么不用 `useSyncExternalStore`：`store.getSnapshot` / `store.subscribe` 已经按它的契约写好
 * （引用稳定 + 退订函数），React 19 的 hook 可直接接；但本组件还要在单测的极简渲染器里跑，
 * 那套夹具只实现 useState/useEffect。这里用「订阅 + setState」的等价写法，两条路都能走。
 */
export const useImportProgress = (store: ImportProgressStore): ImportProgressSnapshot => {
  const [snapshot, setSnapshot] = useState<ImportProgressSnapshot>(() => store.getSnapshot())
  useEffect(() => {
    setSnapshot(store.getSnapshot())
    return store.subscribe(() => setSnapshot(store.getSnapshot()))
  }, [store])
  return snapshot
}

// ─────────────────────────── 导入互斥门（单飞） ───────────────────────────

/** 设置页会写主库的两条导入流程。两条同时跑 = 并发写同一个库，所以共用一道门。 */
export type ImportFlow = 'legacy-backup' | 'share-link'
export const LEGACY_IMPORT_FLOW: ImportFlow = 'legacy-backup'
export const SHARE_IMPORT_FLOW: ImportFlow = 'share-link'

export interface ImportLatch {
  /** 拿到门就返回 true；被**另一条**流程占着返回 false（同一条流程重复取是幂等的，计数 +1） */
  tryAcquire(flow: ImportFlow): boolean
  /** 只释放自己持有的那一层；不是持有者就什么都不做 */
  release(flow: ImportFlow): void
  getSnapshot(): ImportFlow | null
  subscribe(listener: () => void): () => void
}

export const createImportLatch = (): ImportLatch => {
  let held: { readonly flow: ImportFlow; count: number } | null = null
  const listeners = new Set<() => void>()
  const publish = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    tryAcquire(flow) {
      if (held === null) {
        held = { flow, count: 1 }
        publish()
        return true
      }
      if (held.flow !== flow) return false
      held = { flow, count: held.count + 1 }
      return true
    },
    release(flow) {
      if (held === null || held.flow !== flow) return
      if (held.count > 1) {
        held = { flow, count: held.count - 1 }
        return
      }
      held = null
      publish()
    },
    getSnapshot: () => held?.flow ?? null,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** 全 App 一道门：旧版备份导入与「导入分享会话」互斥，谁也不许在另一条写库时插一脚 */
export const importLatch = createImportLatch()

/** 当前持有者（界面上「另一项导入正在进行」的置灰依据） */
export const useImportLatch = (): ImportFlow | null => {
  const [holder, setHolder] = useState<ImportFlow | null>(() => importLatch.getSnapshot())
  useEffect(() => {
    setHolder(importLatch.getSnapshot())
    return importLatch.subscribe(() => setHolder(importLatch.getSnapshot()))
  }, [])
  return holder
}