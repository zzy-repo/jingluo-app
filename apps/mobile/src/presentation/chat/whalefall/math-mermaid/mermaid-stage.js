/**
 * F02-B —— **Mermaid 真实图形链路编排**（App 侧薄层，纯 JS，不 import react）
 *
 * 链路（每一步都有可观测事实，缺一步就是没接通）：
 *
 * ```
 * Mermaid 源码 ──► 唯一共享 GraphicsWorkHost.prepare()  ──► 工作宿主文档（CSP 哈希锁）
 *              ──► WebView 执行**随包锁定** mermaid@11.12.0 ──► 回传 SVG（kind:'svg'）
 *              ──► GraphicsWorkHost.ingest()（sanitizeSvg 白名单）──► 缓存
 *              ──► drawCached()（javaScriptEnabled:false 静态查看器）──► 屏幕上的真实图形
 * ```
 *
 * 与旧"`<svg>` 源码查看器"的区别是**可判定的**：本模块回传的证据里
 * `engineExecuted === true`（引擎真的在 DOM 里跑过）、`mermaidVersion` 来自锁定资产、
 * `renderedGraphic === true`（拿到的是净化后的 `<svg>`，不是源码文本）。
 *
 * 红线：拿不到 SVG / 净化失败 / 槽位不可用 —— 一律**降级为源码块并给出诊断码**，绝不虚报。
 */

import {
  GRAPHICS_WORK_HOST_LOCKED_ASSET,
  buildGraphicsWorkHostHtml,
  validateGraphicsWorkHostAsset,
} from '@whalefall/renderer/native';

import { verifyGraphicsWorkHostDocument } from '@whalefall/renderer/native';
import { MERMAID_SOURCE_META, getLoadedMermaidText } from './offline-assets-loader.js';
import { MERMAID_OFFLINE_ASSET, offlineMermaidAssetSummary } from './offline-mermaid.js';

/** 锁定资产三元一致性：App 清单 = 源码模块字节 = SDK 常量（任一不等即拒绝开工作宿主） */
export function verifyLockedMermaidAsset({ requireLoaded = false } = {}) {
  const reasons = [];
  const sdk = validateGraphicsWorkHostAsset(MERMAID_OFFLINE_ASSET);
  if (sdk.ok !== true) reasons.push(...sdk.reasons);
  if (MERMAID_SOURCE_META.sha256 !== GRAPHICS_WORK_HOST_LOCKED_ASSET.sha256) {
    reasons.push('mermaid-source.js sha256 与 SDK 锁定资产不一致（先重跑 gen-offline-source-text.mjs）');
  }
  if (MERMAID_SOURCE_META.scriptCspHash !== GRAPHICS_WORK_HOST_LOCKED_ASSET.scriptCspHash) {
    reasons.push('mermaid-source.js scriptCspHash 与 SDK 锁定资产不一致');
  }
  if (MERMAID_SOURCE_META.byteLength !== GRAPHICS_WORK_HOST_LOCKED_ASSET.byteLength) {
    reasons.push('mermaid-source.js 字节数与 SDK 锁定资产不一致');
  }
  if (requireLoaded) {
    const loadedText = getLoadedMermaidText();
    if (typeof loadedText !== 'string' || loadedText.length === 0) reasons.push('mermaid 引擎文本尚未加载');
  }
  return Object.freeze({
    ok: reasons.length === 0,
    reasons: Object.freeze(reasons),
    asset: offlineMermaidAssetSummary(),
    bytes: MERMAID_SOURCE_META.byteLength,
    scriptCspHash: MERMAID_SOURCE_META.scriptCspHash,
  });
}

/** SDK 文档里的引擎 `<script>` 是**空占位**（注释），由宿主在此原样替换成锁定资产文本 */
export function injectLockedGraphicsAsset(html, assetText = getLoadedMermaidText()) {
  if (typeof assetText !== 'string' || assetText.length === 0) {
    throw new Error('mermaid locked engine asset not loaded yet');
  }
  const openTag = html.indexOf('<script integrity="');
  if (openTag < 0) throw new Error('graphics work host document is missing the locked-asset <script integrity> tag');
  const contentStart = html.indexOf('>', openTag) + 1;
  if (contentStart <= 0) throw new Error('graphics work host document has a malformed locked-asset tag');
  const closeTag = html.indexOf('</script>', contentStart);
  if (closeTag < 0) throw new Error('graphics work host document locked-asset tag is not closed');
  const injected = html.slice(0, contentStart) + assetText + html.slice(closeTag);
  if (!injected.includes(MERMAID_SOURCE_META.scriptCspHash)) {
    throw new Error('injected document lost the locked CSP hash (script-src would reject the asset)');
  }
  return injected;
}

/** 解析工作宿主回传消息（引擎产物 = 不可信数据；只认 `svg` / `error` 两种 kind） */
export function parseGraphicsHostMessage(raw) {
  let envelope;
  try {
    envelope = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    return { ok: false, diagnosticCode: 'GRAPHICS_HOST_BAD_JSON', reasons: [String(error)] };
  }
  if (envelope === null || typeof envelope !== 'object') {
    return { ok: false, diagnosticCode: 'GRAPHICS_HOST_BAD_ENVELOPE', reasons: ['not an object'] };
  }
  if (envelope.kind === 'error') {
    return {
      ok: false,
      stage: typeof envelope.stage === 'string' ? envelope.stage : 'exec',
      diagnosticCode: 'GRAPHICS_ENGINE_ERROR',
      reasons: [typeof envelope.body === 'string' ? envelope.body : 'engine reported an error'],
    };
  }
  if (envelope.kind === 'stage') {
    return {
      ok: false,
      progress: true,
      stage: typeof envelope.stage === 'string' ? envelope.stage : 'exec',
      diagnosticCode: 'GRAPHICS_HOST_STAGE',
      reasons: [typeof envelope.body === 'string' ? envelope.body : 'stage'],
    };
  }
  if (envelope.kind !== 'svg' || typeof envelope.body !== 'string' || envelope.body.length === 0) {
    return { ok: false, diagnosticCode: 'GRAPHICS_HOST_BAD_SVG', reasons: ['kind must be svg with a string body'] };
  }
  const svg = envelope.body;
  return {
    ok: true,
    diagnosticCode: 'GRAPHICS_HOST_SVG_READY',
    svg,
    svgBytes: BufferByteLength(svg),
    /** 真实图形 vs 源码：必须出现 `<svg` 根元素，且不以源码关键字开头 */
    looksLikeSvg: /^\s*<svg[\s>]/i.test(svg) && !/^\s*(?:flowchart|graph|sequenceDiagram|stateDiagram|classDiagram)\b/.test(svg),
  };
}

function BufferByteLength(text) {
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

/**
 * 编排一次"源码 → 工作宿主 → 净化 SVG → 静态查看器"。
 *
 * @param host   `GraphicsWorkHost` 实例（**全进程唯一**，由 App 持有）
 * @param engine `{now()}` 注入时钟（测试可控）
 */
/**
 * **运行期**校验"注入 → CSP"一致性（不靠构建期假设）。
 *
 * 口径（与数学宿主 `F01-05b` 完全同一套，不允许第二套算法）：
 * 1. 文档 CSP 的 `script-src` 必须真的列出 `MERMAID_SOURCE_META.scriptCspHash`；
 * 2. 被注入到 `<script integrity="…">` 里的文本必须**逐字节等于**随包资产文本
 *    （同一常量 `MERMAID_SOURCE_TEXT`，长度 + 逐字符相等），否则哈希必然对不上、
 *    脚本会被 CSP **静默**拒绝执行（真机表现为空白屏 + 零 logcat）。
 */
export function verifyInjectedDocument(html, expectedHash = MERMAID_SOURCE_META.scriptCspHash, assetText = getLoadedMermaidText()) {
  /**
   * **唯一实现**在 SDK：`verifyGraphicsWorkHostDocument()`。App 侧只做转调，
   * 禁止并存第二份哈希/字节口径算法（两套算法必然漂移）。
   */
  const verdict = verifyGraphicsWorkHostDocument(html, assetText ?? '', expectedHash);
  return Object.freeze({ ...verdict, stage: 'inject' });
}

export function createMermaidStage(host, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const history = [];
  let disposed = false;

  function record(event) {
    history.push(Object.freeze({ at: new Date(now()).toISOString(), ...event }));
    while (history.length > 16) history.shift();
  }

  return {
    /**
     * 打开一个图：返回工作宿主可上屏的节点 + 文档（脚本开关只在这一实例内为 true）。
     */
    prepare(request) {
      const startedAt = now();
      const prepared = host.prepare(request);
      record({
        event: prepared.ok ? 'prepare-ok' : 'prepare-failed',
        blockId: request.blockId,
        ok: prepared.ok,
        reason: prepared.ok ? prepared.plan.reasonCode : prepared.reason,
        ms: now() - startedAt,
      });
      if (!prepared.ok) {
        return {
          ok: false,
          diagnosticCode: prepared.diagnosticCode,
          reason: prepared.reason,
          plan: prepared.plan,
          fallbackText: prepared.fallbackSource?.text ?? '',
        };
      }
      const documentHtml = injectLockedGraphicsAsset(prepared.document.html);
      const injection = verifyInjectedDocument(documentHtml);
      record({
        event: injection.ok ? 'inject-verified' : 'inject-rejected',
        ok: injection.ok,
        reason: injection.reasonCode,
        injectedBytes: injection.injectedBytes,
        assetBytes: injection.assetBytes,
      });
      if (!injection.ok) {
        prepared.node.platformLease?.release();
        return {
          ok: false,
          stage: 'inject',
          diagnosticCode: injection.reasonCode,
          reason: `injected=${String(injection.injectedBytes)}B asset=${String(injection.assetBytes)}B cspHash=${String(
            injection.cspHasHash
          )}`,
          plan: prepared.plan,
          fallbackText: prepared.plan?.previewSource ?? '',
          injection,
        };
      }
      return {
        ok: true,
        leaseId: prepared.leaseId,
        lease: prepared.node.platformLease,
        plan: prepared.plan,
        posture: prepared.posture,
        injection,
        documentHtml,
        csp: prepared.document.csp,
        scriptIntegrity: prepared.document.scriptIntegrity,
        assetVersion: prepared.document.assetVersion,
        startedAt,
      };
    },
    /** 引擎回传 SVG → 净化 → 缓存（净化不过即在这里断链） */
    ingest(run, rawMessage) {
      if (disposed) return { ok: false, diagnosticCode: 'GRAPHICS_STAGE_DISPOSED', reasons: [] };
      // prepare 路径携带租约；文档面复用的 run 由调用侧先校验 node.platformLease。
      if (run.lease != null && run.lease.getSnapshot() !== true) {
        return { ok: false, diagnosticCode: 'GRAPHICS_HOST_LEASE_INACTIVE', reasons: [] };
      }
      const parsed = parseGraphicsHostMessage(rawMessage);
      const firstRenderMs = now() - run.startedAt;
      /* F02-B：桥接心跳（`{kind:'stage'}`）是**进度**不是错误——必须优先透传且**不关闭租约**，
         否则 `bridge-ready` 会把 host.close() 掉，屏幕侧永远进不到进度分支。 */
      if (parsed.progress === true) {
        return {
          ok: false,
          progress: true,
          stage: parsed.stage,
          diagnosticCode: parsed.diagnosticCode,
          reasons: parsed.reasons,
          firstRenderMs,
        };
      }
      if (parsed.ok !== true) {
        record({ event: 'engine-error', diagnosticCode: parsed.diagnosticCode, reasons: parsed.reasons });
        host.close();
        return { ok: false, diagnosticCode: parsed.diagnosticCode, firstRenderMs, reasons: parsed.reasons };
      }
      const ingested = host.ingest(run.leaseId, parsed.svg, { diagramType: run.plan.diagramType });
      record({
        event: 'ingest',
        status: ingested.status,
        diagnosticCode: ingested.diagnosticCode,
        svgBytes: parsed.svgBytes,
        firstRenderMs,
      });
      if (ingested.status !== 'cached') {
        return {
          ok: false,
          diagnosticCode: ingested.diagnosticCode,
          firstRenderMs,
          reasons: ingested.reasons,
          engineExecuted: true,
        };
      }
      return {
        ok: true,
        cacheKey: ingested.cacheKey,
        entry: ingested.entry,
        firstRenderMs,
        svgBytes: parsed.svgBytes,
        engineExecuted: true,
        /** 存量结果来自 `sanitizeSvg` 白名单净化（未经净化的 SVG 不会走到这里） */
        sanitized: true,
        sanitizedSvg: ingested.entry?.sanitizedSvg ?? '',
      };
    },
    /** 从缓存按需绘制静态查看器（`javaScriptEnabled:false`）；同时量第二次渲染耗时 */
    draw(run, ingestResult, request) {
      const startedAt = now();
      const drawn = host.drawCached(ingestResult.cacheKey, { ...request, role: 'active-viewer' });
      const secondRenderMs = now() - startedAt;
      record({ event: drawn.ok ? 'draw-ok' : 'draw-failed', secondRenderMs, ok: drawn.ok });
      if (!drawn.ok) {
        return { ok: false, diagnosticCode: drawn.diagnosticCode, secondRenderMs };
      }
      return {
        ok: true,
        viewerHtml: drawn.document.html,
        node: drawn.node,
        viewerCsp: drawn.document.csp,
        secondRenderMs,
        nodeCount: ingestResult.entry?.nodeCount ?? 0,
        entry: ingestResult.entry,
      };
    },
    /** 一次完整取证的合并视图（App 直接把它交给证据层/诊断栏） */
    evidence(run, ingestResult, drawResult) {
      const asset = offlineMermaidAssetSummary();
      return Object.freeze({
        engineExecuted: ingestResult?.engineExecuted === true,
        mermaidVersion: asset.version,
        renderedGraphic: ingestResult?.ok === true && drawResult?.ok === true,
        sourceViewer: false,
        firstRenderMs: ingestResult?.firstRenderMs ?? null,
        secondRenderMs: drawResult?.secondRenderMs ?? null,
        svgBytes: ingestResult?.svgBytes ?? null,
        sanitized: ingestResult?.ok === true,
        nodeCount: drawResult?.nodeCount ?? null,
        diagramType: run?.plan?.diagramType ?? null,
        strategy: run?.plan?.strategy ?? null,
        csp: run?.csp ?? null,
        assetId: asset.assetId,
        assetVersion: asset.version,
        history: Object.freeze([...history]),
      });
    },
    history() {
      return Object.freeze([...history]);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      host.close();
    },
  };
}

/** 供单测/证据脚本用：文档装配的纯函数入口（不经 WebView） */
export function buildMermaidHostDocumentForTest({ source, theme = 'light', widthPx = 320, heightPx = 200, sessionNonce = 'test' }) {
  const document_ = buildGraphicsWorkHostHtml({ source, theme, widthPx, heightPx, sessionNonce });
  return { ...document_, html: injectLockedGraphicsAsset(document_.html) };
}
