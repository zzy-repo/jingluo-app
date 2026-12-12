/**
 * A02 · 正式流式编译：**每条消息一个** `UiMessageFenceStream`（SDK 唯一流式入口）
 *
 * 纪律（W0-CONTRACT-FREEZE + AMENDMENT-1）：
 * - `append(delta)` 任意切分点安全（SDK 保证跨代理对/多字节边界不炸）；
 * - 未闭合围栏期间 `parseCount` 恒 0、**不产出** ui 块（只占位）；
 * - 围栏闭合那一拍整块替换，`parseCount` 精确 +1 ⇒ **只在闭合时准入**；
 * - `flush()` 与一次性全文解析逐字段等价（同文本的确定性函数）；
 * - 模型增量不是 `RenderOp`：这里只累积原文 + 派生块，不伪造 patch。
 */
import { parseMarkdownToAst, compileUiMessage, createUiMessageFenceStream, toUiMessageSourceBlocks } from '@whalefall/renderer/core';
import { createRichFenceScanner, deriveRichMarkdown, snapshotRichPresentation } from './richMessageFences.js';

/**
 * 统一受信选项域：流式与一次性编译**必须**用同一套（否则闭合前后准入域不一致）。
 * 只允许显式白名单字段下传，避免宿主随手把不可信对象塞进 SDK。
 */
export function admissionOptions(options = {}) {
  const out = {};
  if (Number.isInteger(options.previewLimit) && options.previewLimit > 0) out.previewLimit = options.previewLimit;
  if (options.ui2Budget !== undefined && options.ui2Budget !== null) out.ui2Budget = options.ui2Budget;
  if (options.identity !== undefined && options.identity !== null && typeof options.identity === 'object') out.identity = options.identity;
  return out;
}

const EMPTY_COUNTS = Object.freeze({ segments: 0, uiBlocks: 0, markdownBlocks: 0, rejectedBlocks: 0, sourceLength: 0, parseCount: 0 });

/** 抽取结果 → 宿主块计划（含被拒围栏的 fallback 块；原文逐字保留） */
export function deriveBlockPlan(extraction, options = {}) {
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.length > 0 ? options.idPrefix : 'genlab';
  const revision = Number.isInteger(options.revision) && options.revision >= 0 ? options.revision : 0;
  /* `UiMessageExtraction` 没有 rawText 字段（原文由宿主权威持有）：空判定看 sourceLength */
  const text = typeof options.text === 'string' ? options.text : '';
  if ((Number.isFinite(extraction.sourceLength) ? extraction.sourceLength : text.length) === 0) {
    return Object.freeze({ items: Object.freeze([]), blocks: Object.freeze([]), rejected: Object.freeze([]), openFence: null, counts: EMPTY_COUNTS });
  }
  const plan = toUiMessageSourceBlocks(extraction, { idPrefix, revision });
  const rejectedBySegment = new Map(plan.rejected.map((entry) => [entry.segmentIndex, entry]));
  const items = [];
  const blocks = [];
  let uiBlocks = 0;
  let markdownBlocks = 0;
  let rejectedBlocks = 0;

  const richSpans = options.richSpans ?? [];
  const openHtmlSpan = options.openHtmlSpan ?? null;
  const baseOrderedSpans = openHtmlSpan !== null
    ? (richSpans.length === 0 ? [openHtmlSpan] : [...richSpans, openHtmlSpan])
    : richSpans;

  for (const item of plan.items) {
    const segment = extraction.segments[item.segmentIndex];
    const segmentText = segment !== undefined && typeof segment.text === 'string' ? segment.text : '';
    const base = { segmentIndex: item.segmentIndex, kind: item.kind, version: item.version, start: item.start, end: item.end, rawText: segmentText };
    if (item.block !== null && item.block !== undefined) {
      if (item.kind !== 'ui' && segmentText.trim().length === 0) continue;
      if (item.kind === 'ui') uiBlocks += 1;
      else markdownBlocks += 1;
      const admitted = { ...base, blockId: item.block.id, admitted: true, rejectedCode: null };
      const bareSvg = item.kind === 'markdown' && options.finished === true && options.replyMode === 'display' && /(?:^|\n)<svg(?=[\s>])/i.test(segmentText)
        ? parseMarkdownToAst(item.block.id, revision, segmentText).nodes.flatMap(node => {
            if (node.type !== 'html-block' || node.unclosed) return [];
            const start = item.start + node.sourceStart, end = item.start + node.sourceEnd;
            const raw = text.slice(start, end);
            if (!/^<svg(?=[\s>])[\s\S]*<\/svg\s*>[ \t\r\n]*$/i.test(raw)) return [];
            if (richSpans.some(span => start < span.end && end > span.start)) return [];
            return [{ start, end, body: start, bodyEnd: end, type: 'svg', explicit: false }];
          }) : [];
      if (item.kind === 'markdown' && (baseOrderedSpans.length > 0 || bareSvg.length > 0)) {
        const ordered = bareSvg.length > 0
          ? [...baseOrderedSpans, ...bareSvg].sort((a, b) => a.start - b.start)
          : baseOrderedSpans;
        for (const piece of deriveRichMarkdown(admitted, item.block, text, ordered, options.richPresentation, options.replyMode, { htmlSanitizeMode: options.htmlSanitizeMode })) {
          items.push({ ...piece.item, blockId: piece.block.id });
          blocks.push(piece.block);
          if (!piece.item.admitted) rejectedBlocks += 1;
        }
      } else {
        items.push(admitted);
        blocks.push(item.block);
      }
      continue;
    }
    const rejected = rejectedBySegment.get(item.segmentIndex);
    const code = rejected === undefined ? 'UI_FENCE_REJECTED' : rejected.code;
    const detail = rejected === undefined ? '' : rejected.detail;
    const fallbackId = `${idPrefix}-fallback-${String(item.segmentIndex)}`;
    rejectedBlocks += 1;
    items.push({ ...base, blockId: fallbackId, admitted: false, rejectedCode: code, rejectedDetail: detail });
    blocks.push({ id: fallbackId, revision, type: 'markdown', version: 1, payload: { text: segmentText } });
  }

  const openFence = extraction.openFence === null || extraction.openFence === undefined
    ? options.pendingRich ?? null
    : Object.freeze({
        placeholder: extraction.openFence.placeholder,
        preview: typeof extraction.openFence.preview === 'string' ? extraction.openFence.preview : '',
        admitsNow: false,
      });

  return Object.freeze({
    items: Object.freeze(items.map((entry) => Object.freeze(entry))),
    blocks: Object.freeze(blocks),
    rejected: Object.freeze(items.filter((entry) => !entry.admitted).map((entry) => Object.freeze({ segmentIndex: entry.segmentIndex, version: entry.version, code: entry.rejectedCode, detail: entry.rejectedDetail ?? '', rawText: entry.rawText }))),
    openFence,
    counts: Object.freeze({
      segments: extraction.segments.length,
      uiBlocks,
      markdownBlocks,
      rejectedBlocks,
      sourceLength: Number.isFinite(extraction.sourceLength) ? extraction.sourceLength : text.length,
      parseCount: typeof extraction.parseCount === 'number' ? extraction.parseCount : 0,
    }),
  });
}

/** 单条消息的正式流式编译器 */
export function createMessageFenceStream(options = {}) {
  const trusted = admissionOptions(options);
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.length > 0 ? options.idPrefix : 'genlab';
  const stream = createUiMessageFenceStream({ idPrefix, ...trusted, scanMode: options.scanMode });
  const richPresentation = snapshotRichPresentation(options.presentation);
  const replyMode = options.replyMode;
  const streamingOpenHtml = options.streamingOpenHtml === true;
  const htmlSanitizeMode = options.htmlSanitizeMode === 'silent' ? 'silent' : 'strict';
  const literal = replyMode === 'source';
  const scanRich = !literal && (richPresentation.size > 0 || replyMode === 'display' || replyMode === 'mixed');
  let rich = createRichFenceScanner();
  let text = '';
  let finished = false;

  function plan(revision) {
    if (literal) return createLiteralPlan(text, { idPrefix, revision });
    const richSpans = scanRich ? rich.scan(text, finished) : [];
    const openHtmlSpan = scanRich && streamingOpenHtml ? rich.openSpan(text, replyMode) : null;
    return deriveBlockPlan(stream.getSnapshot(), { idPrefix, revision, text, richSpans, openHtmlSpan, richPresentation, replyMode, finished, htmlSanitizeMode,
      pendingRich: scanRich ? rich.pending(text, replyMode) : null });
  }

  return Object.freeze({
    idPrefix,
    append(delta) {
      const chunk = typeof delta === 'string' ? delta : '';
      if (finished || chunk.length === 0) return Object.freeze({ text, appended: 0 });
      text += chunk;
      if (!literal) stream.append(chunk);
      return Object.freeze({ text, appended: chunk.length });
    },
    flush() {
      finished = true;
      if (!literal) stream.flush();
      return Object.freeze({ text, extraction: stream.getSnapshot() });
    },
    plan,
    text: () => text,
    snapshot: () => stream.getSnapshot(),
    parseCount: () => stream.getParseCount(),
    openFence: () => stream.getOpenFence(),
    gateStats: () => stream.getUi3GateStats(),
    scanStats: () => stream.getScanStats(),
    reset() {
      text = '';
      rich = createRichFenceScanner();
      finished = false;
      stream.reset();
    },
  });
}

/**
 * 一次性编译（闭合消息 / 再生 / 修复 / 导入）：**必须**走官方 `compileUiMessage()`。
 *
 * 与流式的分工：`streaming` 用 `createUiMessageFenceStream.append/flush` 累积；
 * 已闭合/重编译走本函数。两者共用 `admissionOptions()` 的同一受信域，
 * 块计划（SourceBlock）仍由官方 `toUiMessageSourceBlocks()` 派生（与 SDK 内部链路一致），
 * 并用 `compileUiMessage().entries` 交叉核对 kind/version/段序，不一致即 fail-closed 报出。
 */
export function compileGenLabMessage(rawText, options = {}) {
  const value = typeof rawText === 'string' ? rawText : '';
  const revision = Number.isInteger(options.revision) && options.revision >= 0 ? options.revision : 0;
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.length > 0 ? options.idPrefix : 'genlab';
  if (options.replyMode === 'source') return { rawText: value, ...createLiteralPlan(value, { idPrefix, revision }) };
  const official = compileUiMessage(value, { idPrefix, revision, includeMarkdown: true, ...admissionOptions(options) });
  const plan = deriveBlockPlan(official.message, { idPrefix, revision, text: value });
  const richPresentation = snapshotRichPresentation(options.presentation);
  const replyMode = options.replyMode;
  const htmlSanitizeMode = options.htmlSanitizeMode === 'silent' ? 'silent' : 'strict';
  const rich = createRichFenceScanner();
  const mixedPlan = richPresentation.size || replyMode === 'display' || replyMode === 'mixed'
    ? deriveBlockPlan(official.message, { idPrefix, revision, text: value, finished: true, richSpans: rich.scan(value, true), richPresentation, replyMode, htmlSanitizeMode, pendingRich: rich.pending(value, replyMode) })
    : plan;
  /* 只比较「实际产出」的段：官方 entries 含空正文段，宿主按约定跳过纯空白 markdown 段 */
  const officialKinds = official.entries
    .filter((entry) => {
      const segment = official.message.segments[entry.segmentIndex];
      const text = segment !== undefined && typeof segment.text === 'string' ? segment.text : '';
      return entry.kind === 'ui' || text.trim().length > 0;
    })
    .map((entry) => `${entry.kind}:${entry.version}`);
  const planKinds = plan.items.map((item) => `${item.kind}:${item.version}`);
  const agrees = officialKinds.length === planKinds.length && officialKinds.every((kind, index) => kind === planKinds[index]);
  return Object.freeze({
    rawText: value,
    ...mixedPlan,
    official: Object.freeze({ entryCount: official.entries.length, kindCount: officialKinds.length, agrees, openFence: official.openFence === null ? null : Object.freeze({ placeholder: official.openFence.placeholder }) }),
  });
}

/**
 * 非助手角色（用户正文）的块计划：**不做围栏抽取**，整段按字面 markdown 呈现。
 * 用户文本（含 ```whalefall-ui）绝不参与 UI 准入，也绝不被识别为可执行片段。
 */
export function createLiteralPlan(rawText, options = {}) {
  const value = typeof rawText === 'string' ? rawText : '';
  const revision = Number.isInteger(options.revision) && options.revision >= 0 ? options.revision : 0;
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.length > 0 ? options.idPrefix : 'genlab';
  const counts = Object.freeze({ segments: value.length > 0 ? 1 : 0, uiBlocks: 0, markdownBlocks: value.length > 0 ? 1 : 0, rejectedBlocks: 0, sourceLength: value.length, parseCount: 0, fenceParsing: 'disabled' });
  if (value.length === 0) {
    return Object.freeze({ items: Object.freeze([]), blocks: Object.freeze([]), rejected: Object.freeze([]), openFence: null, counts, literal: true });
  }
  const blockId = `${idPrefix}:md-0`;
  return Object.freeze({
    items: Object.freeze([Object.freeze({ segmentIndex: 0, kind: 'markdown', version: 1, start: 0, end: value.length, rawText: value, blockId, admitted: true, rejectedCode: null })]),
    blocks: Object.freeze([Object.freeze({ id: blockId, revision, type: 'markdown', version: 1, payload: Object.freeze({ text: value }) })]),
    rejected: Object.freeze([]),
    openFence: null,
    counts,
    literal: true,
  });
}
