import type { SummarySectionId } from '@jingluo/contracts/context'

export const COMPACTION_COPY = Object.freeze({
  bar: Object.freeze({
    headlinePrefix: '上下文已压缩（保留前 ',
    headlineSuffix: ' 轮摘要）',

    expand: '展开查看摘要',
    collapse: '收起摘要',

    recompact: '重新压缩',
    correct: '编辑/纠偏',

    busy: '正在压缩…',

    emptySection: '（暂无）',

    technicalPrefix: '摘要算法 ',
    technicalSeparator: ' · 结构版本 v',

    disclosure: '摘要由原文压缩而来，属可重建的派生数据；原文逐字保存在本机，未被改写。',

    correctionHint: '你改过的条目会升级为你的显式设定（A 类），后续自动重建不会覆盖它。',
  }),

  sections: Object.freeze({
    establishedFacts: '已定前提',
    timelineEvents: '时间线进展',
    openThreads: '未解决线索',
    referencedEntities: '关键实体',
    styleConstraints: '风格约束',
  } satisfies Readonly<Record<SummarySectionId, string>>),
})

export const compactionHeadline = (rounds: number): string =>
  `${COMPACTION_COPY.bar.headlinePrefix}${rounds}${COMPACTION_COPY.bar.headlineSuffix}`

export const COMPACTION_SETTINGS_COPY = Object.freeze({
  enabled: Object.freeze({
    label: '会话压缩',
    descriptionOn: '较早的轮次会冻结成摘要再发给模型，原文仍完整保存在本机。',
    descriptionOff:
      '关闭后只做窗口裁剪，不产生摘要：较早的轮次会被直接裁出上下文，界面上也不再显示「已压缩」条。',
  }),
  customModel: Object.freeze({
    label: '使用自定义模型压缩',
    descriptionOn: '压缩请求发往你自己填写的网关与 Key，不经过官方后端。',
    descriptionOff: '请求发往你自己填写的网关与 Key；关闭时压缩整体停用，只做窗口裁剪。',
    unavailable: '当前是官方来源，压缩由后端统一路由小模型；切换到自带 Key 的来源后才能自定义。',
  }),
})

export const MISLEADING_CLAIM_PATTERNS: readonly RegExp[] = Object.freeze([
  /已安全保管/,
  /已安全保存/,
  /已云端备份/,
  /已备份到云端/,
  /已上传云端/,
  /已加密备份/,
  /已永久保存/,
])

export interface CopyClaimFinding {
  readonly path: string
  readonly text: string
  readonly pattern: string
}

export const collectCopyStrings = (
  node: unknown,
  basePath = '$',
): readonly { readonly path: string; readonly text: string }[] => {
  const out: { path: string; text: string }[] = []
  const walk = (value: unknown, at: string): void => {
    if (typeof value === 'string') {
      out.push({ path: at, text: value })
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`))
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, `${at}.${key}`)
      }
    }
  }
  walk(node, basePath)
  return out
}

export const scanMisleadingClaims = (node: unknown): readonly CopyClaimFinding[] => {
  const findings: CopyClaimFinding[] = []
  for (const entry of collectCopyStrings(node)) {
    for (const pattern of MISLEADING_CLAIM_PATTERNS) {
      if (pattern.test(entry.text)) {
        findings.push({ path: entry.path, text: entry.text, pattern: String(pattern) })
      }
    }
  }
  return findings
}
