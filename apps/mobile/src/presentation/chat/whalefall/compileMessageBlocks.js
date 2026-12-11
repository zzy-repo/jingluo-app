/**
 * 单条助手消息块编译与防 50 块截断分片纯函数（可直接在 Node L1 单测运行）。
 *
 * 1. 使用 `createMessageFenceStream({ replyMode: 'display', streamingOpenHtml: true, htmlSanitizeMode: 'silent' })`
 *    编译正文，确保开放 `<style>` 与尾部残缺标签在流式期间静默缓冲、不泄露出裸 CSS 源码；
 * 2. 对 `markdown` / `ui` 块按每组至多 `MAX_SURFACE_GROUP_BLOCKS = 40` 分群，绕开 SDK 内部 `MAX_WINDOW_BLOCKS = 50`
 *    上限；而每段超长 Markdown 本身作为单个 `markdown` 块传入 `ContentSurface` 后由
 *    `setViewportRange` + `setSliceViewportRange` 全量展开，确保 80+ 段甚至更长小说首尾完整无截断。
 */

import { createMessageFenceStream } from './fenceStream.js';
import { previewDocument } from './richMessageFences.js';

export const MAX_SURFACE_GROUP_BLOCKS = 40;

export function compileMessageBlocks(messageId, text, { streaming = false, revision = 1, htmlSanitizeMode = 'silent' } = {}) {
  const sourceText = typeof text === 'string' ? text : '';
  const idPrefix = typeof messageId === 'string' && messageId.length > 0 ? messageId : 'msg';
  const stream = createMessageFenceStream({
    idPrefix,
    replyMode: 'display',
    streamingOpenHtml: true,
    htmlSanitizeMode,
    scanMode: 'full',
  });
  if (sourceText.length > 0) {
    stream.append(sourceText);
  }
  if (!streaming) {
    stream.flush();
  }
  const plan = stream.plan(revision);
  const itemsByBlockId = new Map(plan.items.map((item) => [item.blockId, item]));
  const sections = [];
  let surfaceQueue = [];
  let groupIndex = 0;

  const flushSurfaceQueue = () => {
    if (surfaceQueue.length === 0) return;
    for (let offset = 0; offset < surfaceQueue.length; offset += MAX_SURFACE_GROUP_BLOCKS) {
      const slice = surfaceQueue.slice(offset, offset + MAX_SURFACE_GROUP_BLOCKS);
      sections.push({
        kind: 'surface',
        key: `${idPrefix}:surface-${groupIndex}`,
        blocks: slice,
      });
      groupIndex += 1;
    }
    surfaceQueue = [];
  };

  for (const block of plan.blocks) {
    const item = itemsByBlockId.get(block.id);
    if ((block.type === 'html' || block.type === 'svg') && /:(?:html|svg)-\d+$/.test(block.id)) {
      flushSurfaceQueue();
      const source = typeof block.payload?.source === 'string' ? block.payload.source : '';
      const document = previewDocument(block.type, source, { mode: htmlSanitizeMode });
      const cleanSource = source.replace(/\r?\n$/, '');
      sections.push({
        kind: 'html-or-svg',
        key: block.id,
        block,
        rawText: item?.rawText ?? source,
        sourceText: item?.sourceText ?? cleanSource,
        streamingOpen: item?.streamingOpen === true,
        document,
      });
      continue;
    }
    surfaceQueue.push(block);
  }
  flushSurfaceQueue();

  return Object.freeze({
    sections: Object.freeze(sections),
    blocks: plan.blocks,
    items: plan.items,
  });
}
