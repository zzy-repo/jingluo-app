import { useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText, Button, testId } from '@jingluo/ui-native'

import { EN as COPY_EN, ZH as COPY_ZH } from './legacyImportCopy.js'
import {
  LEGACY_IMPORT_FLOW,
  createImportProgress,
  importLatch,
  useImportLatch,
  useImportProgress,
} from './importProgress.js'
import type { ImportPhase } from './importProgress.js'
import type {
  LegacyBackupImportCapability,
  LegacyBackupImportPreview,
  LegacyBackupImportResult,
} from '../../shell/adapters/legacyBackupImport.js'

interface Props {
  readonly capability?: LegacyBackupImportCapability
  readonly chinese: boolean
  readonly disabled: boolean
  readonly onImported: () => void
}

/** 既有 5 个 id：`tests/unit/settings-legacy-jingluo-import-226.test.mjs` 逐条钉死，一个都不许增删 */
export const LEGACY_JINGLUO_IMPORT_TEST_IDS = Object.freeze({
  section: testId('settings', 'legacyJingluoImport'),
  pick: testId('settings', 'legacyJingluoPick'),
  preview: testId('settings', 'legacyJingluoPreview'),
  merge: testId('settings', 'legacyJingluoMerge'),
  cancel: testId('settings', 'legacyJingluoCancel'),
})

/** 进度面板 / 准备阶段取消按钮的 id：单独的 map，避免动上面那张被钉死的表 */
export const LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS = Object.freeze({
  progress: testId('settings', 'legacyJingluoProgress'),
  stage: testId('settings', 'legacyJingluoStage'),
  cancelPrepare: testId('settings', 'legacyJingluoCancelPrepare'),
})

type Status =
  | { kind: 'invalid' | 'merge-failed' | 'cancelled' | 'busy' }
  | { kind: 'merged'; result: LegacyBackupImportResult }
type ActiveFlow = {
  readonly capability: LegacyBackupImportCapability
  preview: LegacyBackupImportPreview | null
  busy: boolean
  /** 只有准备阶段（`pickPreview`）才有：取消令牌 */
  controller: AbortController | null
}

/**
 * 文案表：`./legacyImportCopy.js`（zh / en 同键，`scripts/check-i18n.mjs` 的
 * `LOCAL_COPY_TABLES` 逐键比对，R1 齐平 / R2 占位符一样照管）。
 *
 * 为什么是「边界内的本地文案表」，不是 `src/i18n/fragments/*.ts`，也不是 `src/i18n/index.js`：
 * 1. **依赖方向**：`apps/mobile/**` 用相对路径去摸 `src/**` 会给 `MONO-CROSS-PKG-REL` 添一条
 *    新边，而该基线**只许降不许升**（红线 3：红就是依赖方向错了，不许抬基线）。做法与
 *    `presentation/wallet/walletCopy.ts` 一致 —— 新文案就近放在自己的边界内，将来并入 i18n
 *    只需把这两张表拷过去，不改任何调用点。
 * 2. 那道桶会连带拉起 zustand 设置服务与诊断上报树 —— 本组件只按 props 的 `chinese` 选语言，
 *    不需要全局 locale；`app/`、`presentation/` 也不该在渲染期连带装一整棵服务。
 * 3. 实测（`settings-legacy-jingluo-import-226.test.mjs`）：换成桶之后该用例直接
 *    `SyntaxError: The requested module 'react' does not provide an export named 'default'`
 *    —— 极简渲染器只给了具名导出的 react 替身，桶里某个依赖要默认导出。本地文案表是
 *    零依赖纯数据，这条用例才跑得起来（也才真的守得住本组件的文案与交互）。
 */
type CopyKey = keyof typeof COPY_ZH
const copyTable = (chinese: boolean): Record<CopyKey, string> =>
  chinese ? COPY_ZH : COPY_EN

/** 最简 `{参数}` 插值：与 `src/i18n/index.ts:formatMessage` 同语义（未命中的占位符原样保留） */
const fill = (template: string, params: Readonly<Record<string, string | number>> = {}): string => {
  let text = template
  for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const text = (
  chinese: boolean,
  key: CopyKey,
  params?: Readonly<Record<string, string | number>>,
): string => fill(copyTable(chinese)[key], params)

const stageCopy: Readonly<
  Record<'reading' | 'unpacking' | 'verifyingManifest' | 'comparing' | 'committing', CopyKey>
> = {
  reading: 'legacyImportStageReading',
  unpacking: 'legacyImportStageUnpacking',
  verifyingManifest: 'legacyImportStageVerifyingManifest',
  comparing: 'legacyImportStageComparing',
  committing: 'legacyImportStageCommitting',
}

const stageCopyKey = (phase: ImportPhase): CopyKey | null => {
  if (!Object.hasOwn(stageCopy, phase)) return null
  return stageCopy[phase as keyof typeof stageCopy]
}

const TRACK_CELLS = 16
const WINDOW_CELLS = 5

/** 本页导入互斥门：旧版备份导入与「导入分享会话」共用一道门（见 `importProgress.ts`） */
const importGate = Object.freeze({
  acquire: (): boolean => importLatch.tryAcquire(LEGACY_IMPORT_FLOW),
  release: (): void => importLatch.release(LEGACY_IMPORT_FLOW),
})

/**
 * 进度条（等宽字符画，不用 `Animated` / `useTokens`：本组件要在极简渲染器里跑）。
 *
 * - 上游真给了 `completed` / `total` → 按真实比例填充（唯一的「确定进度」来源）；
 * - 否则一律不确定进度：**只有时间在走**，窗口位置不代表任何比例，也不出现「%」
 *   （`ShareBrowserDialog` 的滑动块是同一语义，这里只是换成字符画）。
 */
const renderTrack = (completed: number | null, total: number | null, tick: number): string => {
  if (completed !== null && total !== null && total > 0) {
    const filled = Math.min(TRACK_CELLS, Math.max(0, Math.round((TRACK_CELLS * completed) / total)))
    return `${'█'.repeat(filled)}${'░'.repeat(TRACK_CELLS - filled)}`
  }
  const start = tick % (TRACK_CELLS - WINDOW_CELLS)
  return `${'░'.repeat(start)}${'█'.repeat(WINDOW_CELLS)}${'░'.repeat(TRACK_CELLS - WINDOW_CELLS - start)}`
}

export function LegacyJingluoImportSection({ capability, ...props }: Props) {
  return capability ? <ImportControls {...props} capability={capability} /> : null
}

function ImportControls({ capability, chinese, disabled, onImported }: Omit<Props, 'capability'> & {
  readonly capability: LegacyBackupImportCapability
}) {
  const [preview, setPreview] = useState<LegacyBackupImportPreview | null>(null)
  const [busy, setBusy] = useState<'pick' | 'merge' | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const active = useRef<ActiveFlow | null>(null)
  const store = useMemo(() => createImportProgress(), [])
  const progress = useImportProgress(store)
  const heldBy = useImportLatch()
  // 另一条写库的导入（分享链接导入）在跑：谁都不许插一脚
  const blocked = heldBy !== null && heldBy !== LEGACY_IMPORT_FLOW

  useEffect(() => {
    store.connect(capability.progress ?? null)
    return () => {
      store.connect(null)
    }
  }, [capability, store])

  useEffect(() => {
    const flow: ActiveFlow = { capability, preview: null, busy: false, controller: null }
    active.current = flow
    store.reset()
    setPreview(null)
    setBusy(null)
    setStatus(null)
    return () => {
      active.current = null
      flow.controller?.abort()
      if (flow.preview) capability.discard(flow.preview.previewId)
      store.reset()
    }
  }, [capability, store])

  useEffect(
    () => () => {
      store.dispose()
    },
    [store],
  )

  const showProgress = busy !== null || progress.active
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!showProgress) return undefined
    // 只驱动「已用 N 秒」与不确定进度条的走动，250ms 足够且不打断首批渲染
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => {
      clearInterval(timer)
    }
  }, [showProgress])

  const pick = async () => {
    const flow = active.current
    if (!flow || flow.capability !== capability || disabled || flow.busy || flow.preview || blocked) return
    // 单飞：另一条导入流程正在写库时直接让开（并给一句下一步）
    if (!importGate.acquire()) {
      setStatus({ kind: 'busy' })
      return
    }
    const controller = new AbortController()
    flow.controller = controller
    flow.busy = true
    store.reset()
    setBusy('pick')
    setStatus(null)
    try {
      const selected = await capability.pickPreview({ signal: controller.signal })
      if (active.current !== flow) {
        if (selected) capability.discard(selected.previewId)
        return
      }
      if (selected === null) {
        // 系统选择器里点了取消：没有失败，也没写任何东西
        if (controller.signal.aborted) setStatus({ kind: 'cancelled' })
        return
      }
      flow.preview = selected
      setPreview(selected)
    } catch {
      if (active.current === flow) {
        setStatus({ kind: controller.signal.aborted ? 'cancelled' : 'invalid' })
      }
    } finally {
      flow.controller = null
      flow.busy = false
      importGate.release()
      // 兜底：宿主没报终态（老实现 / 端口没接）时，这一轮既然已经结束，进度面板不能继续亮着
      // 「正在比对本机已有数据」——那是一条会一直骗人的假进度。结论文案在 status 里，不在面板里。
      if (store.getSnapshot().active) store.reset()
      if (active.current === flow) setBusy(null)
    }
  }

  /** 取消**准备阶段**（读文件 / 解包 / 校验 / 比对）：清预览态、不放行 merge */
  const cancelPrepare = () => {
    const flow = active.current
    if (!flow || flow.capability !== capability || flow.controller === null) return
    flow.controller.abort()
  }

  const cancel = () => {
    const flow = active.current
    if (!flow || flow.capability !== capability || flow.busy || !preview || flow.preview !== preview) return
    flow.preview = null
    setPreview(null)
    capability.discard(preview.previewId)
  }

  const merge = async () => {
    const flow = active.current
    if (!flow || flow.capability !== capability || disabled || flow.busy || !preview || flow.preview !== preview || blocked) return
    if (!importGate.acquire()) {
      setStatus({ kind: 'busy' })
      return
    }
    flow.busy = true
    flow.preview = null
    setPreview(null)
    store.reset()
    setBusy('merge')
    try {
      const result = await capability.merge(preview.previewId)
      if (active.current !== flow) return
      setStatus({ kind: 'merged', result })
    } catch {
      if (active.current === flow) setStatus({ kind: 'merge-failed' })
      return
    } finally {
      flow.busy = false
      importGate.release()
      // 同 pick：宿主没报终态时也不能让「正在写入并核验」永远亮着
      if (store.getSnapshot().active) store.reset()
      if (active.current === flow) setBusy(null)
    }
    onImported()
  }

  const stageKey = stageCopyKey(progress.phase)
  const elapsedSeconds = progress.startedAt === null ? 0 : Math.max(0, Math.round((now - progress.startedAt) / 1000))
  const countsKnown = progress.completed !== null && progress.total !== null
  return (
    <View style={styles.section} testID={LEGACY_JINGLUO_IMPORT_TEST_IDS.section}>
      <AppText variant="bodyStrong">{text(chinese, 'legacyImportTitle')}</AppText>
      <AppText variant="caption">{text(chinese, 'legacyImportDescription')}</AppText>
      {preview === null ? (
        <Button
          testID={LEGACY_JINGLUO_IMPORT_TEST_IDS.pick}
          label={busy === 'merge' ? text(chinese, 'legacyImportCommitBusy') : text(chinese, 'legacyImportPick')}
          variant="secondary"
          size="l"
          disabled={disabled || busy !== null || blocked}
          onPress={pick}
        />
      ) : (
        <View style={styles.preview} testID={LEGACY_JINGLUO_IMPORT_TEST_IDS.preview}>
          <AppText variant="bodyStrong">{text(chinese, 'legacyImportPreviewTitle')}</AppText>
          <AppText variant="caption">
            {text(chinese, 'legacyImportPreviewCounts', {
              sessions: preview.sessions,
              messages: preview.messages,
              attachments: preview.attachments,
            })}
          </AppText>
          <Button
            testID={LEGACY_JINGLUO_IMPORT_TEST_IDS.merge}
            label={text(chinese, 'legacyImportMerge')}
            variant="primary"
            size="l"
            disabled={disabled || busy !== null || blocked}
            onPress={merge}
          />
          <Button
            testID={LEGACY_JINGLUO_IMPORT_TEST_IDS.cancel}
            label={text(chinese, 'legacyImportCancel')}
            variant="secondary"
            size="l"
            disabled={busy !== null}
            onPress={cancel}
          />
        </View>
      )}
      {showProgress && (
        <View
          style={styles.preview}
          testID={LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS.progress}
          accessibilityRole="progressbar"
          accessibilityLabel={stageKey === null ? text(chinese, 'legacyImportStageUnknown') : text(chinese, stageKey)}
        >
          <AppText variant="caption" tone="secondary" testID={LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS.stage}>
            {stageKey === null ? text(chinese, 'legacyImportStageUnknown') : text(chinese, stageKey)}
          </AppText>
          <AppText variant="mono" tone="secondary">
            {renderTrack(progress.completed, progress.total, Math.floor(now / 250))}
          </AppText>
          <AppText variant="caption" tone="muted">
            {countsKnown
              ? `${text(chinese, 'legacyImportProgressCounts', {
                done: progress.completed ?? 0,
                total: progress.total ?? 0,
              })} · ${text(chinese, 'legacyImportElapsed', { seconds: elapsedSeconds })}`
              : text(chinese, 'legacyImportElapsed', { seconds: elapsedSeconds })}
          </AppText>
          {busy === 'pick' && (
            <AppText variant="caption" tone="muted">{text(chinese, 'legacyImportPrepareHint')}</AppText>
          )}
          {busy === 'pick' && progress.cancellable && (
            <Button
              testID={LEGACY_JINGLUO_IMPORT_PROGRESS_TEST_IDS.cancelPrepare}
              label={text(chinese, 'legacyImportCancelPrepare')}
              variant="secondary"
              size="l"
              onPress={cancelPrepare}
            />
          )}
        </View>
      )}
      {blocked && (
        <AppText variant="caption" tone="warning">{text(chinese, 'legacyImportBusyNotice')}</AppText>
      )}
      {status && (
        <View accessibilityLiveRegion="polite">
          <AppText
            variant="caption"
            tone={status.kind === 'merged'
              ? 'ok'
              : status.kind === 'invalid' || status.kind === 'merge-failed'
                ? 'danger'
                : status.kind === 'busy'
                  ? 'warning'
                  : 'secondary'}
          >
            {status.kind === 'merged'
              ? text(chinese, 'legacyImportMerged', {
                added: status.result.added,
                merged: status.result.merged,
                skipped: status.result.skipped,
              })
              : status.kind === 'invalid'
                ? text(chinese, 'legacyImportInvalid')
                : status.kind === 'merge-failed'
                  ? text(chinese, 'legacyImportMergeFailed')
                  : status.kind === 'busy'
                    ? text(chinese, 'legacyImportBusyNotice')
                    : text(chinese, 'legacyImportCancelledNotice')}
          </AppText>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { padding: 16, gap: 10 },
  preview: { gap: 8 },
})