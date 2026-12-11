/**
 * 「强制阅读 5 秒」的倒计时（旧版 `useForcedReadTimer.ts` 的 RN 版）。
 *
 * 计时口径逐条照搬旧版注释（`AnnouncementPopup.tsx:41-51`）：
 *   · 基准是**弹窗出现那一刻的墙钟**（`startedAt`），剩余 = `5s - (now - startedAt)`；
 *   · 切后台不暂停、也不重来 —— 切出去 8 秒再回来直接算满（`Date.now()` 差值天然满足，
 *     JS 定时器在后台被系统掐掉也不影响：下一次 tick 一算出差值就到位）；
 *   · 读满（`ready`）只回调**一次**，同一个 id 不会重复回调（`finishedIdRef`）。
 *
 * 这里只做「时间」这一件事，不碰存储、不碰已读：写门禁由调用方用业务层的
 * `features/announcements`（`readGate.startGate/finish`）记账。
 */
import { useEffect, useRef, useState } from 'react'

/** 强制阅读时长：5 秒（旧版 `AnnouncementPopup.tsx:27` 「强制阅读 5 秒」/ 业务层 `readGate.GATE_DURATION_MS`） */
export const FORCED_READ_DURATION_MS = 5_000

/** 刷新间隔：只用来把剩余秒数画到按钮上，250ms 足够，不必按帧刷 */
const TICK_MS = 250

export interface ForcedReadCountdown {
  /** 剩余整秒（`ceil`，倒计时期间 5 → 1；读满后为 0；未激活时为 5） */
  readonly remainingSeconds: number
  /** 是否读满（= 旧版的 `ready`，它决定「知道了」能不能按、遮罩能不能关） */
  readonly ready: boolean
}

export interface ForcedReadCountdownOptions {
  /** 当前这条公告的 id；`null` = 还没有候选，不计时 */
  readonly id: string | null
  /** 弹窗是否正在显示 */
  readonly active: boolean
  readonly durationMs?: number
  /** 读满时回调一次（调用方在这里写门禁账） */
  readonly onFinished?: (id: string) => void
}

export const useForcedReadCountdown = (options: ForcedReadCountdownOptions): ForcedReadCountdown => {
  const durationMs = options.durationMs ?? FORCED_READ_DURATION_MS
  const active = options.active && options.id !== null
  const id = options.id
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedAtRef = useRef<number | null>(null)
  const finishedIdRef = useRef<string | null>(null)

  // 每次「换了一条公告 / 重新打开」都从 0 开始按墙钟记；关掉就清基准，下次打开重新算。
  useEffect(() => {
    if (!active) {
      startedAtRef.current = null
      setElapsedMs(0)
      return
    }
    startedAtRef.current = Date.now()
    setElapsedMs(0)
    const timer = setInterval(() => {
      const startedAt = startedAtRef.current
      if (startedAt === null) {
        return
      }
      setElapsedMs(Math.min(durationMs, Math.max(0, Date.now() - startedAt)))
    }, TICK_MS)
    return () => {
      clearInterval(timer)
    }
  }, [active, id, durationMs])

  const ready = active && elapsedMs >= durationMs
  const remainingSeconds = active ? Math.ceil(Math.max(0, durationMs - elapsedMs) / 1000) : durationMs / 1000

  const onFinished = options.onFinished
  useEffect(() => {
    if (!ready || id === null || finishedIdRef.current === id) {
      return
    }
    finishedIdRef.current = id
    onFinished?.(id)
  }, [ready, id, onFinished])

  return { remainingSeconds, ready }
}
