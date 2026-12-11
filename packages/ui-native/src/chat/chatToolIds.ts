/**
 * W14-04 聊天富内容工具条的 testID 表。
 *
 * 为什么单独一份而不是往 `packages/ui-native/src/testIDs.ts` 里加：那份表是**全仓库共享**的
 * 形状契约（`testId()` 会按 `w8.<area>.<element>` 校验），W14-04 只被允许动 `chat/**`。
 * 这里仍然复用同一个 `testId()` / `itemTestId()`，所以形状与其它组件一致，
 * 合并到共享表时不需要改任何一处调用点。
 */
import { itemTestId, testId } from '../testIDs.js'

export const CHAT_TOOL_IDS = {
  /** 代码块工具条容器 */
  codeToolbar: testId('chat', 'codeToolbar'),
  /** 行号开关（默认关） */
  codeLineNumbers: testId('chat', 'codeLineNumbers'),
  /** 换行开关（默认开） */
  codeWrap: testId('chat', 'codeWrap'),
  codeCopy: testId('chat', 'codeCopy'),
  codeDownload: testId('chat', 'codeDownload'),
  /** 行内公式（长按 / 轻点唤出复制） */
  mathInline: testId('chat', 'mathInline'),
  /** 行间公式下方的复制入口 */
  mathCopy: testId('chat', 'mathCopy'),
  /** 表格右上角「复制为 Markdown」 */
  tableCopyGfm: testId('chat', 'tableCopyGfm'),
  attachmentAttach: testId('chat', 'attachmentAttach'),
  attachmentChip: testId('chat', 'attachmentChip'),
  attachmentDraftThumbnail: testId('chat', 'attachmentDraftThumbnail'),
  attachmentRemoveAndSend: testId('chat', 'attachmentRemoveAndSend'),
  /** 附件输入面板整块（输入框下方就地展开的那一段） */
  attachmentPanel: testId('chat', 'attachmentPanel'),
  /**
   * 输入栏右侧那颗「＋」/「×」：开合附件输入面板。
   *
   * 为什么元素名带 `chatTool` 前缀：这个键是**跨任务约定**里点名的名字（用例与脚本按它找这颗键），
   * 不要为了「叫得更好听」把它改成 `attachmentToggle` —— 改名等于把别人的选择器改断。
   */
  chatToolAttachmentPanel: testId('chat', 'chatToolAttachmentPanel'),
  /** 面板下半的三个等宽入口 */
  attachmentPanelTakePhoto: testId('chat', 'attachmentPanelTakePhoto'),
  attachmentPanelLibrary: testId('chat', 'attachmentPanelLibrary'),
  attachmentPanelFile: testId('chat', 'attachmentPanelFile'),
  branchFromHere: testId('chat', 'branchFromHere'),
  branchConfirm: testId('chat', 'branchConfirm'),
} as const

/** 代码块里第 `index` 行的 testID（`0` 起） */
export const codeLineId = (index: number): string => itemTestId('chat', 'codeLine', String(index))

/** 附件输入面板「最近照片」条里第 `index` 张缩略图（`0` 起，位置即视觉顺序） */
export const attachmentPanelPhotoId = (index: number): string =>
  itemTestId('chat', 'attachmentPanelPhoto', String(index))

/** 行号列（`no: null` 的续行也在这一列里占位）的 testID */
export const codeGutterId = (index: number): string => itemTestId('chat', 'codeGutter', String(index))
