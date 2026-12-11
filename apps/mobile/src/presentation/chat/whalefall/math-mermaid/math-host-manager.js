/**
 * F02-A —— **进程内唯一的数学排版/测绘宿主管理器**（Shared Math Host Manager，≤1 个 WebView）
 *
 * 旧实现：`primitives.js` 对每个复杂公式直接 `createElement('WebView')` ⇒ 一屏 4 条公式就是 4 个
 * 常驻 WebView，100 / 500 条顺序浏览时按公式线性堆叠。
 *
 * 新实现（本模块）：所有复杂公式先向**同一个**管理器登记，管理器把同一帧内登记的公式合并成
 * **一个批次**，交给**唯一**的排版/测绘工作宿主排一遍，拿回真实宽高与基线后进**有界 LRU**；
 * 之后每条公式的静态展示只用「实测高度」建一个 `javaScriptEnabled:false` 的静态文档。
 *
 * 不变量：
 * - 并发装载的工作宿主 **恒 ≤ 1**（`inFlight` 唯一，批次串行）；
 * - 驻留结果**有界**（条目数 + 字节数双收口，超限 LRU 逐出）；
 * - 缺测量值即为 `status:'pending'`，**绝不猜高度**（旧实现的 `Math.ceil(box.scaledHeight)+8` 已删除）。
 *
 * 本文件不 import react / react-native（可被 Node 单测直接驱动）。
 */

import { buildMathWorkHostDocument, MATH_WORK_HOST_MAX_LATEX_CHARS, parseMathWorkHostMessage } from './math-work-host.js';
import { buildMathVectorWorkerDocument } from './math-vector-worker.js';
import { parseMathVectorReply } from './math-vector-protocol.js';

/** 驻留上限（有界静态结果：条目数 + 字节数双收口） */
export const MATH_HOST_CACHE_MAX_ENTRIES = 96;
export const MATH_HOST_CACHE_MAX_BYTES = 2 * 1024 * 1024;

/** 一批最多多少条公式（与工作宿主自身的批次上限一致） */
export const MATH_HOST_BATCH_LIMIT = 64;
export const MATH_HOST_QUEUE_LIMIT = 192;

/** 合批窗口：同一帧内登记的公式合并成一个批次（毫秒） */
export const MATH_HOST_COALESCE_MS = 24;

/** 单批次超时（超时即整批判失败并降级原文，绝不半渲染） */
export const MATH_HOST_BATCH_TIMEOUT_MS = 12_000;

/** 测量缓存键：尺寸依赖（显示模式 / 宽度 / 字号倍数）+ 内容 */
export function mathMeasureKey(latex, displayMode, widthPx, fontScale) {
  const mode = displayMode === true || displayMode === 'block' ? 'block' : 'inline';
  return `${mode}|w=${String(Math.round(widthPx))}|fs=${String(fontScale)}|${latex}`;
}

function utf8Bytes(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) bytes += 4;
    else bytes += 3;
  }
  return bytes;
}

export function createMathHostManager(options = {}) {
  const vectorWorker = options.vectorWorker === true;
  const coalesceMs = Number.isFinite(options.coalesceMs) ? options.coalesceMs : MATH_HOST_COALESCE_MS;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (handle) => clearTimeout(handle);

  const cache = new Map();
  let cachedBytes = 0;
  const pending = new Set();
  /**
   * 失败记忆：宿主超时/装载失败/回传畸形 ⇒ 该测量键**记住失败**，后续同键请求直接返回 `error`，
   * 由调用方原文逐字回退。没有这张表，槽位会"失败→重登记→再失败"地空转，
   * 屏幕上就是一条永远转圈的公式（既没排出来，也没回退）。
   */
  const failed = new Map();
  const retained = new Map();
  const deferred = new Map();
  function rememberFailure(key, code) {
    failed.delete(key);
    failed.set(key, code);
    if (failed.size > MATH_HOST_CACHE_MAX_ENTRIES) failed.delete(failed.keys().next().value);
  }
  const listeners = new Set();
  /** 待测批次队列（每个批次一个测量宽度/字号；同一 WebView 内绝不混两种测量宽度） */
  let queues = [];
  let flushTimer = 0;
  let inFlight = null;
  let inFlightTimer = 0;
  let batchSeq = 0;
  let itemSeq = 0;
  let errorCount = 0;
  let disposed = false;
  const counters = {
    requested: 0,
    cacheHits: 0,
    measured: 0,
    batches: 0,
    mergedIntoBatch: 0,
    clippedDetected: 0,
    inlineBaselineChecks: 0,
    inlineBaselineMaxDeltaPx: 0,
    failures: 0,
    timeouts: 0,
    evictions: 0,
    concurrentHostMax: 0,
    hostRetries: 0,
    canceledQueued: 0,
    canceledBatches: 0,
    maxPending: 0,
    degraded: 0,
  };
  let lastEngine = { katexVersion: null, devicePixelRatio: null, elapsedMs: null };

  function emit() {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // 监听器异常不得影响宿主状态机
      }
    }
  }

  function storeEntry(key, item) {
    const existing = cache.get(key);
    if (existing !== undefined) {
      cachedBytes -= existing.bytes;
      cache.delete(key);
    }
    const bytes = (item.vectorBytes ?? 0) + utf8Bytes(key) + 256;
    cache.set(key, { key, item, bytes });
    cachedBytes += bytes;
    while (cache.size > MATH_HOST_CACHE_MAX_ENTRIES || cachedBytes > MATH_HOST_CACHE_MAX_BYTES) {
      const first = cache.keys().next();
      if (first.done === true) break;
      const evicted = cache.get(first.value);
      cache.delete(first.value);
      cachedBytes -= evicted?.bytes ?? 0;
      counters.evictions += 1;
    }
  }

  function failBatch(batch, diagnosticCode, message) {
    /**
     * **崩溃/装载失败兜底**：同一条链路**重试一次**（真机上工作宿主渲染进程崩溃是可恢复的，
     * 换一个新的 WebView 实例往往就过了）；第二次仍失败才把该测量键记成失败 ⇒ 调用方降级。
     * 重试期间 pending 保持原样，调用方看到的仍是 `pending`，不会闪回退。
     */
    if (batch.retried !== true) {
      counters.hostRetries += 1;
      const retry = {
        ...batch,
        id: `${batch.id}-retry`,
        retried: true,
        timerId: null,
        createdAt: Date.now(),
      };
      counters.failures += 0;
      report('math-host-retry', { batchId: batch.id, diagnosticCode: String(diagnosticCode ?? '') });
      queues.unshift(retry);
      // 立刻装载新宿主（不经过合批窗口）：重试必须是"同一调用栈内换实例"，否则调用方会看到空档
      flush();
      emit();
      return;
    }
    counters.failures += 1;
    for (const item of batch.items) {
      pending.delete(item.key);
      rememberFailure(item.key, diagnosticCode);
    }
    counters.degraded += batch.items.length;
    report('math-host-failed', {
      batchId: batch.id,
      diagnosticCode: String(diagnosticCode ?? ''),
      message: String(message ?? ''),
      items: batch.items.length,
    });
    if (inFlight === batch) inFlight = null;
    refill();
    emit();
    scheduleFlush();
  }


  function settleInFlight(batch, result) {
    if (inFlight === null || inFlight.id !== batch.id) return;
    inFlight = null;
    if (inFlightTimer !== 0) {
      clearTimer(inFlightTimer);
      inFlightTimer = 0;
    }
    if (result.ok === false) {
      failBatch(batch, result.diagnosticCode, result.message);
      emit();
      scheduleFlush();
      return;
    }
    lastEngine = {
      katexVersion: result.katexVersion ?? lastEngine.katexVersion,
      devicePixelRatio: result.devicePixelRatio ?? lastEngine.devicePixelRatio,
      elapsedMs: result.elapsedMs ?? null,
    };
    const byId = new Map();
    for (const measured of result.items) byId.set(measured.id, measured);
    for (const item of batch.items) {
      const measured = byId.get(item.id);
      if (measured === undefined || measured.status !== 'ok') {
        counters.failures += 1;
        pending.delete(item.key);
        rememberFailure(item.key, measured?.diagnosticCode ?? 'MATH_WORK_HOST_ITEM_FAILED');
        continue;
      }
      storeEntry(item.key, {
        ...measured,
        markup: undefined,
        vector: measured.vector,
        vectorBytes: measured.vectorBytes,
        key: item.key,
        latex: item.latex,
        widthPx: item.widthPx,
        fontScale: item.fontScale,
      });
      counters.measured += 1;
      if (measured.clipped === true) counters.clippedDetected += 1;
      pending.delete(item.key);
    }
    refill();
    emit();
    scheduleFlush();
  }

  function armDeadline(batch) {
    if (inFlight !== batch || inFlightTimer !== 0) return;
    inFlightTimer = setTimer(() => {
      if (inFlight !== batch) return;
      inFlightTimer = 0;
      counters.timeouts += 1;
      settleInFlight(batch, {
        ok: false,
        diagnosticCode: batch.bridgeReady ? 'MATH_WORK_HOST_TIMEOUT' : 'MATH_WORK_HOST_TIMEOUT',
        message: batch.bridgeReady ? '工作宿主已初始化但未回传测量' : '工作宿主超时未回传测量；未收到初始化握手（脚本未启动或桥接不可用）',
      });
    }, MATH_HOST_BATCH_TIMEOUT_MS);
  }

  function sendBatch(batch) {
    counters.batches += 1;
    counters.mergedIntoBatch += batch.items.length;
    inFlight = batch;
    batch.bridgeReady = false;
    counters.concurrentHostMax = Math.max(counters.concurrentHostMax, 1);
    if (options.waitForMounted !== true) armDeadline(batch);
    emit();
  }

  function flush() {
    flushTimer = 0;
    if (disposed || inFlight !== null) return;
    if (queues.length === 0) return;
    const batch = queues.shift();
    if (batch.items.length === 0) { scheduleFlush(); return; }
    if (batch.items.length > MATH_HOST_BATCH_LIMIT) {
      const rest = batch.items.slice(MATH_HOST_BATCH_LIMIT);
      batch.items = batch.items.slice(0, MATH_HOST_BATCH_LIMIT);
      queues.unshift({ ...batch, id: ++batchSeq, items: rest });
    }
    sendBatch(batch);
  }

  /** 结构化宿主事件（诊断栏 / 证据脚本可读；不进日志洪泛） */
  const events = [];
  function report(type, detail = {}) {
    events.push(Object.freeze({ at: Date.now(), type, ...detail }));
    while (events.length > 32) events.shift();
    if (typeof options.onEvent === 'function') {
      try {
        options.onEvent(events[events.length - 1]);
      } catch {
        // 监听器异常不得影响状态机
      }
    }
  }

  function scheduleFlush() {
    if (disposed) return;
    if (flushTimer !== 0) return;
    if (inFlight !== null) return;
    if (queues.length === 0) return;
    flushTimer = setTimer(flush, coalesceMs);
  }

  function enqueue(key, request) {
    pending.add(key);
    counters.maxPending = Math.max(counters.maxPending, pending.size);
    let queue = queues.find((entry) => entry.widthPx === request.widthPx && entry.fontScale === request.fontScale && entry.vector === request.vector && entry.theme === request.theme);
    if (queue === undefined) {
      queue = {
        id: ++batchSeq,
        widthPx: request.widthPx,
        fontScale: request.fontScale,
        theme: request.theme,
        sessionNonce: request.sessionNonce,
        vector: request.vector === true,
        items: [],
      };
      queues.push(queue);
    }
    if (queue.items.some((existing) => existing.key === key)) return;
    queue.items.push({
      key,
      managed: retained.has(key),
      // Streaming revisions can reuse the same view node for different LaTeX.
      // Correlate worker replies with an opaque job identity, never that view ID.
      id: `math-job-${++itemSeq}`,
      latex: request.latex,
      displayMode: request.displayMode,
      widthPx: request.widthPx,
      fontScale: request.fontScale,
    });
    scheduleFlush();
  }

  function requestOf(request, enqueueMissing = true) {
    if (enqueueMissing) counters.requested += 1;
    const latex = typeof request?.latex === 'string' ? request.latex : '';
    const widthPx = Number.isFinite(request?.widthPx) && request.widthPx > 0 ? Math.floor(request.widthPx) : 320;
    const fontScale = Number.isFinite(request?.fontScale) && request.fontScale > 0 ? request.fontScale : 1;
    const displayMode = request?.displayMode === true || request?.displayMode === 'block';
    const vector = vectorWorker && request?.reading !== true;
    const theme = request?.theme === 'dark' ? 'dark' : 'light';
    const baseKey = `${theme}|${mathMeasureKey(latex, displayMode, widthPx, fontScale)}`;
    const key = vector ? `vector|${baseKey}` : baseKey;
    if (latex.length === 0) return { status: 'error', key, diagnosticCode: 'MATH_EMPTY_LATEX' };
    if (latex.length > MATH_WORK_HOST_MAX_LATEX_CHARS) return {status:'error',key,diagnosticCode:'MATH_WORK_HOST_FORMULA_LIMIT'};
    const cached = cache.get(key);
    if (cached !== undefined) {
      if (enqueueMissing) { counters.cacheHits += 1; cache.delete(key); cache.set(key, cached); }
      return { status: 'ready', key, measurement: cached.item };
    }
    if (disposed) return { status: 'error', key, diagnosticCode: 'MATH_HOST_DISPOSED' };
    const failure = failed.get(key);
    if (failure !== undefined) return { status: 'error', key, diagnosticCode: failure };
    if (pending.has(key)) return { status: 'pending', key };
    if (pending.size >= MATH_HOST_QUEUE_LIMIT) {
      if (enqueueMissing && retained.has(key)) deferred.set(key, request);
      return {status:'pending', key};
    }
    if (enqueueMissing) enqueue(key, {
      vector,
      latex,
      displayMode,
      widthPx,
      fontScale,
      theme,
      sessionNonce: typeof request?.sessionNonce === 'string' ? request.sessionNonce : 'wf-math',
    });
    return { status: 'pending', key };
  }

  function refill() {
    for (const [key, request] of deferred) {
      if (pending.size >= MATH_HOST_QUEUE_LIMIT) break;
      deferred.delete(key);
      requestOf(request);
    }
  }

  const manager = {
    /**
     * 登记一条公式的测量需求。
     *
     * @returns `{status:'ready', measurement}`（命中驻留）/ `{status:'pending'}`（已入批）/
     *          `{status:'error', diagnosticCode}`（宿主失败 ⇒ 调用方**原文逐字回退**）
     */
    request: requestOf,
    peek: request => requestOf(request, false),
    markMounted(batchId) {
      if (inFlight?.id === batchId) armDeadline(inFlight);
    },
    retain(request) {
      const {key} = requestOf(request, false);
      retained.set(key, (retained.get(key) ?? 0) + 1);
      requestOf(request);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = retained.get(key) ?? 0;
        if (count > 1) { retained.set(key,count - 1); return; }
        retained.delete(key);
        deferred.delete(key);
        if (inFlight?.items.some(item => item.key === key)) {
          if (inFlight.items.every(item => item.managed && !retained.has(item.key))) {
            if (inFlightTimer !== 0) clearTimer(inFlightTimer);
            inFlightTimer = 0;
            for (const item of inFlight.items) pending.delete(item.key);
            inFlight = null;
            counters.canceledBatches += 1;
            refill();
            emit();
            scheduleFlush();
          }
          return;
        }
        for (const queue of queues) queue.items = queue.items.filter(item => item.key !== key);
        queues = queues.filter(queue => queue.items.length > 0);
        if (pending.delete(key)) counters.canceledQueued += 1;
        refill();
      };
    },
    /** 订阅"测量结果/批次状态"变化（React 侧据此重渲染） */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 当前必须由**唯一**工作宿主渲染的批次（`null` = 空闲 ⇒ 不占 WebView） */
    activeBatch() {
      if (inFlight === null) return null;
      return Object.freeze({
        id: inFlight.id,
        widthPx: inFlight.widthPx,
        fontScale: inFlight.fontScale,
        theme: inFlight.theme,
        workerKind: inFlight.vector ? 'mathjax-svg' : 'katex-measurement',
        sessionNonce: inFlight.sessionNonce,
        items: Object.freeze(
          inFlight.items.map((item) => Object.freeze({ id: item.id, latex: item.latex, displayMode: item.displayMode }))
        ),
      });
    },
    /** 工作宿主文档（按当前批次重建；引擎文本由宿主注入后再装载） */
    activeBatchDocument() {
      const batch = manager.activeBatch();
      if (batch === null) return null;
      const input = {
        items: batch.items,
        widthPx: batch.widthPx,
        fontScale: batch.fontScale,
        theme: batch.theme,
        sessionNonce: batch.sessionNonce,
      };
      return batch.workerKind === 'mathjax-svg' ? buildMathVectorWorkerDocument(input) : buildMathWorkHostDocument(input);
    },
    /** 工作宿主回传消息入口（严格校验后才进缓存） */
    handleMessage(raw, batchId) {
      const batch = inFlight;
      if (batch === null || (batchId !== undefined && batchId !== batch.id)) {
        errorCount += 1;
        return { ok: false, diagnosticCode: 'MATH_WORK_HOST_UNEXPECTED_MESSAGE' };
      }
      if (typeof raw === 'string' && raw.length <= 128) {
        let envelope;
        try { envelope = JSON.parse(raw); } catch { /* use strict parser below */ }
        if (envelope?.kind === 'ready' && envelope.body?.diagnosticCode === 'MATH_WORK_HOST_READY') {
          batch.bridgeReady = true;
          return { ok: true, diagnosticCode: 'MATH_WORK_HOST_READY' };
        }
      }
      const parsed = batch.vector ? parseMathVectorReply(raw, batch) : parseMathWorkHostMessage(raw);
      if (parsed.ok !== true) {
        errorCount += 1;
        settleInFlight(batch, {
          ok: false,
          diagnosticCode: parsed.diagnosticCode,
          message: parsed.reasons.join('; '),
        });
        return { ok: false, diagnosticCode: parsed.diagnosticCode };
      }
      const probe = parsed.textProbeBaselinePx;
      if (probe !== null) {
        for (const item of parsed.items) {
          if (item.status !== 'ok' || item.displayMode !== false) continue;
          counters.inlineBaselineChecks += 1;
          const delta = Math.abs(item.baselinePx - probe);
          counters.inlineBaselineMaxDeltaPx = Math.max(
            counters.inlineBaselineMaxDeltaPx,
            Math.round(delta * 100) / 100
          );
        }
      }
      settleInFlight(batch, parsed);
      return { ok: true, diagnosticCode: 'MATH_WORK_HOST_SETTLED' };
    },
    /** 宿主报错（WebView onError / 装载失败） */
    handleHostError(code, batchId) {
      if (batchId !== undefined && batchId !== inFlight?.id) return;
      errorCount += 1;
      if (inFlight !== null) {
        settleInFlight(inFlight, {
          ok: false,
          diagnosticCode: ['MATH_WORK_HOST_LOAD_ERROR', 'MATH_WORK_HOST_HTTP_ERROR', 'MATH_WORK_HOST_RENDERER_GONE'].includes(code)
            ? code : 'MATH_WORK_HOST_LOAD_FAILED',
          message: String(code ?? ''),
        });
      }
    },
    stats() {
      return Object.freeze({
        ...counters,
        cacheEntries: cache.size,
        cacheBytes: cachedBytes,
        failedKeys: failed.size,
        pendingCount: pending.size,
        deferredCount: deferred.size,
        queuedBatches: queues.length,
        inFlight: inFlight !== null,
        errorCount,
        events: Object.freeze([...events]),
        katexVersion: lastEngine.katexVersion,
        lastBatchElapsedMs: lastEngine.elapsedMs,
        devicePixelRatio: lastEngine.devicePixelRatio,
      });
    },
    cacheSize() {
      return cache.size;
    },
    onLowMemory() {
      cache.clear();
      failed.clear();
      cachedBytes = 0;
      emit();
    },
    reset() {
      if (flushTimer !== 0) clearTimer(flushTimer);
      if (inFlightTimer !== 0) clearTimer(inFlightTimer);
      flushTimer = 0;
      inFlightTimer = 0;
      cache.clear();
      failed.clear();
      cachedBytes = 0;
      pending.clear();
      deferred.clear();
      queues = [];
      inFlight = null;
      // A reply retained by the native host must not match a later batch.
      errorCount = 0;
      for (const key of Object.keys(counters)) counters[key] = 0;
      lastEngine = { katexVersion: null, devicePixelRatio: null, elapsedMs: null };
      emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      manager.reset();
      listeners.clear();
    },
  };
  return manager;
}

let singleton = null;

/** 进程内单例（`primitives.js` 与 `App.js` 必须拿到**同一个**管理器，否则就不止一个工作宿主） */
export function getMathHostManager() {
  if (singleton === null) singleton = createMathHostManager({ waitForMounted: true, vectorWorker: true });
  return singleton;
}

/** 复位单例（测试/热重载） */
export function resetMathHostManager() {
  if (singleton !== null) singleton.dispose();
  singleton = null;
}
