/**
 * Lane 6 · 消息渲染：超长内容降级与链接打开失败的用户可见文案（audit/domains/03-render.md RD-1 / RD-3）。
 *
 * 严格约束（与 `fragments/*` 其余片段一致）：
 * - 文案里不出现技术黑话（「token」「二次方」「scheme」一律不进界面）；
 * - 降级提示必须说明**内容没被删**，否则用户会以为答案被吞了；
 * - 链接打不开时给「下一步怎么做」，不只是一句「失败」。
 *
 * 注意：`zh.ts` / `en.ts` 不在本 lane 的写入范围内，所以这个片段暂时由 `RichMessageBody.tsx`
 * 直接引用（不经主词典）。要并进主词典，只需在 `zh.ts` / `en.ts` 各加一行顶层展开。
 */
export const w17Lane6Zh = {
  /** 超长正文降级成纯文本时的提示（RD-1） */
  markdownTooLongNotice: '内容过长，已简化显示（原文未删减，可长按选中复制）',
  /** 链接打不开时的提示（RD-3） */
  linkOpenFailed: '链接打开失败，可长按选中地址后到浏览器打开',
} as const

export const w17Lane6En: Record<keyof typeof w17Lane6Zh, string> = {
  markdownTooLongNotice: 'This message is too long, so it is shown as plain text (nothing removed; press and hold to copy).',
  linkOpenFailed: 'Could not open the link. Press and hold to copy the address and open it in a browser.',
}
