/**
 * `apps/playground-expo/src/math-mermaid` — **离线数学 / 图形资产与路由** barrel
 *
 * - `katex-offline-assets.js`：自动生成（`docs/evidence/w5/d2/scripts/t2-offline-katex-assets.mjs`），
 *   随包 KaTeX 引擎/CSS/字体 data URL + SHA-256 清单；
 * - `offline-math.js`：路由分级 + 真实排版 + 静态离线文档装配（纯 JS）；
 * - `math-bridge.js`：宿主接缝（`PlatformPrimitives.renderMath` 调用它）；
 * - `offline-mermaid.js`：锁定离线 Mermaid 资产的契约与宿主文档装配（任务 3 的 app 侧）。
 */

export {
  KATEX_ENGINE_VERSION,
  KATEX_SOURCE_META,
  MATHJAX_ENGINE_META,
  MERMAID_SOURCE_META,
  preloadKatexAssets,
  preloadMathAssets,
  preloadMathjaxAsset,
  preloadMermaidAsset,
} from './offline-assets-loader.js';

export {
  KATEX_BUNDLED_FAMILIES,
  KATEX_LOCKED_RENDER_OPTIONS,
  MATH_DOC_CSP,
  MATH_ROUTE,
  buildMathHostProps,
  buildMathHtmlDocument,
  createOfflineMathEngine,
  hasDeepseekBeautification,
  hintFontFamilies,
  isDangerousLatexCommand,
  isNativeFastSubset,
  mathRenderCounters,
  offlineMathAssetSummary,
  resetMathRenderCounters,
  resetOfflineMathEngine,
  resolveMathRoute,
  typesetComplexMath,
  WEBVIEW_RING_SIZE,
} from './offline-math.js';

export {
  MATH_MEASURE_BRIDGE_CSP_HASH,
  MATH_MEASURE_BRIDGE_SCRIPT,
  MATH_WORK_HOST_ENGINE,
  MATH_WORK_HOST_MAX_BATCH,
  MATH_WORK_HOST_REQUIRED_CSP,
  assertLockedMathEngine,
  buildMathWorkHostDocument,
  inlineBaselineDeltaPx,
  injectLockedMathEngine,
  mathEngineSourceText,
  normalizeMathBatch,
  parseMathWorkHostMessage,
} from './math-work-host.js';

export {
  MATH_HOST_BATCH_LIMIT,
  MATH_HOST_BATCH_TIMEOUT_MS,
  MATH_HOST_CACHE_MAX_BYTES,
  MATH_HOST_CACHE_MAX_ENTRIES,
  MATH_HOST_COALESCE_MS,
  createMathHostManager,
  getMathHostManager,
  mathMeasureKey,
  resetMathHostManager,
} from './math-host-manager.js';

export {
  MATH_READING_CSP,
  MATH_READING_LAYOUT,
  buildMathReadingDocument,
} from './math-reading.js';

export {
  PRIVILEGED_KINDS,
  WEBVIEW_KIND,
  noteWebviewMount,
  noteWebviewUnmount,
  resetWebviewBudget,
  webviewBudgetSnapshot,
} from './webview-budget.js';

export {
  buildMermaidHostDocumentForTest,
  createMermaidStage,
  injectLockedGraphicsAsset,
  verifyInjectedDocument,
  parseGraphicsHostMessage,
  verifyLockedMermaidAsset,
} from './mermaid-stage.js';

export { createMathBridge } from './math-bridge.js';

export {
  GRAPHICS_SCRIPT_DELIVERY,
  MERMAID_OFFLINE_ASSET,
  offlineMermaidAssetSummary,
} from './offline-mermaid.js';

export { MERMAID_SOURCE_META as MERMAID_META } from './offline-assets-loader.js';
