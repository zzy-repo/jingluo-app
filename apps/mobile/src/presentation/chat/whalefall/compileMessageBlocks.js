/**
 * 单条助手消息块编译与防 50 块截断分片纯函数（可直接在 Node L1 单测运行）。
 *
 * 性能架构（100x 流式与超长会话滚动零重算加速）：
 * 1. `compiledResultCache`（LRU 256）：相同 `(messageId, htmlSanitizeMode, streaming, revision, text)` 滚动/重绘 $O(1)$ 命中，
 *    覆盖 200+ 条超长历史消息往返滚动回收；
 * 2. `activeStreamSessions`（LRU 32）：流式期间复用同一个 `createMessageFenceStream({ scanMode: 'incremental' })`，
 *    每拍仅 `append(delta)` 增量扫描新到达字节（将 $O(N^2)$ 全文重扫降为 $O(\Delta)$）；
 * 3. 结构化引用共享（Structural Sharing）：未发生内容变化的闭合前缀 `block` 与 `section` 保持冻结对象引用恒等，
 *    使下游 `React.memo(SurfaceSliceGroup / ControlledHtml / NativeSvgCard)` 与 `commitBlocks` 在 $O(1)$ 指针比较下直接短路。
 */

import { createMessageFenceStream } from './fenceStream.js';
import { previewDocument } from './richMessageFences.js';

export const MAX_SURFACE_GROUP_BLOCKS = 40;
const MAX_COMPILED_CACHE_ENTRIES = 256;
const MAX_ACTIVE_STREAM_SESSIONS = 32;
const HTML_OR_SVG_ID_RE = /:(?:html|svg)-\d+$/;

const compiledResultCache = new Map();
const activeStreamSessions = new Map();
let hotCompileHit = null;

function blockPayloadUnchanged(prevBlock, nextBlock) {
  if (!prevBlock || prevBlock.type !== nextBlock.type || prevBlock.version !== nextBlock.version) {
    return false;
  }
  const prevPayload = prevBlock.payload;
  const nextPayload = nextBlock.payload;
  if (prevPayload === nextPayload) return true;
  if (!prevPayload || !nextPayload || typeof prevPayload !== 'object' || typeof nextPayload !== 'object') {
    return false;
  }
  if (nextBlock.type === 'markdown') {
    return (
      typeof prevPayload.text === 'string' &&
      prevPayload.text === nextPayload.text &&
      Object.keys(prevPayload).length === 1 &&
      Object.keys(nextPayload).length === 1
    );
  }
  if (nextBlock.type === 'html' || nextBlock.type === 'svg') {
    return (
      typeof prevPayload.source === 'string' &&
      prevPayload.source === nextPayload.source &&
      Object.keys(prevPayload).length === 1 &&
      Object.keys(nextPayload).length === 1
    );
  }
  return false;
}

function arrayShallowEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function putLru(map, key, value, limit) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size > limit) {
    map.delete(map.keys().next().value);
  }
}

export function compileMessageBlocks(messageId, text, { streaming = false, revision = 1, htmlSanitizeMode = 'silent' } = {}) {
  const sourceText = typeof text === 'string' ? text : '';
  const idPrefix = typeof messageId === 'string' && messageId.length > 0 ? messageId : 'msg';
  const sanitizeMode = htmlSanitizeMode === 'silent' ? 'silent' : 'strict';
  const isStreaming = streaming === true;

  if (
    hotCompileHit !== null &&
    hotCompileHit.idPrefix === idPrefix &&
    hotCompileHit.text === sourceText &&
    hotCompileHit.streaming === isStreaming &&
    hotCompileHit.revision === revision &&
    hotCompileHit.sanitizeMode === sanitizeMode
  ) {
    return hotCompileHit.result;
  }

  const exactCacheKey = `${idPrefix}\0${sanitizeMode}\0${isStreaming ? 1 : 0}`;
  const cachedExact = compiledResultCache.get(exactCacheKey);
  if (cachedExact !== undefined && cachedExact.text === sourceText && cachedExact.revision === revision) {
    putLru(compiledResultCache, exactCacheKey, cachedExact, MAX_COMPILED_CACHE_ENTRIES);
    hotCompileHit = {
      idPrefix,
      text: sourceText,
      streaming: isStreaming,
      revision,
      sanitizeMode,
      result: cachedExact.result,
    };
    return cachedExact.result;
  }

  const streamKey = `${idPrefix}\0${sanitizeMode}`;
  let session = activeStreamSessions.get(streamKey);

  if (
    session !== undefined &&
    !session.finished &&
    sourceText.length >= session.text.length &&
    sourceText.startsWith(session.text)
  ) {
    const delta = sourceText.slice(session.text.length);
    if (delta.length > 0) {
      session.stream.append(delta);
      session.text = sourceText;
    }
    if (!isStreaming) {
      session.stream.flush();
      session.finished = true;
    }
    putLru(activeStreamSessions, streamKey, session, MAX_ACTIVE_STREAM_SESSIONS);
  } else {
    const prevBlocksById = session?.blocksById ?? new Map();
    const prevItemsById = session?.itemsById ?? new Map();
    const prevSectionsByKey = session?.sectionsByKey ?? new Map();
    const stream = createMessageFenceStream({
      idPrefix,
      replyMode: 'display',
      streamingOpenHtml: true,
      htmlSanitizeMode: sanitizeMode,
      scanMode: 'incremental',
    });
    if (sourceText.length > 0) {
      stream.append(sourceText);
    }
    if (!isStreaming) {
      stream.flush();
    }
    session = {
      stream,
      text: sourceText,
      finished: !isStreaming,
      blocksById: prevBlocksById,
      itemsById: prevItemsById,
      sectionsByKey: prevSectionsByKey,
    };
    putLru(activeStreamSessions, streamKey, session, MAX_ACTIVE_STREAM_SESSIONS);
  }

  const plan = session.stream.plan(revision);
  const itemsByBlockId = new Map();
  for (let i = 0; i < plan.items.length; i += 1) {
    const it = plan.items[i];
    itemsByBlockId.set(it.blockId, it);
  }

  const nextBlocksById = new Map();
  const nextItemsById = new Map();
  const nextSectionsByKey = new Map();
  const stabilizedBlocks = new Array(plan.blocks.length);

  for (let i = 0; i < plan.blocks.length; i += 1) {
    const rawBlock = plan.blocks[i];
    const item = itemsByBlockId.get(rawBlock.id);
    const prevBlock = session.blocksById.get(rawBlock.id);
    const prevItem = session.itemsById.get(rawBlock.id);
    const sameOpenState = (prevItem?.streamingOpen === true) === (item?.streamingOpen === true);
    const effectiveBlock =
      sameOpenState && blockPayloadUnchanged(prevBlock, rawBlock) ? prevBlock : rawBlock;
    stabilizedBlocks[i] = effectiveBlock;
    nextBlocksById.set(effectiveBlock.id, effectiveBlock);
    if (item !== undefined) {
      nextItemsById.set(effectiveBlock.id, item);
    }
  }

  const sections = [];
  let surfaceQueue = [];
  let groupIndex = 0;

  const flushSurfaceQueue = () => {
    if (surfaceQueue.length === 0) return;
    for (let offset = 0; offset < surfaceQueue.length; offset += MAX_SURFACE_GROUP_BLOCKS) {
      const slice = Object.freeze(surfaceQueue.slice(offset, offset + MAX_SURFACE_GROUP_BLOCKS));
      const key = `${idPrefix}:surface-${groupIndex}`;
      const prevSection = session.sectionsByKey.get(key);
      const section =
        prevSection !== undefined &&
        prevSection.kind === 'surface' &&
        arrayShallowEqual(prevSection.blocks, slice)
          ? prevSection
          : Object.freeze({
              kind: 'surface',
              key,
              blocks: slice,
            });
      sections.push(section);
      nextSectionsByKey.set(key, section);
      groupIndex += 1;
    }
    surfaceQueue = [];
  };

  for (let i = 0; i < stabilizedBlocks.length; i += 1) {
    const block = stabilizedBlocks[i];
    const item = itemsByBlockId.get(block.id);
    if ((block.type === 'html' || block.type === 'svg') && HTML_OR_SVG_ID_RE.test(block.id)) {
      flushSurfaceQueue();
      const prevSection = session.sectionsByKey.get(block.id);
      const streamingOpen = item?.streamingOpen === true;
      const source = typeof block.payload?.source === 'string' ? block.payload.source : '';
      const rawText = item?.rawText ?? source;
      const sourceTextClean = item?.sourceText ?? source.replace(/\r?\n$/, '');
      if (
        prevSection !== undefined &&
        prevSection.kind === 'html-or-svg' &&
        prevSection.block === block &&
        prevSection.streamingOpen === streamingOpen &&
        prevSection.rawText === rawText &&
        prevSection.sourceText === sourceTextClean
      ) {
        sections.push(prevSection);
        nextSectionsByKey.set(block.id, prevSection);
        continue;
      }
      const document = previewDocument(block.type, source, { mode: sanitizeMode });
      const section = Object.freeze({
        kind: 'html-or-svg',
        key: block.id,
        block,
        rawText,
        sourceText: sourceTextClean,
        streamingOpen,
        document,
      });
      sections.push(section);
      nextSectionsByKey.set(block.id, section);
      continue;
    }
    surfaceQueue.push(block);
  }
  flushSurfaceQueue();

  session.blocksById = nextBlocksById;
  session.itemsById = nextItemsById;
  session.sectionsByKey = nextSectionsByKey;

  const result = Object.freeze({
    sections: Object.freeze(sections),
    blocks: Object.freeze(stabilizedBlocks),
    items: plan.items,
  });

  putLru(compiledResultCache, exactCacheKey, { text: sourceText, revision, result }, MAX_COMPILED_CACHE_ENTRIES);
  hotCompileHit = {
    idPrefix,
    text: sourceText,
    streaming: isStreaming,
    revision,
    sanitizeMode,
    result,
  };
  if (!isStreaming) {
    activeStreamSessions.delete(streamKey);
  }
  return result;
}
