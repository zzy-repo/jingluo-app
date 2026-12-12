/**
 * 单条助手消息维度的 `DocumentSource` 适配器。
 *
 * 护栏 1（防超长小说 50 块截断）：
 * 真实客户端的 `<ChatWorkbench>` 外层 `<FlashList>` 已经按消息粒度滚动，
 * 单条长小说回复即使超过 50 个自然段或混排多个块，气泡内也不会额外做分页上拉；
 * 因此本适配器显式突破 50 上限，默认一次性暴露整条消息的全部 `SourceBlock`
 * （`windowBlocks >= 512` 且随 `blocks.length` 自动扩容）。
 *
 * 性能护栏 2（零无效 AST 重建）：
 * - 全量引用恒等时零 `Map` 分配直接短路；
 * - 尾部单块增量追加（99%+ 流式帧）走 $O(1)$ 尾块快速通道；
 * - 即使上游传入新对象引用但 `payload` 完全未变，也绝不误发 `replaceBlock` 导致已闭合前缀块 AST 被销毁重排。
 */

export const MESSAGE_SOURCE_WINDOW_MIN = 512;

function isSingleTextPayload(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') return false;
  let count = 0;
  for (const k in payload) {
    if (Object.prototype.hasOwnProperty.call(payload, k)) count += 1;
    if (count > 1) return false;
  }
  return count === 1;
}

function isSingleSourcePayload(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.source !== 'string') return false;
  let count = 0;
  for (const k in payload) {
    if (Object.prototype.hasOwnProperty.call(payload, k)) count += 1;
    if (count > 1) return false;
  }
  return count === 1;
}

function payloadsIdentical(before, block) {
  if (before === block) return true;
  if (before.type !== block.type || before.version !== block.version) return false;
  const pA = before.payload;
  const pB = block.payload;
  if (pA === pB) return true;
  if (block.type === 'markdown' && isSingleTextPayload(pA) && isSingleTextPayload(pB)) {
    return pA.text === pB.text;
  }
  if ((block.type === 'html' || block.type === 'svg') && isSingleSourcePayload(pA) && isSingleSourcePayload(pB)) {
    return pA.source === pB.source;
  }
  return false;
}

function replacementOp(before, block) {
  const oldText = before?.payload?.text;
  const nextText = block?.payload?.text;
  if (
    before.type === 'markdown' &&
    block.type === before.type &&
    before.version === block.version &&
    typeof oldText === 'string' &&
    typeof nextText === 'string' &&
    nextText.length > oldText.length &&
    nextText.startsWith(oldText) &&
    isSingleTextPayload(before.payload) &&
    isSingleTextPayload(block.payload)
  ) {
    return {
      op: 'appendText',
      blockId: block.id,
      baseBlockRevision: before.revision,
      nextBlockRevision: block.revision,
      delta: nextText.slice(oldText.length),
    };
  }
  return {
    op: 'replaceBlock',
    blockId: block.id,
    baseBlockRevision: before.revision,
    block,
  };
}

function cursorOf(block) {
  return `wf-msg:block:${block.id}`;
}

export function createMessageDocumentSource({
  scopeKey,
  documentId,
  epoch,
  initialBlocks = [],
  initialRevision = 0,
}) {
  const resolvedScopeKey =
    typeof scopeKey === 'string' && scopeKey.length > 0
      ? scopeKey
      : typeof documentId === 'string' && documentId.length > 0
        ? documentId
        : 'jingluo.chat';
  const key = Object.freeze({ scopeKey: resolvedScopeKey, documentId });
  const subscribers = new Set();
  let currentEpoch = epoch;
  let currentBlocks = [...initialBlocks];
  let currentRevision = initialRevision;
  let seq = 0;

  function makeWindow(blocks, maxBlocks) {
    const limit = Number.isInteger(maxBlocks) && maxBlocks > 0
      ? Math.max(maxBlocks, blocks.length)
      : Math.max(blocks.length, MESSAGE_SOURCE_WINDOW_MIN);
    const slice = blocks.slice(0, limit);
    return Object.freeze({
      schemaVersion: 1,
      key,
      epoch: currentEpoch,
      revision: currentRevision,
      throughSeq: seq,
      blocks: Object.freeze(slice),
      beforeCursor: null,
      afterCursor: slice.length < blocks.length && slice.length > 0 ? cursorOf(slice[slice.length - 1]) : null,
    });
  }

  function emitPatch(ops, baseRevision, nextRevision, flush) {
    seq += 1;
    const patch = Object.freeze({
      schemaVersion: 1,
      key,
      epoch: currentEpoch,
      seq,
      baseRevision,
      nextRevision,
      ops: Object.freeze(ops.map(Object.freeze)),
      flush,
    });
    for (const onPatch of [...subscribers]) {
      try {
        onPatch(patch);
      } catch {
        // isolate subscriber errors
      }
    }
    return patch;
  }

  return Object.freeze({
    key,
    async load(request = {}) {
      if (request.key && (request.key.scopeKey !== key.scopeKey || request.key.documentId !== key.documentId)) {
        return Object.freeze({ ok: false, code: 'DOCUMENT_KEY_MISMATCH', retryable: false });
      }
      if (request.epoch !== undefined && request.epoch !== currentEpoch) {
        return Object.freeze({ ok: false, code: 'STALE_EPOCH', retryable: false });
      }
      const win = makeWindow(currentBlocks, request.maxBlocks);
      return Object.freeze({
        ok: true,
        value: win,
        window: win,
      });
    },
    subscribe(keyOrListener, maybeEpoch, maybeListener) {
      const onPatch = typeof keyOrListener === 'function' ? keyOrListener : maybeListener;
      const expectedEpoch = typeof keyOrListener === 'function' ? undefined : maybeEpoch;
      if (typeof onPatch !== 'function') return () => {};
      const wrapped = (patch) => {
        if (expectedEpoch !== undefined && patch.epoch !== expectedEpoch) return;
        onPatch(patch);
      };
      subscribers.add(wrapped);
      return () => {
        subscribers.delete(wrapped);
      };
    },
    commitBlocks(nextBlocks, { flush = false } = {}) {
      const previous = currentBlocks;
      const prevLen = previous.length;
      const nextLen = nextBlocks.length;

      // Fast-path 1: Same length — check prefix identity without Map allocations
      if (prevLen === nextLen) {
        let firstDiff = -1;
        for (let i = 0; i < prevLen; i += 1) {
          if (previous[i] !== nextBlocks[i]) {
            firstDiff = i;
            break;
          }
        }
        if (firstDiff === -1) {
          if (!flush) return null;
          const baseRevision = currentRevision;
          currentRevision += 1;
          return emitPatch([], baseRevision, currentRevision, true);
        }
        // Fast-path 2: Only the tail block changed (common streaming tick)
        if (firstDiff === prevLen - 1 && previous[firstDiff].id === nextBlocks[firstDiff].id) {
          const beforeTail = previous[firstDiff];
          const nextTail = nextBlocks[firstDiff];
          if (payloadsIdentical(beforeTail, nextTail)) {
            if (!flush) return null;
            const baseRevision = currentRevision;
            currentRevision += 1;
            return emitPatch([], baseRevision, currentRevision, true);
          }
          const op = replacementOp(beforeTail, nextTail);
          const nextStored = previous.slice();
          nextStored[firstDiff] = nextTail;
          currentBlocks = nextStored;
          const baseRevision = currentRevision;
          currentRevision += 1;
          return emitPatch([op], baseRevision, currentRevision, flush);
        }
      }

      const oldMap = new Map();
      for (let i = 0; i < prevLen; i += 1) {
        oldMap.set(previous[i].id, previous[i]);
      }
      const nextMap = new Map();
      for (let i = 0; i < nextLen; i += 1) {
        nextMap.set(nextBlocks[i].id, nextBlocks[i]);
      }
      const ops = [];

      for (let i = 0; i < prevLen; i += 1) {
        const before = previous[i];
        if (!nextMap.has(before.id)) {
          ops.push({ op: 'removeBlock', blockId: before.id, baseBlockRevision: before.revision });
        }
      }

      const mergedBlocks = new Array(nextLen);
      for (let index = 0; index < nextLen; index += 1) {
        const block = nextBlocks[index];
        const before = oldMap.get(block.id);
        if (before !== undefined) {
          if (payloadsIdentical(before, block)) {
            // Keep `before` so its revision stays aligned with ContentSurface's internal block revision
            mergedBlocks[index] = before;
          } else {
            ops.push(replacementOp(before, block));
            mergedBlocks[index] = block;
          }
        } else {
          const prevBlock = index > 0 ? mergedBlocks[index - 1] : null;
          ops.push({
            op: 'insertAfter',
            afterBlockId: prevBlock ? prevBlock.id : null,
            block,
          });
          mergedBlocks[index] = block;
        }
      }

      const baseRevision = currentRevision;
      currentBlocks = mergedBlocks;
      if (ops.length === 0 && !flush) {
        return null;
      }
      currentRevision += 1;
      return emitPatch(ops, baseRevision, currentRevision, flush);
    },
    getBlocks: () => currentBlocks,
    getRevision: () => currentRevision,
  });
}
