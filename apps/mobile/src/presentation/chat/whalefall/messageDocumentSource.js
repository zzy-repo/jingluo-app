/**
 * 单条助手消息维度的 `DocumentSource` 适配器。
 *
 * 护栏 1（防超长小说 50 块截断）：
 * 真实客户端的 `<ChatWorkbench>` 外层 `<FlashList>` 已经按消息粒度滚动，
 * 单条长小说回复即使超过 50 个自然段或混排多个块，气泡内也不会额外做分页上拉；
 * 因此本适配器显式突破 50 上限，默认一次性暴露整条消息的全部 `SourceBlock`
 * （`windowBlocks >= 512` 且随 `blocks.length` 自动扩容）。
 */

export const MESSAGE_SOURCE_WINDOW_MIN = 512;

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
    Object.keys(before.payload).length === 1 &&
    Object.keys(block.payload).length === 1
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
      const oldMap = new Map(previous.map((block) => [block.id, block]));
      const nextMap = new Map(nextBlocks.map((block) => [block.id, block]));
      const ops = [];

      for (const before of previous) {
        if (!nextMap.has(before.id)) {
          ops.push({ op: 'removeBlock', blockId: before.id, baseBlockRevision: before.revision });
        }
      }

      for (let index = 0; index < nextBlocks.length; index += 1) {
        const block = nextBlocks[index];
        const before = oldMap.get(block.id);
        if (before !== undefined) {
          if (before !== block) {
            ops.push(replacementOp(before, block));
          }
        } else {
          const prevBlock = index > 0 ? nextBlocks[index - 1] : null;
          ops.push({
            op: 'insertAfter',
            afterBlockId: prevBlock ? prevBlock.id : null,
            block,
          });
        }
      }

      const baseRevision = currentRevision;
      currentBlocks = [...nextBlocks];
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
