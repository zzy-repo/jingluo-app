/**
 * W5/D2 任务 2 —— **真实 KaTeX 标准排版在 Android Release 的接通层**（纯 JS，可被单测直跑）
 *
 * 三件事，且只做这三件事：
 * 1. **路由分级**（`resolveMathRoute`）：把一块公式分派到四条路线之一，顺序 = 安全优先；
 * 2. **真实排版**（`typesetComplexMath`）：用**随包离线** `katex.min.js`（锁定版本、`trust:false`、
 *    `maxSize:50`、`maxExpand:1000`）排版，并把产物交给 SDK 的 `createStandardMathTypesetter`
 *    做禁命令/预算/可执行标记前哨 —— 引擎产物一律当**不可信数据**处理；
 * 3. **静态离线文档装配**（`buildMathHtmlDocument` / `buildMathHostProps`）：
 *    把已净化的 KaTeX HTML + 随包 CSS + **base64 字体**装进一份 `script-src 'none'` 的静态文档，
 *    由 `javaScriptEnabled:false` 的 WebView 显示（**不联网、不读文件、不执行任何脚本**）。
 *
 * 本文件不 import react / react-native：宿主适配在 `primitives.js`，这里只产出纯数据与 props。
 */

import {
  createStandardMathTypesetter,
  FORBIDDEN_LATEX_COMMANDS,
} from '@whalefall/renderer/core';

import {
  KATEX_BUNDLED_FAMILIES_STATIC,
  KATEX_ENGINE_VERSION,
  KATEX_SOURCE_META,
  getLoadedKatexAssets,
} from './offline-assets-loader.js';

/* --------------------------------------------------------------- 路由分级 */

/** 四条路线（与验收表一一对应） */
export const MATH_ROUTE = Object.freeze({
  /** DeepSeek 非标准美化语法（scalebox/fcolorbox/raisebox/array…）→ 既有 Route B 原生美化 */
  DEEPSEEK_BEAUTY: 'route-b-deepseek',
  /** 原生快速子集（极简公式）→ SDK 原生排版（0 WebView） */
  NATIVE_FAST: 'native-fast',
  /** 复杂标准公式 → 随包离线真实 KaTeX（静态 WebView，`javaScriptEnabled:false`） */
  KATEX_STANDARD: 'katex-standard',
  /** 危险命令 / 超预算 / 引擎失败 → **原文逐字回退** */
  SOURCE_FALLBACK: 'fallback-source',
});

/**
 * DeepSeek 非标准美化命令（Route B 的专属语法）。
 *
 * 这些命令 KaTeX 不认识（要么报错回显、要么语义不同），**必须留在 Route B**：
 * 一旦误投给 KaTeX，屏幕上就会出现红色错误文本 —— 即"看得到的回归"。
 */
const DEEPSEEK_BEAUTY_PATTERN =
  /\\(?:scalebox|rotatebox|fbox|fcolorbox|colorbox|textcolor|raisebox|hspace|vspace|phantom|rule|color\b|boldsymbol|blacktriangleleft\b|triangleleft\b)|\\begin\s*\{\s*array\s*\}/;

/** 原生快速子集允许的命令（刻意保守：拿不准就交给真实 KaTeX，正确性优先） */
const NATIVE_FAST_COMMANDS = new Set([
  '\\frac',
  '\\sqrt',
  '\\pi',
  '\\alpha',
  '\\beta',
  '\\gamma',
  '\\delta',
  '\\theta',
  '\\lambda',
  '\\mu',
  '\\sigma',
  '\\phi',
  '\\omega',
  '\\Delta',
  '\\Omega',
  '\\pm',
  '\\mp',
  '\\times',
  '\\div',
  '\\cdot',
  '\\le',
  '\\leq',
  '\\ge',
  '\\geq',
  '\\neq',
  '\\approx',
]);

/** 原生快速子集可见字符集（命令剥离后，其余必须全命中这里） */
const NATIVE_FAST_CHARS = /^[0-9a-zA-Z+\-*/=().,\s{}^_]*$/;

/**
 * 判定"原生快速子集"：短、无环境/大运算符/伸缩定界符、命令全在白名单、字符集受控。
 *
 * 刻意保守 —— 任何拿不准的形态都落到 `katex-standard`（真实 KaTeX 一定正确），
 * 而不是让原生内核硬啃复杂公式产出错排。
 */
export function isNativeFastSubset(latex) {
  if (typeof latex !== 'string' || latex.length === 0 || latex.length > 80) return false;
  if (/\\begin\b|\\left|\\right|\\sum|\\int|\\prod|\\lim/.test(latex)) return false;
  // 嵌套（`\sqrt{\frac{1+\frac{x}{y}}{...}}` 这类）一定超出原生子集的排版能力 ⇒ 交给真实 KaTeX
  let depth = 0;
  let maxDepth = 0;
  let commands = 0;
  for (const match of latex.matchAll(/\\[a-zA-Z]+/g)) {
    if (!NATIVE_FAST_COMMANDS.has(match[0])) return false;
    commands += 1;
  }
  if (commands > 2) return false;
  for (const char of latex) {
    if (char === '{') {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (char === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  if (depth !== 0 || maxDepth > 1) return false;
  return NATIVE_FAST_CHARS.test(latex.replace(/\\[a-zA-Z]+/g, '')) && latex.trim().length > 0;
}

/** 是否为 DeepSeek 非标准美化语法 */
export function hasDeepseekBeautification(latex) {
  return typeof latex === 'string' && DEEPSEEK_BEAUTY_PATTERN.test(latex);
}

/* --------------------------------------------------------------- 真实引擎 */

/** 引擎锁定参数（与 `standard-engine-hook` 的契约常量一致；宿主不得改写） */
export const KATEX_LOCKED_RENDER_OPTIONS = Object.freeze({
  throwOnError: false,
  trust: false,
  strict: 'error',
  maxSize: 50,
  maxExpand: 1000,
  output: 'html',
});

/**
 * 由**随包离线** katex 模块构造 SDK 契约引擎（`(input) => {format, markup}`）。
 *
 * @param katexModule 形如 `{ renderToString }` 的模块（RN 侧来自 `require('./offline-katex/katex.min.js')`）
 * @param options.version 该模块自报版本；与清单锁定版本不一致时抛错（防止被替换成别的版本）
 */
export function createOfflineMathEngine(katexModule, options = {}) {
  const version = options.version ?? katexModule?.version ?? null;
  if (typeof katexModule?.renderToString !== 'function') {
    throw new Error('offline katex module must expose renderToString()');
  }
  if (version !== KATEX_ENGINE_VERSION) {
    throw new Error(
      `offline katex version mismatch: expected ${KATEX_ENGINE_VERSION}, got ${String(version)}`
    );
  }
  return (input) => ({
    format: 'html',
    markup: katexModule.renderToString(input.latex, {
      ...KATEX_LOCKED_RENDER_OPTIONS,
      displayMode: input.displayMode === true,
    }),
  });
}

let cachedTypesetter = null;

/** SDK 侧受限标准引擎排版器（禁命令 + 预算 + 可执行标记前哨；单例复用，纯函数无状态） */
function standardTypesetter(engine) {
  if (cachedTypesetter === null) {
    cachedTypesetter = createStandardMathTypesetter(engine);
  }
  return cachedTypesetter;
}

/** 复位内部单例（测试/热重载用；不改变任何预算语义） */
export function resetOfflineMathEngine() {
  cachedTypesetter = null;
}

/** 真实排版一块复杂标准公式（失败一律回退源码，绝不半渲染） */
export function typesetComplexMath(latex, options) {
  const engine = options?.engine;
  if (engine === undefined) {
    return {
      status: 'fallback-source',
      route: MATH_ROUTE.SOURCE_FALLBACK,
      rawLatex: latex,
      diagnosticCode: 'STANDARD_MATH_ENGINE_NOT_CONFIGURED',
    };
  }
  const result = standardTypesetter(engine).typeset(latex, {
    displayMode: options?.displayMode === true,
  });
  if (result.status !== 'typeset') {
    return {
      status: 'fallback-source',
      route: MATH_ROUTE.SOURCE_FALLBACK,
      rawLatex: latex,
      diagnosticCode: result.diagnosticCode,
    };
  }
  return {
    status: 'typeset',
    route: MATH_ROUTE.KATEX_STANDARD,
    rawLatex: latex,
    markup: result.markup,
    markupBytes: utf8Bytes(result.markup),
    format: result.format,
    requiredSanitizer: result.requiredSanitizer,
  };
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

/* ----------------------------------------------------------- 渲染计数（证据） */

const COUNTERS = {
  resolved: 0,
  routeBDeepseek: 0,
  nativeFast: 0,
  katexStandard: 0,
  sourceFallback: 0,
  webviewsBuilt: 0,
  katexMarkupBytes: 0,
};

/**
 * F02-A：**有界环形账本**（原实现是无界 `WEBVIEW_SOURCES.push()`，500 条公式顺序浏览即泄漏 500 条
 * 字符串，且"证据数组"本身成了内存增长点）。这里只保留最近 `WEBVIEW_RING_SIZE` 条 testID，
 * 只用于诊断栏/单测回读"最近建了哪几个静态宿主"，不再是历史全量。
 */
export const WEBVIEW_RING_SIZE = 8;
const WEBVIEW_RING = [];

function pushWebviewRing(testId) {
  WEBVIEW_RING.push(String(testId));
  while (WEBVIEW_RING.length > WEBVIEW_RING_SIZE) WEBVIEW_RING.shift();
  return WEBVIEW_RING;
}

/** 记录一条路由决策（供"0 WebView"计数证据使用） */
function countRoute(route) {
  COUNTERS.resolved += 1;
  if (route === MATH_ROUTE.DEEPSEEK_BEAUTY) COUNTERS.routeBDeepseek += 1;
  else if (route === MATH_ROUTE.NATIVE_FAST) COUNTERS.nativeFast += 1;
  else if (route === MATH_ROUTE.KATEX_STANDARD) COUNTERS.katexStandard += 1;
  else COUNTERS.sourceFallback += 1;
}

/** 渲染/建 WebView 计数快照（不可变；用于"普通 Markdown 与纯 ui@2 仍 0 WebView"） */
export function mathRenderCounters() {
  return Object.freeze({
    ...COUNTERS,
    webviewTestIds: Object.freeze([...WEBVIEW_RING]),
    webviewRingSize: WEBVIEW_RING_SIZE,
  });
}

/** 复位计数（每个验收场景开始时调用） */
export function resetMathRenderCounters() {
  COUNTERS.resolved = 0;
  COUNTERS.routeBDeepseek = 0;
  COUNTERS.nativeFast = 0;
  COUNTERS.katexStandard = 0;
  COUNTERS.sourceFallback = 0;
  COUNTERS.webviewsBuilt = 0;
  COUNTERS.katexMarkupBytes = 0;
  WEBVIEW_RING.length = 0;
}

/**
 * 路由分级（**一条公式 = 一个决策**，纯函数；顺序 = 安全优先）：
 *
 * 1. DeepSeek 非标准美化 → Route B（原生美化，0 WebView）
 * 2. 原生快速子集 → 原生路径（0 WebView）
 * 3. 复杂标准公式 → 真实 KaTeX（静态离线 WebView）
 * 4. 危险命令 / 超预算 / 引擎异常 → 原文逐字回退（SDK 护栏裁决，绝不"猜着渲染"）
 */
export function resolveMathRoute(latex, options) {
  const displayMode = options?.displayMode === true;
  if (hasDeepseekBeautification(latex)) {
    countRoute(MATH_ROUTE.DEEPSEEK_BEAUTY);
    return Object.freeze({
      route: MATH_ROUTE.DEEPSEEK_BEAUTY,
      rawLatex: latex,
      reason: 'DeepSeek 非标准美化语法 → 既有 Route B 兼容层',
    });
  }
  if (isNativeFastSubset(latex)) {
    countRoute(MATH_ROUTE.NATIVE_FAST);
    return Object.freeze({
      route: MATH_ROUTE.NATIVE_FAST,
      rawLatex: latex,
      reason: '极简公式命中原生快速子集 → SDK 原生排版',
    });
  }
  const typeset = typesetComplexMath(latex, { engine: options?.engine, displayMode });
  if (typeset.status !== 'typeset') {
    countRoute(MATH_ROUTE.SOURCE_FALLBACK);
    return Object.freeze({
      route: MATH_ROUTE.SOURCE_FALLBACK,
      rawLatex: latex,
      diagnosticCode: typeset.diagnosticCode,
      reason: '危险命令/超预算 → 原文逐字回退',
    });
  }
  countRoute(MATH_ROUTE.KATEX_STANDARD);
  COUNTERS.katexMarkupBytes += typeset.markupBytes;
  return Object.freeze({
    route: MATH_ROUTE.KATEX_STANDARD,
    rawLatex: latex,
    markup: typeset.markup,
    markupBytes: typeset.markupBytes,
    requiredSanitizer: typeset.requiredSanitizer,
    reason: '复杂标准公式 → 随包离线真实 KaTeX',
  });
}

/* --------------------------------------------------------- 静态离线文档 */

/**
 * 数学静态文档 CSP：**脚本全禁**、样式内联、字体与图片只允许 `data:`、连接/框架/对象全禁。
 * 与 Rich Host 的 static-html 策略同口径（`default-src 'none'` 起手），但多放行 `font-src data:`
 * ——因为 KaTeX 的字形必须随包内联，静态宿主默认的 `font-src 'none'` 会把公式变成豆腐块。
 */
export const MATH_DOC_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

/** 随包字族（来自生成清单；断言"最小必需"时以此为真源） */
export const KATEX_BUNDLED_FAMILIES = KATEX_BUNDLED_FAMILIES_STATIC;

/**
 * 字体装载提示：KaTeX 的字族选择发生在 CSS 选择器里（markup 本身不带字族名），
 * 因此这里按**标记特征**推断该块实际会用到哪些字族，只内联这几族（控制单块文档体积）。
 * 推断不到时退回 `KaTeX_Main`（正文数学必需族）+ `KaTeX_Math`（变量斜体）。
 */
export function hintFontFamilies(markup) {
  const families = new Set(['KaTeX_Main']);
  if (/[a-zA-Z]/.test(markup.replace(/<[^>]*>/g, '')) || /mathnormal|mi\b|mathit/.test(markup)) {
    families.add('KaTeX_Math');
  }
  if (/class="[^"]*sqrt|delimsizing|delim-size/.test(markup)) families.add('KaTeX_Size1');
  if (/op-limits|large-op|mop/.test(markup)) {
    families.add('KaTeX_Size1');
    families.add('KaTeX_Size2');
  }
  if (/delimsizing size3/.test(markup)) families.add('KaTeX_Size3');
  if (/delimsizing size4/.test(markup)) families.add('KaTeX_Size4');
  if (/mathbb|amsrm/.test(markup)) families.add('KaTeX_AMS');
  return Array.from(families).filter((family) => KATEX_BUNDLED_FAMILIES.includes(family)).sort();
}

/** 去掉不参与本块的字族 @font-face（保留其余规则原样，不重写 KaTeX 布局） */
function cssForFamilies(families) {
  const keep = new Set(families);
  const cssText = getLoadedKatexAssets()?.cssText ?? '';
  return cssText.replace(/@font-face\{[^}]*\}/g, (block) => {
    const family = /font-family:([^;]+);/.exec(block);
    if (family === null) return '';
    return keep.has(family[1].trim()) ? block : '';
  });
}

/** 纵深防御：即使上游前哨漏掉，也不让可执行/外链标记进入文档 */
function scrubMarkup(markup) {
  return String(markup)
    .replace(/<\s*\/?\s*script\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*iframe\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*object\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*embed\b[^>]*>/gi, '')
    .replace(/\son[a-z]{2,}\s*=\s*("[^"]*"|'[^']*'|[^\s>]*)/gi, '')
    .replace(/\s(?:src|href)\s*=\s*(["'])(?:https?:|\/\/|javascript:)[^"']*\1/gi, '');
}

const THEME_STYLE = {
  light: { background: '#FFFFFF', text: '#18191C' },
  dark: { background: '#121316', text: '#E6E8EC' },
};

/**
 * 装配静态离线数学文档（**零脚本、零网络、零文件访问**）。
 *
 * @returns `{html, bytes, fontsUsed, cssBytes, csp}` —— `bytes` 为真实 UTF-8 字节数（诊断栏与预算用）
 */
export function buildMathHtmlDocument(markup, options = {}) {
  const theme = options.theme === 'dark' ? 'dark' : 'light';
  const palette = THEME_STYLE[theme];
  const fontScale = Number.isFinite(options.fontScale) && options.fontScale > 0 ? Math.min(3, options.fontScale) : 1;
  const displayMode = options.displayMode === true;
  const widthPx = Number.isFinite(options.widthPx) && options.widthPx > 0 ? Math.floor(options.widthPx) : 360;
  const families = Array.isArray(options.families) && options.families.length > 0 ? options.families : hintFontFamilies(markup);
  const css = cssForFamilies(families);
  const body = scrubMarkup(markup);
  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${MATH_DOC_CSP}" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<style>
  /**
   * F01 根治点 ①：overflow hidden **已删除**。
   *
   * 旧实现用 html/body 上的 overflow hidden 把"测不准的高度"直接裁掉 —— 求和上下限、矩阵、
   * 嵌套根式的底部一行/括号尖角因此被切平。现在纵向内容由**实测高度**决定（宿主回传的
   * heightPx），横向超宽由 .wf-math-scroll 真滚动承载，任何方向都不靠裁切兜底。
   */
  html, body { margin: 0; padding: 0; background-color: ${palette.background}; color: ${palette.text};
    font-size: ${String(16 * fontScale)}px; -webkit-text-size-adjust: 100%; overflow: visible; }
  /* 零 padding / 零 margin：文档盒高 == 实测公式盒高（不再有 +8、+2px 4px 这类补偿量） */
  .wf-math { box-sizing: border-box; width: 100%; max-width: ${String(widthPx)}px; padding: 0; margin: 0;
    ${displayMode ? 'text-align: center;' : 'text-align: left; white-space: nowrap;'} }
  /* 公式内超宽 ⇒ 横向真滚动（不是裁掉右侧） */
  .wf-math-scroll { width: 100%; overflow-x: auto; overflow-y: visible; -webkit-overflow-scrolling: touch; }
  .wf-math .katex { color: ${palette.text}; }
    .wf-math .katex-display { margin: 0; width: max-content; min-width: 100%; }
</style>
<style>${css}</style>
</head>
<body>
<div class="wf-math${displayMode ? ' wf-math-display' : ''}"><div class="wf-math-scroll">${body}</div></div>
</body>
</html>`;
  return Object.freeze({
    html,
    bytes: utf8Bytes(html),
    cssBytes: utf8Bytes(css),
    fontsUsed: Object.freeze([...families]),
    csp: MATH_DOC_CSP,
  });
}

/**
 * 组装静态 WebView props（**`javaScriptEnabled` 恒 false**；只允许 `about:blank` 导航；
 * 不读文件、不写存储、不走混合内容）。
 *
 * F01 根治点 ②：**高度只来自共享工作宿主的真实测量**。
 *
 * 旧实现在这里是 `Math.ceil(node.box.scaledHeight) + 8`（原生近似排版盒 + 拍脑袋 8px），
 * 叠加文档里的 `overflow: hidden`，就等于"猜不准就裁掉"。现在：
 * - `measurement.heightPx` 是工作宿主里 KaTeX 真排版后的 `getBoundingClientRect().height`（向上取整）；
 * - 文档零 padding / 零 margin / `overflow: visible`，盒高与实测高逐像素对应 ⇒ 纵向零裁切；
 * - 横向超宽由 `.wf-math-scroll` 真滚动承载（`overflowXPx` 一并回传，供诊断栏与证据使用）；
 * - 缺测量值 ⇒ **直接抛错**（宁可显式失败，也绝不回退成猜高度）。
 */
export function buildMathHostProps(node, decision, options = {}) {
  if (decision?.route !== MATH_ROUTE.KATEX_STANDARD) {
    throw new Error('buildMathHostProps() only applies to the katex-standard route');
  }
  const measurement = options.measurement;
  if (measurement === null || typeof measurement !== 'object') {
    throw new Error(
      'buildMathHostProps() requires measurement from the shared math work host (guessed heights are forbidden)'
    );
  }
  const measuredHeight = Number(measurement.heightPx);
  if (!Number.isFinite(measuredHeight) || measuredHeight <= 0) {
    throw new Error('measurement.heightPx must be a positive finite number (real KaTeX box height)');
  }
  const heightPx = Math.ceil(measuredHeight);
  const widthPx =
    Number.isFinite(options.widthPx) && options.widthPx > 0
      ? Math.floor(options.widthPx)
      : Number.isFinite(measurement.widthPx) && measurement.widthPx > 0
        ? Math.ceil(measurement.widthPx)
        : 360;
  const document_ = buildMathHtmlDocument(decision.markup, {
    theme: options.theme,
    fontScale: options.fontScale,
    displayMode: node.display === 'block',
    widthPx,
    heightPx,
  });
  COUNTERS.webviewsBuilt += 1;
  pushWebviewRing(node.nodeId ?? 'math');
  return {
    testID: node.nodeId,
    style: { width: '100%', height: heightPx, minHeight: heightPx, backgroundColor: 'transparent' },
    source: { html: document_.html, baseUrl: 'about:blank' },
    originWhitelist: ['about:blank'],
    javaScriptEnabled: false,
    domStorageEnabled: false,
    allowFileAccess: false,
    allowUniversalAccessFromFileURLs: false,
    incognito: true,
    cacheEnabled: false,
    mixedContentMode: 'never',
    mathDocBytes: document_.bytes,
    mathFontsUsed: document_.fontsUsed,
    /** 真实测量（宽/高/基线/横向溢出）+ 裁切自检结果，宿主与证据脚本直接可读 */
    mathMeasurement: Object.freeze({
      widthPx: Number(measurement.widthPx) || 0,
      naturalWidthPx: Number(measurement.naturalWidthPx) || 0,
      heightPx,
      measuredHeightPx: measuredHeight,
      baselinePx: Number(measurement.baselinePx) || 0,
      overflowXPx: Number(measurement.overflowXPx) || 0,
      clipOverflowYPx: Number(measurement.clipOverflowYPx) || 0,
      clipped: measurement.clipped === true,
      source: 'shared-math-work-host',
    }),
  };
}

/** 宿主可读的资产摘要（诊断栏/证据用；数值直接来自生成清单） */
export function offlineMathAssetSummary() {
  const loaded = getLoadedKatexAssets();
  const manifest = loaded?.manifest ?? null;
  const fontsBytes = manifest ? manifest.fonts.reduce((sum, font) => sum + font.bytes, 0) : 132328;
  return Object.freeze({
    engineVersion: KATEX_ENGINE_VERSION,
    engineBytes: KATEX_SOURCE_META.byteLength,
    engineSha256: KATEX_SOURCE_META.sha256,
    cssBytes: manifest ? manifest.css.bytes : 23352,
    fontFiles: manifest ? manifest.fonts.length : 9,
    fontsBytes,
    families: KATEX_BUNDLED_FAMILIES,
    fontDataUrlKeys: loaded ? Object.keys(loaded.fontDataUrls).length : 0,
    forbidsRuntimeNetwork: true,
    loaded: loaded !== null,
  });
}

/** 禁命令表（供宿主/测试做"危险命令不进 KaTeX"的前置说明；不复制实现，直接用 SDK 真源） */
export function isDangerousLatexCommand(latex) {
  if (typeof latex !== 'string') return false;
  return Array.from(FORBIDDEN_LATEX_COMMANDS).some((command) => latex.includes(command));
}
