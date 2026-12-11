/**
 * W14-04 文案片段（`chat.` 前缀）。
 *
 * 为什么是一份**独立片段**而不是直接改 `src/i18n/zh.ts` / `en.ts`：W14-04 只被允许新建
 * 这一个 i18n 文件（避免多人在同一张 6 万行的文案表上互相踩）。片段导出结构与主表一致的
 * 「扁平 key → 文案」对象，接线时由 `src/i18n/index.ts` 的 owner 合并即可，不需要改动本文件。
 *
 * 三条纪律：
 *   1. **每个失败都有独立文案**：附件解析的五类失败（加密 / 损坏 / 不支持 / 无能力 / 超限）
 *      各有各的 key。这正是 E10「不静默丢失」要的 —— 折叠成一句「解析失败」之后，
 *      用户点不出原因，也分不清「换个格式」和「换个构建」的区别；
 *   2. **占位符只有 `{name}` 一种形状**：与主表 `messages[key].replace(...)` 的口径一致，
 *      本片段的 `format` 用 `replaceAll` 精确替换，不做模板引擎；
 *   3. `en` 必须与 `zh` **同键**（类型上钉死 `Record<keyof typeof zh, string>`）：
 *      少一个键就是编译错误，不会退化成「中文用户在英文环境里看到中文」。
 */

/** 中文文案（键即 `src/i18n/zh.ts` 合并后的 key）。 */
export const w14_04Zh = {
  // ── 子项 A：代码块工具条 ────────────────────────────────────────────────
  /** 代码块没写语言时的标签 */
  'chat.code.toolbar.plainText': '纯文本',
  /** 行号开关 */
  'chat.code.toolbar.lineNumbers': '行号',
  /** 换行开关 */
  'chat.code.toolbar.wrap': '换行',
  'chat.code.toolbar.copy': '复制',
  'chat.code.toolbar.copied': '已复制',
  'chat.code.toolbar.download': '下载',
  /** 下载文件名前缀（后面接 `guessExtensionByLanguage` 给的扩展名） */
  'chat.code.toolbar.downloadName': '代码片段',

  // ── 子项 B：公式复制 ───────────────────────────────────────────────────
  /** 行间公式下方的复制入口 */
  'chat.math.copyBlock': '复制',
  /** 行内公式（长按 / 轻点）的无障碍说明 */
  'chat.math.copyInline': '行内公式，长按复制原始 TeX',
  'chat.math.copied': '已复制',
  /** 未闭合的 `$$`：按普通文本渲染时的说明 */
  'chat.math.unclosed': '公式还没输出完（$$ 未闭合），先按原文显示',

  // ── 子项 C：表格复制为 GFM ─────────────────────────────────────────────
  'chat.table.copyGfm': '复制为 Markdown',
  'chat.table.copiedGfm': '已复制为 Markdown',
  /** 空表（没有任何列）时不给复制按钮，改为说明 */
  'chat.table.empty': '这张表没有可复制的内容',

  // ── 子项 D：文档附件 ───────────────────────────────────────────────────
  'chat.attachment.attach': '附件',
  'chat.attachment.parsing': '解析中…',
  'chat.attachment.parsed': '已解析 {chars} 字',
  'chat.attachment.truncatedCard': '内容过长，已截取前 {chars} 字',
  'chat.attachment.truncatedToast': '文档内容过长，发送时仅保留前 {shown} 字（共 {total} 字）',
  'chat.attachment.error.emptyText': '未提取到文字内容（可能是空白文档或纯图片扫描件）',
  'chat.attachment.error.budgetExhausted': '超出单次文档字数上限，请减少附件或拆分后发送',
  'chat.attachment.error.encrypted': '文件已加密，读不出正文；请另存为不加密的版本后重试',
  'chat.attachment.error.corrupt': '文件结构已损坏，无法解析；请重新导出后再试',
  'chat.attachment.error.unsupported': '不支持这种文件格式；请转成 TXT / DOCX 后重试',
  'chat.attachment.error.noCapability': '当前构建没有这类文件的解析能力（换构建或转格式后可读）',
  'chat.attachment.error.tooLarge': '文件超过解析上限（{limit}）；请压缩或拆分后再试',
  /** 不属于上面五类时也**不**说「解析失败」：明确是内部错误、可重试 */
  'chat.attachment.error.unreadable': '附件读不出来（内部错误，可重试）',
  /** 图片附件的成功态：图片没有正文，「已解析 N 字」对它没有意义 */
  'chat.attachment.imageReady': '图片已就绪，发送时会一起带上',
  'chat.attachment.imageUploading': '正在上传图片…',
  'chat.attachment.blocked.official': '当前官方渠道不支持文档附件',
  'chat.attachment.blocked.unknown': '无法确认当前渠道是否支持文档附件，按保守口径拦下',
  /** 有历史附件残留时的唯一出路 */
  'chat.attachment.removeAndSend': '移除并发送',
  'chat.attachment.remove': '移除',
  /** 历史附件读不出来时的降级文案后缀 */
  'chat.attachment.unavailable': '附件不可用',
  'chat.attachment.degradedNotice': '有 {count} 个附件不可用，正文照常显示',

  // ── 子项 D2：附件输入面板（输入框右侧「＋」就地展开的那一块）────────────────
  /** 面板下半的三个等宽入口。文案短是刻意的：大字号档还要三颗并排、各占三分之一宽 */
  'chat.attachment.panel.library': '相册',
  'chat.attachment.panel.file': '文件',
  /**
   * 最近照片的无障碍朗读：**选中是状态，必须念出来**。
   * 只说「第 N 张照片」的话，读屏用户点完听不到任何变化，只能靠视觉判断——那正是无障碍要堵的坑。
   * `{index}` 是这一条里的位置（不是选中顺序），与视觉顺序一致。
   */
  /** 输入栏右侧同一颗按钮的两档名字（「＋」→ 展开 / 「×」→ 收起） */
  'chat.attachment.panel.open': '打开附件面板',
  'chat.attachment.panel.close': '收起附件面板',
  'chat.attachment.imageUnsupportedTitle': '暂不支持图片',
  'chat.attachment.imageUnsupportedBody': '当前模型暂不支持图片输入，请切换支持视觉的模型后再试。',
  'chat.attachment.imageUnsupportedConfirm': '知道了',

  // ── 子项 E：会话分支入口 ───────────────────────────────────────────────
  /**
   * 动作行里那颗「从这条消息分叉出新会话」的入口。
   *
   * 文案照抄基准 2.0.2 的 `src/i18n/zh.ts:1542 sessionBranchFromMessage`（英文同 `en.ts:1518`）：
   * 这个能力**基准就有**（`components/messages/AssistantMessage.tsx:315-320`，与「复制 / 朗读 /
   * 重新生成」同一行），不是本版本新增。之前这里写成「从这里分支」，与基准词典里任何一个 key
   * 都对不上，于是 #85 按「8 个字的文案在基准里搜不到」把它判成了擅自新增 —— 见
   * `tests/unit/85-chat-action-row-set.test.mjs` 的登记表。
   */
  'chat.branch.fromHere': '从此消息分支',
  'chat.branch.title': '从这条消息分支',
  'chat.branch.kept': '带入 {kept} 条',
  /** 确认弹层的核心数字（`branchPointOf().dropped`） */
  'chat.branch.dropped': '之后的 {dropped} 条不会带入',
  'chat.branch.noneDropped': '这条消息之后没有内容，全部带入',
  'chat.branch.confirm': '创建分支',
  'chat.branch.cancel': '取消',
  'chat.branch.notFound': '这条消息不在当前可见分支上，无法从这里分支',
  'chat.branch.failed': '分支创建失败：{reason}',
} as const

/** 本片段的 key 集合（`zh` 是唯一真源，`en` 必须键全）。 */
export type W14_04Key = keyof typeof w14_04Zh

/** 英文文案：键由中文表钉死，缺键即编译错误。 */
export const w14_04En: Readonly<Record<W14_04Key, string>> = Object.freeze({
  'chat.code.toolbar.plainText': 'Plain text',
  'chat.code.toolbar.lineNumbers': 'Line numbers',
  'chat.code.toolbar.wrap': 'Wrap',
  'chat.code.toolbar.copy': 'Copy',
  'chat.code.toolbar.copied': 'Copied',
  'chat.code.toolbar.download': 'Download',
  'chat.code.toolbar.downloadName': 'snippet',

  'chat.math.copyBlock': 'Copy',
  'chat.math.copyInline': 'Inline formula, long-press to copy the raw TeX',
  'chat.math.copied': 'Copied',
  'chat.math.unclosed': 'Formula is not closed yet ($$ is still open); showing the raw text',

  'chat.table.copyGfm': 'Copy as Markdown',
  'chat.table.copiedGfm': 'Copied as Markdown',
  'chat.table.empty': 'This table has nothing to copy',

  'chat.attachment.attach': 'Attach',
  'chat.attachment.parsing': 'Parsing…',
  'chat.attachment.parsed': 'Parsed {chars} characters',
  'chat.attachment.truncatedCard': 'Too long; truncated to first {chars} chars',
  'chat.attachment.truncatedToast': 'Document is too long; only the first {shown} of {total} characters will be sent',
  'chat.attachment.error.emptyText': 'No text extracted (blank document or scanned image-only file)',
  'chat.attachment.error.budgetExhausted': 'Exceeds single-turn document length limit; remove some files or split and retry',
  'chat.attachment.error.encrypted': 'The file is encrypted, so its text cannot be read. Save an unencrypted copy and retry.',
  'chat.attachment.error.corrupt': 'The file structure is corrupt and cannot be parsed. Export it again and retry.',
  'chat.attachment.error.unsupported': 'This file format is not supported. Convert it to TXT or DOCX and retry.',
  'chat.attachment.error.noCapability': 'This build has no parser for this kind of file. Use another build or convert the format.',
  'chat.attachment.error.tooLarge': 'The file exceeds the parsing limit ({limit}). Compress or split it and retry.',
  'chat.attachment.error.unreadable': 'The attachment could not be read (internal error, safe to retry)',
  'chat.attachment.imageReady': 'Image ready. It will be sent with your message.',
  'chat.attachment.imageUploading': 'Uploading image…',
  'chat.attachment.blocked.official': 'The official channel does not support document attachments',
  'chat.attachment.blocked.unknown': 'This channel’s document support is unknown, so it is blocked conservatively',
  'chat.attachment.removeAndSend': 'Remove and send',
  'chat.attachment.remove': 'Remove',
  'chat.attachment.unavailable': 'attachment unavailable',
  'chat.attachment.degradedNotice': '{count} attachment(s) unavailable; the message text is still shown',

  'chat.attachment.panel.library': 'Library',
  'chat.attachment.panel.file': 'File',
  'chat.attachment.panel.open': 'Open the attachment panel',
  'chat.attachment.panel.close': 'Close the attachment panel',
  'chat.attachment.imageUnsupportedTitle': 'Images not supported',
  'chat.attachment.imageUnsupportedBody': 'The current model does not support image input. Switch to a vision-capable model and try again.',
  'chat.attachment.imageUnsupportedConfirm': 'Got it',

  'chat.branch.fromHere': 'Branch from this message',
  'chat.branch.title': 'Branch from this message',
  'chat.branch.kept': 'Keep {kept} message(s)',
  'chat.branch.dropped': 'The {dropped} later message(s) will not be carried over',
  'chat.branch.noneDropped': 'Nothing after this message; everything is carried over',
  'chat.branch.confirm': 'Create branch',
  'chat.branch.cancel': 'Cancel',
  'chat.branch.notFound': 'This message is not on the visible branch, so it cannot be a branch point',
  'chat.branch.failed': 'Could not create the branch: {reason}',
})

/** 合并用的片段包（`zh` / `en` 同键）。 */
export const w14_04Fragment = Object.freeze({ zh: w14_04Zh, en: w14_04En })

/**
 * 占位符替换：只认 `{name}`。
 *
 * 用 `replaceAll` 而不是正则拼接：文案里可能出现正则元字符（`（$$` 之类），拼进 RegExp
 * 就会改变匹配范围。找不到的占位符**原样保留**（不是静默替换成空串）——
 * 界面上看见 `{limit}` 至少能定位到是少传了参数。
 */
export const formatW14_04 = (
  template: string,
  params: Readonly<Record<string, string | number>> = {}
): string => {
  let text = template
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value))
  }
  return text
}
