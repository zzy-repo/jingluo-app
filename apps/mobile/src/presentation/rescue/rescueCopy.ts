/**
 * 救援页 / 启动失败页的**用户可见文案**（规格 docs/product/FILE-STORAGE-UX-SPEC.md §3 §6）。
 *
 * 纪律：
 *   · 默认可见的每一句话都从这里出，页面文件里不手写中文 JSX 文本，机检才查得住；
 *   · 诊断展示与复制均由结构化诊断报告提供；这里不读取原始错误或日志。
 *   · 不出现「卸载重装」「重装」，只给正向提示：请先不要卸载应用，卸载会清除本机聊天记录；
 *   · 纯数据 + 纯函数，不 import react-native，裸 node 可加载（`tests/unit/ux-rescue-*.test.mjs`）。
 */
import type { StartupRecoveryReport } from '../../shell/startupRecovery'

export const RESCUE_COPY = {
  /** 标题（装配失败 / 恢复入口共用，用户不需要区分两种内部状态） */
  title: '应用暂时无法启动',
  reassure: '别担心，你的聊天记录没有被删除。',
  nextStep: '请重试；如果仍然失败，可以复制下方的诊断信息，再自行发给我们。',
  keepInstalled: '请先不要卸载应用，卸载会清除本机聊天记录。',
  retry: '重试',
  retryHint: '重试不会删除你的任何记录。',
  viewOnly: '先查看聊天记录（暂时不能修改）',
  viewOnlyUnavailable: '现在还看不了聊天记录，请先点「重试」。',
  androidVersionFallback: {
    title: '想回到上一个版本？',
    unavailable: '目前无法安全地退回更新前的版本。旧版即使能安装，也可能读不了你现有的聊天记录。',
    keepData: '请保留当前安装，不要卸载应用、不要清除应用数据，也不要自行安装旧版或来路不明的安装包。',
    support: '请复制下方的诊断信息并联系官方支持。如果官方提供版本更高、与当前安装匹配且兼容现有聊天记录的救援版本，再按官方指引覆盖更新。',
  },
  backupRecovery: {
    backupTime: (time: string) => `备份时间：${time}`,
    start: '从这份备份恢复',
    confirmWarning: '只能恢复到这份备份创建时的聊天记录。之后的消息不在备份里。确定要继续吗？',
    confirm: '确认恢复',
    cancel: '取消',
    busy: '正在恢复备份…',
    failed: '没能从这份备份恢复。你可以再次尝试，或复制下方的诊断信息联系支持。',
  },
  /** 按失败原因分类的一句话 */
  reason: {
    legacyUnconfirmed:
      '暂时无法确认这台手机上有没有旧版聊天记录，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
    legacyUnreadable:
      '旧版聊天记录暂时读不出来，所以应用先不继续启动，也没有新建任何空白记录。请点「重试」；如果仍然不行，请完全关闭应用后重新打开。',
    /**
     * 旧 IDB 迁移**被拒 / 搬数据失败**（W17-Lane1：`legacy-migration-incomplete`）。
     *
     * 与上面两档的区别是「有没有旧数据」已经确定了：确实有，只是没搬完。所以这句话必须
     * 说清三件事——旧数据还在（没删、没改动）、要先导出备份、别卸载/别清数据；
     * 并且**不承诺重试就会好**（字段形状对不上这类问题重试一百次也一样）。
     */
    /**
     * 暂时读不到旧库，**但盘上有一份旧版自动备份**（`legacy-store-*-backup-available`）。
     *
     * 单独一档的理由：这一档用户**有得选**（恢复那份备份 / 先重试），而 `legacyUnconfirmed`
     * 只说「无法确认」+ 重试。折进去等于把唯一的出路藏起来 —— vc52 现场就是这样：
     * 业务层已经判定「有备份、让用户选择」，页面上却只有一个重试按钮，
     * 备份时间只出现在折叠诊断里。
     *
     * 三条不许省的话：备份只到导出那一刻（之后的聊天不在里面）、应用没开新库也没建空记录、
     * 别卸载。
     */
    legacyBackupAvailable:
      '旧版聊天记录暂时读不出来，不过手机里还留着一份以前自动导出的备份。请先点「重试」；如果还是不行，请先不要卸载应用——那份备份还在，可以用它把记录找回来。要注意的是，备份只到它导出的那个时间点，之后的消息不在里面。在你做出选择之前，应用不会打开或新建任何库，也不会写下任何空白记录。',
    legacyMigrationIncomplete:
      '检测到旧数据但迁移未完成。旧数据仍原样留在本机：没有删除、也没有改动任何一条会话；迁移完成之前不会进入主界面。请先不要卸载应用，也不要清除浏览器数据或本机应用数据——否则这份旧数据就真的取不出来了。请保留下面这段诊断信息，用它联系我们，我们帮你把它们取出来。',
    generic: '应用启动时遇到了问题，我们没有改动你的任何记录。',
  },
  fold: {
    toggleClosed: '查看技术与诊断信息',
    toggleOpen: '收起技术与诊断信息',
    copy: '复制诊断信息',
    copied: '已复制，可以粘贴发给我们。',
    copying: '正在复制诊断信息…',
    copyFailed: '没能复制诊断信息。你可以重试，或展开查看并手动选择。',
    copyUnavailable: '当前无法使用剪贴板。你可以展开查看诊断信息。',
  },
  /** 启动恢复没能执行 / 有记录没能恢复：统一说这一句 */
  unfinished: '上次操作没有完全结束，应用会自动处理，请先不要卸载应用。',
  versionTooNew: {
    title: '需要升级应用',
    body: '你的聊天记录来自更新的版本，请先升级应用再打开。记录没有丢失。',
    hint: '为保护你的聊天记录，当前版本不会修改任何记录。',
    retry: '升级后重试',
  },
  readOnly: {
    banner: '当前只能查看聊天记录，修改、导入、删除暂时不可用。',
    openBackup: '打开「数据管理」（仅查看）',
    exit: '退出查看模式并重试',
  },
} as const

export const rescueClipboardCopy = (locale: string) => /^zh(?:-|$)/i.test(locale)
  ? {
      copy: RESCUE_COPY.fold.copy,
      copying: RESCUE_COPY.fold.copying,
      copied: RESCUE_COPY.fold.copied,
      failed: RESCUE_COPY.fold.copyFailed,
      unavailable: RESCUE_COPY.fold.copyUnavailable,
      toggleOpen: RESCUE_COPY.fold.toggleOpen,
      toggleClosed: RESCUE_COPY.fold.toggleClosed,
    }
  : {
      copy: 'Copy diagnostics',
      copying: 'Copying diagnostics…',
      copied: 'Diagnostics copied. You can paste them to share.',
      failed: 'Could not copy diagnostics. Try again, or expand to select them manually.',
      unavailable: 'The clipboard is unavailable. You can expand to view diagnostics.',
      toggleOpen: 'Hide technical diagnostics',
      toggleClosed: 'View technical diagnostics',
    }

export type RescueReasonKind =
  | 'legacy-unconfirmed'
  | 'legacy-unreadable'
  | 'legacy-backup-available'
  | 'legacy-migration-incomplete'
  | 'generic'

/**
 * 「旧 IDB → 主库」迁移没搬完的失败码（W17-Lane1）。
 *
 * 为什么单独一个码而不是复用 `legacy-store-*`：那一族说的是「旧库读不出来 / 版本不认识」，
 * 用户能做的事是重试或重开；这一码说的是「旧库读得出、数据也认得出，但有一部分搬不进主库」，
 * 用户要做的事是**先导出备份**。两件事混在一句话里，等于把「备份」这条唯一的出路藏掉了。
 *
 * 这个字符串是唯一的真源：`_layout` 抛的 {@link LegacyMigrationIncompleteError} 用它当 `code`，
 * `classifyRescueReason` 也认它 —— 两边各写一份字面量就会在改名时静默退回「通用故障」文案。
 */
export const LEGACY_MIGRATION_INCOMPLETE_CODE = 'legacy-migration-incomplete'

/**
 * 迁移没搬完时抛出的错误（`ShellResult.failure.code` 取自 `error.code`，见 `bootController.ts`）。
 *
 * `detail`（哪张表、哪个字段搬不动）进 `message`，但不进入用户可复制的诊断，
 * 默认可见的那一句仍然只从 `RESCUE_COPY.reason` 出。
 */
export class LegacyMigrationIncompleteError extends Error {
  readonly code = LEGACY_MIGRATION_INCOMPLETE_CODE
  readonly outcome: 'refused' | 'failed'

  constructor(input: { readonly outcome: 'refused' | 'failed'; readonly detail: string }) {
    super(input.detail)
    this.name = 'LegacyMigrationIncompleteError'
    this.outcome = input.outcome
  }
}

/** 迁移结局（refused / failed）→ 抛给启动链的错误。`_layout` 只调这一个函数，不自己拼错误。 */
export const legacyMigrationIncompleteError = (outcome: {
  readonly status: 'refused' | 'failed'
  readonly message: string
}): LegacyMigrationIncompleteError =>
  new LegacyMigrationIncompleteError({ outcome: outcome.status, detail: outcome.message })

const LEGACY_PREFIX = 'legacy-store-'
const LEGACY_UNREADABLE_CODES: readonly string[] = ['legacy-store-unreadable', 'legacy-store-version-unknown']

/**
 * 「旧库读不到，但盘上还有一份旧版自动备份」的码尾巴（见 `firstRunChoice.ts` 的
 * `legacy-store-${machineReason}-backup-available`）。
 *
 * 为什么按**后缀**认而不是逐个枚举全码：前缀里那段 `machineReason` 是上游原因码，
 * 会随探测细化而增加；把 `unreadable / version-unknown / probe-failed …` 每种与
 * `-backup-available` 的组合都写进来，等于每加一个原因码就静默漏一档文案。
 */
const BACKUP_AVAILABLE_SUFFIX = '-backup-available'

/**
 * 按 `BootDatabaseRefusedError.code` 分类（`legacy-store-capability-blocked` / `-unreadable` /
 * `-version-unknown` / `-probe-failed` …）。`legacy-store-` 开头但没见过的新码，按「无法确认」归类：
 * 对用户的动作一样（重试 / 重新打开），也不会把它说成通用故障。
 *
 * 注意：这两类文案**不许**再引导「先去导入旧版备份」——救援态数据库根本没打开（`startupSequence.ts` 的 blocked 分支
 * `container: null`），「聊天记录与备份」页拿不到容器，导入写不了库，那句话兑现不了。
 */
export const classifyRescueReason = (code: string | null): RescueReasonKind => {
  // 先判迁移未完成：它不以 `legacy-store-` 开头，落到下面的前缀分支就会被当成通用故障。
  if (code === LEGACY_MIGRATION_INCOMPLETE_CODE) return 'legacy-migration-incomplete'
  if (code === null || !code.startsWith(LEGACY_PREFIX)) return 'generic'
  // 「盘上还有一份自动备份」先于可读性判断：它改变的是用户**能做什么**（可以恢复），
  // 而不只是读不出来的程度。折进 legacy-unconfirmed 等于让页面只剩一个「重试」，
  // 把唯一的出路藏起来 —— vc52 现场就是这个症状。
  if (code.endsWith(BACKUP_AVAILABLE_SUFFIX)) return 'legacy-backup-available'
  return LEGACY_UNREADABLE_CODES.includes(code) ? 'legacy-unreadable' : 'legacy-unconfirmed'
}

export const rescueReasonLine = (kind: RescueReasonKind): string =>
  kind === 'legacy-unconfirmed'
    ? RESCUE_COPY.reason.legacyUnconfirmed
    : kind === 'legacy-unreadable'
      ? RESCUE_COPY.reason.legacyUnreadable
      : kind === 'legacy-backup-available'
        ? RESCUE_COPY.reason.legacyBackupAvailable
        : kind === 'legacy-migration-incomplete'
          ? RESCUE_COPY.reason.legacyMigrationIncomplete
          : RESCUE_COPY.reason.generic

export type RecoveryNoticeView = {
  readonly level: 'info' | 'warning'
  /** 默认可见的一句话 */
  readonly text: string
}

/**
 * 启动恢复报告 → 给用户看的提示。只展示状态和恢复数量，不显示原始日志。
 */
export const describeRecoveryNotice = (report: StartupRecoveryReport | null): RecoveryNoticeView | null => {
  if (report === null || report.notice === null) return null
  if (report.status === 'recovered') {
    const partial = report.dropped > 0 ? '另有部分内容暂时没能恢复。' : ''
    return {
      level: report.notice.level,
      text: `已恢复 ${report.recovered.length} 条中断的回复。${partial}`,
    }
  }
  return { level: 'warning', text: RESCUE_COPY.unfinished }
}
