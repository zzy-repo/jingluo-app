const DEFAULT_INTERVAL_MS = 16;
const DEFAULT_MAX_QUEUE_CHARS = 64 * 1024;
const DEFAULT_MAX_CHARS_PER_TICK = 4096;
const DEFAULT_MAX_BURST_CHARS_PER_TICK = 520;
const DEFAULT_EOF_BUDGET_TICKS = 7;
const SAFE_BOUNDARY_LOOKAHEAD = 64;
const MAX_BOUNDARY_WAIT_TICKS = 2;

export const ADAPTIVE_DRAIN_CONFIG = Object.freeze({
  intervalMs: DEFAULT_INTERVAL_MS,
  tier1MaxBacklog: 64,
  tier1Step: 8,
  tier2MaxBacklog: 400,
  tier2Step: 28,
  tier3MaxBacklog: 2000,
  tier3Ratio: 0.08,
  tier4Ratio: 0.12,
  tier4Cap: DEFAULT_MAX_BURST_CHARS_PER_TICK,
  eofBudgetTicks: DEFAULT_EOF_BUDGET_TICKS,
  safeBoundaryLookahead: SAFE_BOUNDARY_LOOKAHEAD,
  maxBoundaryWaitTicks: MAX_BOUNDARY_WAIT_TICKS,
});

const SHARED_GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function isSimpleStandaloneBmp(code) {
  // Printable ASCII (0x0020..0x007E) and CJK Unified Ideographs (0x4E00..0x9FFF) all have
  // UAX #29 Grapheme_Cluster_Break = Other; Other ÷ Other ALWAYS breaks in O(1).
  return (code >= 0x0020 && code <= 0x007e) || (code >= 0x4e00 && code <= 0x9fff);
}

function snapToGraphemeBoundary(text, candidateEnd, safeLength) {
  if (candidateEnd <= 0 || candidateEnd >= safeLength) return candidateEnd;
  const prevCode = text.charCodeAt(candidateEnd - 1);
  const nextCode = text.charCodeAt(candidateEnd);
  if (isSimpleStandaloneBmp(prevCode) && isSimpleStandaloneBmp(nextCode)) {
    return candidateEnd;
  }
  // Walk window start back to a clean standalone base boundary so regional indicators / ZWJ runs stay intact
  let winStart = Math.max(0, candidateEnd - 32);
  while (winStart > 0 && !isSimpleStandaloneBmp(text.charCodeAt(winStart - 1)) && text.charCodeAt(winStart - 1) !== 0x000a) {
    winStart -= 1;
  }
  const winEnd = Math.min(safeLength, candidateEnd + 32);
  const slice = text.slice(winStart, winEnd);
  const relTarget = candidateEnd - winStart;

  if (SHARED_GRAPHEME_SEGMENTER !== null) {
    for (const { segment, index } of SHARED_GRAPHEME_SEGMENTER.segment(slice)) {
      if (index >= relTarget) break;
      if (index < relTarget && index + segment.length > relTarget) {
        return winStart + index;
      }
    }
    return candidateEnd;
  }

  const segments = graphemeSegmentsFallback(slice);
  for (let i = 0; i < segments.length; i += 1) {
    const item = segments[i];
    if (item.index >= relTarget) break;
    if (item.index < relTarget && item.index + item.segment.length > relTarget) {
      return winStart + item.index;
    }
  }
  return candidateEnd;
}

function graphemeSegmentsFallback(text) {
  const segments = [];
  let index = 0;
  for (const point of text) {
    const codePoint = point.codePointAt(0);
    const combining = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f\ufe0e\ufe0f\u20e3]/u.test(point)
      || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff)
      || (codePoint >= 0xe0020 && codePoint <= 0xe007f);
    const regionalIndicator = codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
    const previous = segments.at(-1);
    const previousIsRegional = previous !== undefined && previous.segment.codePointAt(0) >= 0x1f1e6
      && previous.segment.codePointAt(0) <= 0x1f1ff;
    const regionalCount = previousIsRegional ? Array.from(previous.segment).length : 0;
    if ((combining || point === '\u200d') && previous) previous.segment += point;
    else if (previous && previous.segment.endsWith('\u200d')) previous.segment += point;
    else if (regionalIndicator && previousIsRegional && regionalCount % 2 === 1) previous.segment += point;
    else segments.push({ segment: point, index });
    index += point.length;
  }
  return segments;
}

function completePrefix(text, finalize) {
  if (!text) return 0;
  let safe = text;
  if (!finalize) {
    const last = safe.charCodeAt(safe.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) safe = safe.slice(0, -1);
    while (safe.length > 0 && safe.charCodeAt(safe.length - 1) === 0x200d) {
      safe = safe.slice(0, -1);
    }
  }
  return safe.length;
}

/**
 * Smoothly releases text already persisted by the host. The host owns canonical
 * text; provide readCanonical(start, end) to support overflow without buffering
 * the full stream here. Offsets are UTF-16 code-unit offsets.
 */
export function createPresentationScheduler({
  onText,
  onError = () => {},
  onTerminal = () => {},
  readCanonical,
  mode = 'smooth',
  identity,
  isCurrent = () => true,
  now = () => Date.now(),
  setTimer = (callback, delay) => setTimeout(callback, delay),
  clearTimer = (timer) => clearTimeout(timer),
  intervalMs = DEFAULT_INTERVAL_MS,
  maxQueueChars = DEFAULT_MAX_QUEUE_CHARS,
  maxCharsPerTick = DEFAULT_MAX_CHARS_PER_TICK,
  initialBatchChars = Math.min(256, maxCharsPerTick),
  catchUpRatio = 0.5,
  eofBudgetTicks = DEFAULT_EOF_BUDGET_TICKS,
} = {}) {
  if (typeof onText !== 'function') throw new TypeError('onText must be a function');
  if (mode !== 'smooth' && mode !== 'immediate') throw new TypeError('mode must be "smooth" or "immediate"');
  if (!Number.isFinite(maxQueueChars) || maxQueueChars < 1) throw new RangeError('maxQueueChars must be positive');

  let pending = '';
  let timer = null;
  let closed = false;
  let finishing = false;
  let dispatching = false;
  let firstRelease = true;
  let lastInputAt = null;
  let smoothedCharsPerMs = 0;
  let terminalKind = null;
  let boundaryWaitTicks = 0;
  let finishingRemainingTicks = Math.max(1, eofBudgetTicks);
  let eofAtMs = null;
  let terminalAtMs = null;
  let releasedTextValue = '';
  const counts = {
    receivedChunks: 0, receivedChars: 0, releasedChunks: 0, releasedChars: 0,
    emittedBatches: 0, peakPendingChars: 0, staleChunks: 0,
    cancelledChars: 0, callbackErrors: 0, overflowChars: 0,
    totalDrainTicks: 0, maxCharsPerTick: 0, minCharsPerTick: 0,
  };

  const validIdentity = (candidate) => candidate === identity && isCurrent(candidate);
  const deferredChars = () => Math.max(0, counts.receivedChars - counts.releasedChars - pending.length);

  function clearScheduled() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  function snapshot() {
    const eofToDrainCompleteMs = eofAtMs !== null && terminalAtMs !== null
      ? Math.max(0, terminalAtMs - eofAtMs)
      : null;
    return Object.freeze({
      ...counts,
      pendingChunks: pending ? 1 : 0,
      pendingChars: pending.length + deferredChars(),
      bufferedChars: pending.length,
      deferredChars: deferredChars(),
      eofToDrainCompleteMs,
      closed, finishing, mode,
    });
  }

  function reportError(error) {
    counts.callbackErrors += 1;
    try { onError(error, identity); } catch { /* reporting must not revive a failed stream */ }
  }

  function settleTerminal() {
    if (!finishing || pending || deferredChars() > 0 || closed) return;
    clearScheduled();
    closed = true;
    finishing = false;
    terminalAtMs = now();
    try { onTerminal(terminalKind, identity, snapshot()); } catch (error) { reportError(error); }
  }

  function refill() {
    if (pending.length >= maxQueueChars || deferredChars() <= 0) return;
    if (typeof readCanonical !== 'function') {
      const missed = deferredChars();
      counts.cancelledChars += missed;
      reportError(new Error('presentation queue overflow requires readCanonical(start, end)'));
      // Canonical content remains owned by the host; this instance cannot safely
      // display a missing range without retaining an unbounded duplicate.
      counts.receivedChars -= missed;
      return;
    }
    const start = counts.releasedChars + pending.length;
    const end = Math.min(counts.receivedChars, start + (maxQueueChars - pending.length));
    let slice;
    try { slice = readCanonical(start, end); } catch (error) { reportError(error); return; }
    if (typeof slice !== 'string' || slice.length !== end - start) {
      reportError(new Error('readCanonical returned an incomplete range'));
      counts.cancelledChars += deferredChars();
      counts.receivedChars = counts.releasedChars + pending.length;
      return;
    }
    pending += slice;
    counts.peakPendingChars = Math.max(counts.peakPendingChars, pending.length);
  }

  function release(text) {
    if (!text || closed) return;
    if (!validIdentity(identity)) {
      counts.staleChunks += 1;
      abort(false, 'stale');
      return;
    }
    counts.emittedBatches += 1;
    counts.releasedChunks += 1;
    counts.releasedChars += text.length;
    releasedTextValue += text;
    counts.maxCharsPerTick = Math.max(counts.maxCharsPerTick, text.length);
    counts.minCharsPerTick = counts.minCharsPerTick === 0
      ? text.length
      : Math.min(counts.minCharsPerTick, text.length);
    try {
      dispatching = true;
      onText(text, identity, snapshot());
    } catch (error) {
      reportError(error);
      abort(false, 'failed');
    } finally {
      dispatching = false;
      if (!closed && !finishing && pending && mode === 'immediate') drain(Infinity, true);
    }
  }

  function adjustSafeSliceEnd(end) {
    if (end <= 0 || boundaryWaitTicks >= MAX_BOUNDARY_WAIT_TICKS) return { end, waited: false };
    const lookbackStart = Math.max(0, end - SAFE_BOUNDARY_LOOKAHEAD);
    const windowSlice = pending.slice(lookbackStart, end);
    const relLt = windowSlice.lastIndexOf('<');
    const relGt = windowSlice.lastIndexOf('>');
    if (relLt > relGt) {
      const ltPos = lookbackStart + relLt;
      const nextGt = pending.indexOf('>', end);
      const hasCloseSoon = nextGt !== -1 && nextGt - ltPos <= SAFE_BOUNDARY_LOOKAHEAD;
      const awaitingMore = pending.length - ltPos < SAFE_BOUNDARY_LOOKAHEAD;
      if (hasCloseSoon || awaitingMore) return { end: ltPos, waited: true };
    }
    const lineStart = pending.lastIndexOf('\n', end - 1) + 1;
    const linePrefix = pending.slice(lineStart, end);
    if (/^ {0,3}(?:`{1,2}|~{1,2})$/.test(linePrefix)) {
      return { end: lineStart, waited: true };
    }
    return { end, waited: false };
  }

  function takePrefix(limit, finalize) {
    const safeLength = completePrefix(pending, finalize);
    if (safeLength <= 0) return '';
    let end = Math.min(safeLength, limit);
    if (end < safeLength) {
      end = snapToGraphemeBoundary(pending, end, safeLength);
      if (!finalize) {
        const adjusted = adjustSafeSliceEnd(end);
        if (adjusted.waited) boundaryWaitTicks += 1;
        else boundaryWaitTicks = 0;
        end = adjusted.end;
      } else {
        boundaryWaitTicks = 0;
      }
    } else {
      boundaryWaitTicks = 0;
    }
    if (end <= 0) return '';
    const text = pending.slice(0, end);
    pending = pending.slice(end);
    return text;
  }

  function adaptiveStepFor(backlog) {
    let tierStep;
    if (backlog <= ADAPTIVE_DRAIN_CONFIG.tier1MaxBacklog) {
      tierStep = ADAPTIVE_DRAIN_CONFIG.tier1Step;
    } else if (backlog <= ADAPTIVE_DRAIN_CONFIG.tier2MaxBacklog) {
      tierStep = ADAPTIVE_DRAIN_CONFIG.tier2Step;
    } else if (backlog <= ADAPTIVE_DRAIN_CONFIG.tier3MaxBacklog) {
      tierStep = Math.max(40, Math.ceil(backlog * ADAPTIVE_DRAIN_CONFIG.tier3Ratio));
    } else {
      tierStep = Math.min(
        ADAPTIVE_DRAIN_CONFIG.tier4Cap,
        Math.max(160, Math.ceil(backlog * ADAPTIVE_DRAIN_CONFIG.tier4Ratio)),
      );
    }
    if (!finishing) return Math.min(maxCharsPerTick, tierStep);
    const ticksLeft = Math.max(1, finishingRemainingTicks);
    const eofDynamic = Math.ceil(backlog / ticksLeft);
    finishingRemainingTicks = Math.max(1, finishingRemainingTicks - 1);
    return Math.min(maxCharsPerTick, Math.max(tierStep, eofDynamic));
  }

  function drain(limit, finalize = false) {
    if (closed || dispatching) return;
    const text = takePrefix(limit, finalize);
    if (text) release(text);
    if (closed) return;
    refill();
    if (finishing) settleTerminal();
  }

  function schedule() {
    if (closed || timer !== null || (!pending && deferredChars() === 0)) return;
    let token;
    token = setTimer(() => {
      if (timer !== token) return;
      timer = null;
      if (closed) return;
      counts.totalDrainTicks += 1;
      const backlog = pending.length + deferredChars();
      const step = adaptiveStepFor(backlog);
      const finalize = finishing && backlog <= step;
      drain(step, finalize);
      if (!closed && (pending || deferredChars() > 0)) schedule();
    }, intervalMs);
    timer = token;
  }

  function abort(flush, kind) {
    if (closed) return;
    clearScheduled();
    finishing = true; // prevent push/reentrant scheduling while terminal data is released
    if (flush && pending) {
      const text = takePrefix(Infinity, true);
      release(text);
    }
    const dropped = pending.length + deferredChars();
    counts.cancelledChars += dropped;
    pending = '';
    closed = true;
    terminalKind = kind;
    terminalAtMs = now();
    try { onTerminal(kind, identity, snapshot()); } catch (error) { reportError(error); }
  }

  function push(delta, candidate = identity) {
    if (closed || finishing || typeof delta !== 'string' || delta.length === 0) return false;
    if (!validIdentity(candidate)) {
      counts.staleChunks += 1;
      return false;
    }
    const alreadyDeferred = deferredChars();
    counts.receivedChunks += 1;
    counts.receivedChars += delta.length;
    const at = now();
    if (lastInputAt !== null && at > lastInputAt) {
      const rate = delta.length / (at - lastInputAt);
      smoothedCharsPerMs = smoothedCharsPerMs ? smoothedCharsPerMs * 0.7 + rate * 0.3 : rate;
    }
    lastInputAt = at;

    const available = alreadyDeferred > 0 ? 0 : Math.max(0, maxQueueChars - pending.length);
    const accepted = Math.min(delta.length, available);
    if (accepted) pending += delta.slice(0, accepted);
    if (accepted < delta.length) counts.overflowChars += delta.length - accepted;
    counts.peakPendingChars = Math.max(counts.peakPendingChars, pending.length);

    if (mode === 'immediate') {
      drain(Infinity, true);
      return true;
    }
    if (firstRelease) {
      firstRelease = false;
      // 首个非空流式分片到达时直接同步释放不超过 initialBatchChars (256) 的完整安全前缀，避免被 tier1Step=8 截断拖慢首字
      drain(initialBatchChars);
    }
    schedule();
    return true;
  }

  function finish() {
    if (closed || finishing) return;
    finishing = true;
    finishingRemainingTicks = Math.max(1, eofBudgetTicks);
    eofAtMs = now();
    terminalKind = 'finished';
    // EOF establishes that a final combining/grapheme sequence is complete.
    if (!pending && deferredChars() > 0) refill();
    schedule();
    settleTerminal();
  }

  return Object.freeze({
    push,
    finish,
    stop({ flush = true } = {}) { abort(flush, 'stopped'); },
    fail(error, { flush = true } = {}) { if (!closed) { reportError(error); abort(flush, 'failed'); } },
    cancel() { abort(false, 'cancelled'); },
    releasedText: () => releasedTextValue,
    stats: snapshot,
  });
}
