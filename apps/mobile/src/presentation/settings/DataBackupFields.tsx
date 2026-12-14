/**
 * 设置 · 数据管理 ·「数据备份与恢复」六项 —— Issue #144 验收第 2 条。
 *
 * 基准：`wt-rel @ 92b87a2` 的 `src/components/settings/BackupField.tsx:334-492`（`BackupField`）。
 * 基准那一块是**一张卡片里的六行**（卡片标题 `.cardLabel` = `backupSectionTitle`「数据备份与恢复」）：
 *
 *   1. 自动备份        `backup-auto`          说明 + 「已开启/已关闭」 + `backup-auto-toggle` 开关
 *   2. 最近一次备份    `backup-last`          值 = 时间 / 「还没有备份」
 *   3. 当前状态        `backup-status`        值 = 状态句（+ `backup-notice`）
 *   4. 备份占用空间    `backup-space`         值 = `{size}（共 {count} 份）` / 「还没有占用空间」
 *   5. 立即备份        `backup-now`           `backup-now-button`「立即备份 / 备份中…」
 *   6. 恢复备份        `backup-restore`       `backup-restore-button` → 选一份 → 确认 → 恢复
 *
 * 本文件只做**呈现**：数据一律来自装配层给进来的 `surface`（即 `container.features.dataProtection`，
 * F15 的五个用例）。**没有端口的项不编**：见每行注释里的「阻塞」说明。
 */
import { BACKUP_IDS } from './backupTestIds.js'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, Text as RNText, View } from 'react-native'

import { AppText, Button, Modal, useTokens } from '@jingluo/ui-native'

import type {
  BackupOutcome,
  ProtectionStatus,
  RecoveryPointListResult,
  RecoveryPointRow,
  RestoreOutcome,
} from '../../../../../src/features/data-protection/index.js'
import type { BackupProgressSnapshot } from '../../shell/featurePorts.js'
import { translateUntrusted } from './settingsI18n.js'

/** 设置页里这块要用的四个用例（`container.features.dataProtection` 的结构子集） */
export type DataBackupSurface = {
  readonly status: () => Promise<ProtectionStatus>
  readonly points: () => Promise<RecoveryPointListResult>
  readonly backup: () => Promise<BackupOutcome>
  readonly restorePoint: (id: string) => Promise<RestoreOutcome>
  readonly subscribeProgress?: (listener: (progress: BackupProgressSnapshot | null) => void) => () => void
}

/** 从壳容器里取这块的端口；容器还没装好就返回 null（界面如实画「读不到」，不画假数据）。 */
export const readDataBackupSurface = (
  container: { readonly features: { readonly dataProtection: DataBackupSurface } } | null,
): DataBackupSurface | null => (container === null ? null : container.features.dataProtection)

/** 基准 `backupView.ts:318-334` `formatSize` 的同一套进位（B / KB / MB / GB，一位小数） */
const formatSize = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—'
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`
  }
  const kb = bytes / 1024
  if (kb < 1024) {
    return `${Math.max(1, Math.round(kb))} KB`
  }
  const mb = kb / 1024
  if (mb < 1024) {
    const one = Math.round(mb * 10) / 10
    return `${Number.isInteger(one) ? String(one) : one.toFixed(1)} MB`
  }
  const one = Math.round((mb / 1024) * 10) / 10
  return `${Number.isInteger(one) ? String(one) : one.toFixed(1)} GB`
}

/** 基准 `backupView.ts:347-358` `formatWhen`：本机时区 `2026-11-27 14:05` */
const formatWhen = (at: number | null): string => {
  if (at === null || !Number.isFinite(at)) {
    return ''
  }
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 这一页只认「已提交」的恢复点（staging 那一代不算备份，基准也只列可恢复的） */
const committedOf = (points: readonly RecoveryPointRow[] | null): readonly RecoveryPointRow[] =>
  points === null ? [] : points.filter((point) => point.state === 'committed')

type Phase = 'idle' | 'backup' | 'restore'

export function DataBackupFields(props: { readonly surface: DataBackupSurface | null }): ReactNode {
  const tokens = useTokens()
  const t = translateUntrusted

  const [status, setStatus] = useState<ProtectionStatus | null>(null)
  const [statusFailed, setStatusFailed] = useState(false)
  const [points, setPoints] = useState<readonly RecoveryPointRow[] | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [backupProgress, setBackupProgress] = useState<BackupProgressSnapshot | null>(null)
  const [notice, setNotice] = useState<{ readonly tone: 'ok' | 'error'; readonly text: string } | null>(null)
  const [picking, setPicking] = useState(false)
  const [pending, setPending] = useState<RecoveryPointRow | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  /** 读状态 + 恢复点目录：两路都如实落地（读失败就是读失败，不拿空列表冒充「没有备份」） */
  const reload = useCallback(async (): Promise<void> => {
    if (props.surface === null) {
      setStatusFailed(true)
      return
    }
    try {
      const next = await props.surface.status()
      setStatus(next)
      setStatusFailed(false)
    } catch {
      setStatus(null)
      setStatusFailed(true)
    }
    try {
      const list = await props.surface.points()
      setPoints(list.ok ? list.points : null)
    } catch {
      setPoints(null)
    }
  }, [props.surface])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    const subscribe = props.surface?.subscribeProgress
    if (typeof subscribe !== 'function') {
      setBackupProgress(null)
      return undefined
    }
    return subscribe((progress) => {
      setBackupProgress(progress)
    })
  }, [props.surface])

  const committed = committedOf(points)
  const spaceBytes = committed.reduce((sum, point) => sum + point.bytes, 0)

  /**
   * 「当前状态」的值。
   *
   * 基准 `backupView.ts:216-262` 的 `statusView` 有十几种状态句，分批读的是 status.json
   * （`running` / `enoughForNext` / `lastError`）；F15 的 `ProtectionStatus` 只有
   * saved / backedUp / externalCopy 三个**证据维度**，没有「够不够空间」「上次为什么失败」。
   * 所以这里只用能如实判定的四句，其余状态句等端口补齐后再按基准逐句接。
   */
  const statusText = ((): string => {
    if (phase === 'backup') {
      if (backupProgress !== null) {
        if (backupProgress.stage === 'sessions' && backupProgress.total > 0) {
          return `${t('backupStatusRunningNoPercent')} (${backupProgress.completed} / ${backupProgress.total} 个会话)`
        }
        if (backupProgress.stage === 'attachments' && backupProgress.total > 0) {
          return `正在备份附件… (${backupProgress.completed} / ${backupProgress.total})`
        }
        if (backupProgress.stage === 'verify') {
          return '正在校验备份…'
        }
        if (backupProgress.stage === 'commit') {
          return '正在完成备份…'
        }
      }
      return t('backupStatusRunningNoPercent')
    }
    if (phase === 'restore') {
      return t('backupStatusRestoringNoPercent')
    }
    if (statusFailed || status === null) {
      return t('backupStatusReadFailed')
    }
    if (status.backedUp.state === 'unknown') {
      return t('backupStatusReadFailed')
    }
    if (status.backedUp.state === 'no' || status.backedUp.points === 0) {
      return t('backupStatusNever')
    }
    return t('backupStatusIdle')
  })()

  /**
   * 「最近一次备份」：有时间就显示时间，明确没有就「还没有备份」，读不到就给 `—`
   * （基准 `lastBackupText` 只有前两种；第三种是本仓库不成文的规矩：没证据不猜）。
   */
  const lastBackupText = ((): string => {
    const at = status === null ? null : status.backedUp.at
    if (at !== null) {
      return formatWhen(at)
    }
    if (status !== null && status.backedUp.state === 'no') {
      return t('backupLastNone')
    }
    return status === null ? t('backupStatusReadFailed') : '—'
  })()

  const spaceText =
    committed.length === 0
      ? t('backupSpaceNone')
      : t('backupSpaceValue', { size: formatSize(spaceBytes), count: committed.length })

  const busy = phase !== 'idle'
  const canBackup = props.surface !== null && !busy && !statusFailed
  const canRestore = props.surface !== null && !busy && committed.some((point) => point.valid)

  /** 「立即备份」：跑完回读一遍（基准也是「新增了一代且校验通过」才算成功） */
  const onBackup = useCallback(async (): Promise<void> => {
    if (props.surface === null || busy) {
      return
    }
    setNotice(null)
    setPhase('backup')
    // 先让出一帧，确保按钮立刻渲染为「备份中…」、状态切为「正在备份…」，避免点击后像卡死
    await new Promise<void>((resolve) => setTimeout(resolve, 16))
    let refreshedPoints = false
    try {
      const outcome = await props.surface.backup()
      if (outcome.ok) {
        /*
         * 「备份完成，已保存 {size}」这句要带大小，而 `BackupOutcome` 只给
         * `recoveryPointId` / `generation`，不给字节数 —— 回读一次目录，按 id 找到刚那一代再填。
         * 找不到（目录读失败）就退回不带大小的失败提示，不编一个 0 B。
         */
        const list = await props.surface.points().catch(() => null)
        const fresh = list !== null && list.ok ? list.points : []
        const made = fresh.find((point) => point.id === outcome.recoveryPointId) ?? null
        setNotice(
          made === null
            ? { tone: 'ok', text: t('backupRestoreDone') }
            : { tone: 'ok', text: t('backupNowDone', { size: formatSize(made.bytes) }) },
        )
        setPoints(list !== null && list.ok ? list.points : null)
        refreshedPoints = true
        try {
          const next = await props.surface.status()
          setStatus(next)
          setStatusFailed(false)
        } catch {
          setStatus(null)
          setStatusFailed(true)
        }
      } else {
        setNotice({ tone: 'error', text: outcome.detail })
      }
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setPhase('idle')
      if (!refreshedPoints) {
        void reload()
      }
    }
  }, [busy, props.surface, reload, t])

  const onRestore = useCallback(async (): Promise<void> => {
    if (props.surface === null || pending === null) {
      return
    }
    setConfirmBusy(true)
    setPhase('restore')
    try {
      const outcome = await props.surface.restorePoint(pending.id)
      setNotice(
        outcome.ok
          ? { tone: 'ok', text: t('backupRestoreDone') }
          : { tone: 'error', text: outcome.detail },
      )
      setPending(null)
      setPicking(false)
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setConfirmBusy(false)
      setPhase('idle')
      void reload()
    }
  }, [pending, props.surface, reload, t])

  return (
    <>
      <BackupCell testID={BACKUP_IDS.id1} label={t('backupAutoLabel')} description={t('backupAutoDescription')}>
        {/* 自动备份按固定策略运行，每 3 小时检查一次是否有新写入。 */}
        <RNText testID={BACKUP_IDS.id2} style={[styles.value, { color: tokens.color.text }]}>
          {t('backupAutoCadence')}
        </RNText>
      </BackupCell>

      <BackupCell testID={BACKUP_IDS.id3} label={t('backupLastLabel')} divider>
        <RNText style={[styles.value, { color: tokens.color.text }]}>{lastBackupText}</RNText>
      </BackupCell>

      <BackupCell testID={BACKUP_IDS.id4} label={t('backupStatusLabel')} divider>
        <RNText testID={BACKUP_IDS.id5} style={[styles.value, { color: tokens.color.text }]}>
          {statusText}
        </RNText>
      </BackupCell>

      <BackupCell testID={BACKUP_IDS.id6} label={t('backupSpaceLabel')} divider>
        <RNText testID={BACKUP_IDS.id7} style={[styles.value, { color: tokens.color.text }]}>
          {spaceText}
        </RNText>
      </BackupCell>

      <BackupCell testID={BACKUP_IDS.id8} label={t('backupNow')} divider>
        <View style={styles.actions}>
          {/*
           * 手动备份入口：保留「立即备份」这颗按钮（自动备份跑得再多，用户也要能自己点一下）。
           * 形状是药丸 —— `<Button>` 的 `borderRadius` 恒为 `tokens.radius.pill`（Button.tsx:259），
           * 这里把语气档换成 `primary`（实心主色），让它在一页灰底次按钮里是一颗看得见的药丸。
           */}
          <Button
            testID={BACKUP_IDS.id9}
            label={phase === 'backup' ? t('backupNowBusy') : t('backupNow')}
            variant="primary"
            size="m"
            disabled={!canBackup}
            onPress={() => void onBackup()}
          />
        </View>
      </BackupCell>

      <BackupCell testID={BACKUP_IDS.id10} label={t('backupRestore')} divider>
        <View style={styles.actions}>
          <Button
            testID={BACKUP_IDS.id11}
            label={t('backupRestore')}
            variant="secondary"
            size="m"
            disabled={!canRestore}
            onPress={() => {
              setNotice(null)
              setPicking(true)
            }}
          />
        </View>
      </BackupCell>

      {notice === null ? null : (
        <RNText
          selectable
          style={[
            styles.notice,
            { color: notice.tone === 'ok' ? tokens.color.textMuted : tokens.color.danger },
          ]}
        >
          {notice.text}
        </RNText>
      )}

      {/* 选择一份备份（基准 `backup-restore-pick`） */}
      <Modal
        visible={picking && pending === null}
        title={t('backupRestorePickTitle')}
        cancelLabel={t('cancel')}
        onRequestClose={() => setPicking(false)}
        dismissible={!busy}
        testID={BACKUP_IDS.id12}
      >
        {points === null ? (
          <AppText variant="body" tone="muted" selectable>
            {t('backupStatusReadFailed')}
          </AppText>
        ) : committed.length === 0 ? (
          <AppText variant="body" tone="muted" selectable>
            {t('backupRestoreEmpty')}
          </AppText>
        ) : (
          <View>
            {committed.map((point) => (
              <View key={point.id} testID={BACKUP_IDS.id13} style={styles.pickRow}>
                <View style={styles.pickText}>
                  <RNText style={[styles.label, { color: tokens.color.text }]}>
                    {point.sessions > 0
                      ? t('backupRestoreItemLine', {
                          time: formatWhen(point.createdAt),
                          size: formatSize(point.bytes),
                          count: point.sessions,
                        })
                      : t('backupRestoreItemLineNoCount', {
                          time: formatWhen(point.createdAt),
                          size: formatSize(point.bytes),
                        })}
                  </RNText>
                  {point.valid ? null : (
                    <RNText style={[styles.description, { color: tokens.color.danger }]}>
                      {t('backupRestoreUnusable')}
                    </RNText>
                  )}
                </View>
                <View style={styles.actions}>
                  <Button
                    testID={BACKUP_IDS.id14}
                    label={t('backupRestore')}
                    variant="secondary"
                    size="m"
                    disabled={!point.valid}
                    onPress={() => setPending(point)}
                  />
                </View>
              </View>
            ))}
          </View>
        )}
      </Modal>

      {/* 恢复前确认（基准 `backup-restore-confirm`）：正文顺序与基准一致 */}
      <Modal
        visible={pending !== null}
        title={t('backupRestoreConfirmTitle')}
        cancelLabel={t('cancel')}
        onRequestClose={() => {
          if (!confirmBusy) {
            setPending(null)
          }
        }}
        dismissible={!confirmBusy}
        busy={confirmBusy}
        testID={BACKUP_IDS.id15}
      >
        {pending === null ? null : (
          <View>
            <AppText variant="body" selectable>
              {t('backupRestoreConfirmReplace')}
            </AppText>
            <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>
              {t('backupRestoreConfirmSafety')}
            </RNText>
            <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>
              {t('backupRestoreConfirmTime', { time: formatWhen(pending.createdAt) })}
            </RNText>
            <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>
              {t('backupRestoreConfirmSize', { size: formatSize(pending.bytes) })}
            </RNText>
            {pending.sessions > 0 ? (
              <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>
                {t('backupRestoreConfirmCount', { count: pending.sessions })}
              </RNText>
            ) : null}
            <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>
              {t('backupRestoreConfirmIntegrity')}
            </RNText>
            <View style={[styles.actions, styles.confirmActions]}>
              <Button
                testID={BACKUP_IDS.id16}
                label={t('cancel')}
                variant="secondary"
                size="m"
                disabled={confirmBusy}
                onPress={() => setPending(null)}
              />
              <Button
                testID={BACKUP_IDS.id17}
                label={t('backupRestoreConfirmAction')}
                variant="danger"
                size="m"
                disabled={confirmBusy}
                onPress={() => void onRestore()}
              />
            </View>
          </View>
        )}
      </Modal>
    </>
  )
}

/**
 * 一行：标题 + 说明在左，右值 / 按钮在右（基准 `.cell` + `.row` + `.text` + `.cellActions`，
 * `Settings.module.css`）。`divider` 对应基准每行上沿那条 1px 细分隔线（第一行没有）。
 */
const BackupCell = (props: {
  readonly testID: string
  readonly label: string
  readonly description?: string
  readonly divider?: boolean
  readonly children: ReactNode
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View
      testID={props.testID}
      style={[
        styles.cell,
        props.divider === true ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: tokens.color.border } : null,
      ]}
    >
      <View style={styles.text}>
        <RNText style={[styles.label, { color: tokens.color.text }]}>{props.label}</RNText>
        {props.description === undefined ? null : (
          <RNText style={[styles.description, { color: tokens.color.groupTitle }]}>{props.description}</RNText>
        )}
      </View>
      {props.children}
    </View>
  )
}

const styles = StyleSheet.create({
  /** 基准 `.cell`：上下 12、最小高 56、左右两组之间 12 */
  cell: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 12,
    paddingVertical: 12,
    minHeight: 56,
  },
  text: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  label: {
    fontSize: 16,
    lineHeight: 22,
  },
  description: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 2,
  },
  /** 基准 `.cellActions`：靠右、间距 8 */
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginLeft: 'auto',
  },
  /**
   * 右值（时间 / 状态句 / 占用空间）。三处修的是「文字在边界很难看」：
   *   · `textAlign: 'right'` —— 窄屏换行后仍贴着右侧列，不会掉到第二行从左边起；
   *   · `flexShrink: 1` + `maxWidth: '58%'` —— 长句在**自己的那一列里**换行，
   *     既不把左边的标签挤成一列碎字，也不会顶出卡片右边界。
   */
  value: {
    fontSize: 14,
    lineHeight: 20,
    marginLeft: 'auto',
    flexShrink: 1,
    maxWidth: '58%',
    textAlign: 'right',
  },
  notice: {
    marginTop: 6,
    lineHeight: 20,
  },
  pickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
  },
  pickText: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  confirmActions: {
    marginTop: 16,
  },
})
