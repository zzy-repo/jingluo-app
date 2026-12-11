/**
 * F01 —— **共享数学排版/测绘工作宿主**（Shared Math Typeset & Measure Work Host）
 *
 * 为什么需要它：KaTeX 必须在 DOM 里排版，公式的**真实宽高与基线**只有排版完才知道。
 * 旧实现在 RN 侧用 `Math.ceil(node.box.scaledHeight) + 8` 猜高度，再用 `overflow: hidden` 兜住
 * —— 结果就是复杂公式（求和上下限、矩阵、嵌套根式）被硬裁，或者被塞进一大片空白里。
 *
 * 本模块把"量"这件事搬回 DOM：一个**进程内唯一**的工作宿主（≤1）把一批公式真排一遍，
 * 逐个回传 `widthPx / heightPx / baselinePx / overflowXPx / clipped`；RN 侧只消费这些**实测值**，
 * 不再有任何猜测常量。
 *
 * 硬性不变量：
 * 1. 脚本只放行两条：随包 `katex.min.js` 的**字节哈希** + 本模块的固定桥接脚本哈希；
 *    用户公式只作为**文本**进入 `#wf-math-batch`（`textContent`），永不拼进脚本。
 * 2. 断网：`default-src 'none'` + `connect-src 'none'`；字体只走 `data:`（随包 base64）。
 * 3. 一个批次 = 一次 WebView 装载；批次内的公式逐个测量并**在同一个 DOM 里做裁切自检**
 *    （把同一份 markup 装进「固定宽 + 实测高 + 横向滚动」的框，验 `scrollHeight <= clientHeight`）。
 *
 * 本文件不 import react / react-native（可被 Node 单测直接调用）。
 */

import {
  KATEX_ENGINE_VERSION,
  KATEX_SOURCE_META as KATEX_SOURCE_META_STATIC,
  getLoadedKatexAssets,
} from './offline-assets-loader.js';

/* ---------------------------------------------------------------- 锁定资产 */

/** 工作宿主唯一允许执行的数学引擎（逐字节锁定；`scriptCspHash` 由真实字节算出） */
export const MATH_WORK_HOST_ENGINE = Object.freeze({
  assetId: 'katex',
  version: KATEX_SOURCE_META_STATIC.version,
  sha256: KATEX_SOURCE_META_STATIC.sha256,
  scriptCspHash: KATEX_SOURCE_META_STATIC.scriptCspHash,
  byteLength: KATEX_SOURCE_META_STATIC.byteLength,
  source: 'bundled-offline',
});

/** 引擎自报版本必须等于清单锁定版本（防止源码模块被换成别的版本） */
export function assertLockedMathEngine(meta = KATEX_SOURCE_META_STATIC) {
  const reasons = [];
  if (meta.version !== KATEX_ENGINE_VERSION) {
    reasons.push(`engine version ${String(meta.version)} != locked ${KATEX_ENGINE_VERSION}`);
  }
  if (meta.sha256 !== MATH_WORK_HOST_ENGINE.sha256) reasons.push('engine sha256 does not match locked asset');
  if (meta.scriptCspHash !== MATH_WORK_HOST_ENGINE.scriptCspHash) reasons.push('engine scriptCspHash does not match locked asset');
  return Object.freeze({ ok: reasons.length === 0, reasons: Object.freeze(reasons) });
}

/** 引擎源码文本（只用于注入内联 `<script>`；注入文本必须与资产字节逐字节一致） */
export function mathEngineSourceText() {
  return getLoadedKatexAssets()?.sourceText ?? '';
}

/** 测量上限（诊断用；超出即拒绝该批次，绝不半渲染） */
export const MATH_WORK_HOST_MAX_BATCH = 64;
export const MATH_WORK_HOST_MAX_LATEX_CHARS = 8_192;

/* ------------------------------------------------------------ 桥接脚本 */

/**
 * 固定桥接脚本（**唯一**允许在工作宿主里执行的第二段脚本）。
 *
 * 只做四件事：读批次文本 → 逐个 `katex.render()` → 量真实盒子（宽/高/基线/溢出）→ 在
 * 「最终展示结构」里做裁切自检 → `postMessage` 回传。ES5 写法，不依赖任何第三方库。
 */
export const MATH_MEASURE_BRIDGE_SCRIPT = Object.freeze(
  [
    'var __wfMathDone = false;',
    'function __wfMathPost(kind, body) {',
    "  try { window.ReactNativeWebView.postMessage(JSON.stringify({ kind: kind, body: body })); } catch (e) {}",
    '}',
    'function __wfUp(value) {',
    '  var n = Number(value);',
    '  if (!isFinite(n) || n < 0) return 0;',
    '  return Math.ceil(Math.round(n * 100) / 100 - 0.001);',
    '}',
    'function __wfBaseline(el) {',
    "  var probe = document.createElement('span');",
    "  probe.setAttribute('style', 'display:inline-block;width:0;height:0;overflow:hidden;padding:0;margin:0;border:0;');",
    '  el.appendChild(probe);',
    '  var box = el.getBoundingClientRect();',
    '  var base = probe.getBoundingClientRect().bottom - box.top;',
    '  if (el.removeChild) el.removeChild(probe);',
    '  return base;',
    '}',
    'function __wfMeasure(item, widthPx) {',
    "  var stage = document.getElementById('wf-math-stage');",
    "  var holder = document.createElement('div');",
    "  holder.setAttribute('style', 'box-sizing:border-box;width:' + widthPx + 'px;padding:0;margin:0;border:0;overflow:visible;');",
    '  stage.appendChild(holder);',
    "  var target = document.createElement('div');",
    "  target.setAttribute('style', 'box-sizing:border-box;padding:0;margin:0;border:0;width:100%;' + (item.displayMode ? '' : 'display:inline-block;width:auto;'));",
    '  holder.appendChild(target);',
    '  var out = { id: item.id, status: "ok", displayMode: !!item.displayMode };',
    '  try {',
    '    katex.render(item.latex, target, {',
    '      displayMode: !!item.displayMode,',
    '      throwOnError: true,',
    '      trust: false,',
    "      strict: 'error',",
    '      maxSize: 50,',
    '      maxExpand: 1000,',
    "      output: 'html'",
    '    });',
    '  } catch (err) {',
    '    out.status = "error";',
    '    out.diagnosticCode = "MATH_WORK_HOST_RENDER_FAILED";',
    '    out.message = String(err && err.message ? err.message : err);',
    '    stage.removeChild(holder);',
    '    return out;',
    '  }',
    '  if (!item.displayMode) target.style.whiteSpace = "nowrap";',
    '  var inner = target.getElementsByClassName("katex")[0] || target;',
    '  var innerBox = inner.getBoundingClientRect();',
    '  var holderBox = holder.getBoundingClientRect();',
    '  var isBlock = !!item.displayMode;',
    '  /**',
    '   * 块级公式的真实占位高度 = **容器盒高**（含行盒），不是 `.katex` 内联盒高。',
    '   * 用内联盒高会少算"基线到行盒下沿"的那段降部空间，上屏时正好把求和上下限/矩阵底行切掉',
    '   * （真机第一轮证据：`clippedDetected=30`，四条公式全被判裁切）。',
    '   */',
    '  out.heightPx = __wfUp(Math.max(innerBox.height, target.getBoundingClientRect().height));',
    '  out.widthPx = __wfUp(innerBox.width);',
    '  /** 基线只对**行内**公式有意义：块级公式的探针会落到下一行盒，量出来是假的（曾出现 201 > 140）。 */',
    '  out.baselinePx = isBlock ? null : Math.round(__wfBaseline(target) * 100) / 100;',
    '  out.naturalWidthPx = __wfUp(Math.max(target.scrollWidth, innerBox.width));',
    '  out.overflowXPx = Math.max(0, out.naturalWidthPx - widthPx);',
    '  out.lineHeightPx = __wfUp(holderBox.height);',
    '  var provisional = out.heightPx;',
    '  var frame = document.createElement("div");',
    "  frame.setAttribute('style', 'box-sizing:border-box;width:' + widthPx + 'px;height:' + out.heightPx + 'px;padding:0;margin:0;border:0;overflow-x:auto;overflow-y:hidden;');",
    '  if (!isBlock) frame.style.whiteSpace = "nowrap";',
    '  frame.innerHTML = target.innerHTML;',
    '  holder.appendChild(frame);',
    '  var overflowY = frame.scrollHeight - frame.clientHeight;',
    '  var frameInner = frame.getElementsByClassName("katex")[0] || frame;',
    '  var overflowBottom = frameInner.getBoundingClientRect().bottom - frame.getBoundingClientRect().bottom;',
    '  {',
    '    /**',
    '     * 固定盒自检：先按"内联盒/容器盒较大值"试装，若仍有纵向溢出，就把盒子**长到刚好装下**再复检。',
    '     * 这样回传的 heightPx 就是"上屏时真正需要的高度"（文档按它占位 ⇒ 零裁切），',
    '     * 而 clipped 只在"长高之后仍然溢出"时才为 true（真实不可消除的裁切）。',
    '     */',
    '    out.clipOverflowYPx = Math.max(0, Math.round(overflowY * 100) / 100, Math.round(overflowBottom * 100) / 100);',
    '    if (out.clipOverflowYPx > 0.5) {',
    '      var grown = provisional + Math.ceil(out.clipOverflowYPx) + 1;',
    '      frame.style.height = grown + "px";',
    '      var grownInner = frame.getElementsByClassName("katex")[0] || frame;',
    '      var oy2 = frame.scrollHeight - frame.clientHeight;',
    '      var ob2 = grownInner.getBoundingClientRect().bottom - frame.getBoundingClientRect().bottom;',
    '      out.heightGrowPx = grown - provisional;',
    '      out.heightPx = grown;',
    '      out.clipOverflowYPx = Math.max(0, Math.round(oy2 * 100) / 100, Math.round(ob2 * 100) / 100);',
    '    }',
    '    out.clipped = out.clipOverflowYPx > 0.5;',
    '  }',
    '  stage.removeChild(holder);',
    '  return out;',
    '}',
    'function __wfTextBaseline(widthPx) {',
    "  var stage = document.getElementById('wf-math-stage');",
    "  var probe = document.createElement('div');",
    "  probe.setAttribute('style', 'box-sizing:border-box;width:' + widthPx + 'px;padding:0;margin:0;border:0;');",
    "  probe.textContent = '\\u6b63\\u6587 baseline \\u57fa\\u7ebf';",
    '  stage.appendChild(probe);',
    '  var base = __wfBaseline(probe);',
    '  var height = probe.getBoundingClientRect().height;',
    '  stage.removeChild(probe);',
    '  return { baselinePx: Math.round(base * 100) / 100, lineHeightPx: __wfUp(height) };',
    '}',
    'function __wfRunPass(items, widthPx) {',
    '  var out = [];',
    '  for (var i = 0; i < items.length; i += 1) { out.push(__wfMeasure(items[i], widthPx)); }',
    '  return out;',
    '}',
    'function __wfMathRender() {',
    '  if (__wfMathDone) return;',
    '  __wfMathDone = true;',
    '  var startedAt = Date.now();',
    "  var raw = document.getElementById('wf-math-batch');",
    '  var statement = String(raw ? raw.textContent : "{}");',
    '  var payload;',
    '  try { payload = JSON.parse(statement); } catch (err) {',
    '    __wfMathPost("error", { diagnosticCode: "MATH_WORK_HOST_BAD_BATCH", message: String(err) });',
    '    return;',
    '  }',
    '  if (typeof katex === "undefined" || typeof katex.render !== "function") {',
    '    __wfMathPost("error", { diagnosticCode: "MATH_WORK_HOST_ENGINE_MISSING" });',
    '    return;',
    '  }',
    '  __wfMathPost("ready", { diagnosticCode: "MATH_WORK_HOST_READY" });',
    '  var widthPx = Number(payload.widthPx) > 0 ? Math.floor(Number(payload.widthPx)) : 320;',
    '  var items = payload.items && payload.items.length ? payload.items : [];',
    '  /**',
    '   * 两趟测量：KaTeX 字形是随包 base64 内联的 web font，第一趟渲染时字体还在解码，',
    '   * 此时量到的是回退字形度量（偏小）；第二趟在 `document.fonts.ready` 之后，才是真实度量。',
    '   * 单趟测量会把"字体未就绪"记成"高度够用"，反过来就是上屏后被裁 —— 这正是必须两趟的原因。',
    '   */',
    '  __wfRunPass(items, widthPx);',
    '  var finish = function () {',
    '    var results = __wfRunPass(items, widthPx);',
    '    var textProbe = __wfTextBaseline(widthPx);',
    '    __wfMathPost("measured", {',
    '    items: results,',
    '    widthPx: widthPx,',
    '    fontScale: Number(payload.fontScale) > 0 ? Number(payload.fontScale) : 1,',
    '    theme: payload.theme === "dark" ? "dark" : "light",',
    '    katexVersion: (typeof katex !== "undefined" && katex.version) || null,',
    '    textProbe: textProbe,',
    '      devicePixelRatio: window.devicePixelRatio || 1,',
    '      elapsedMs: Date.now() - startedAt',
    '    });',
    '  };',
    '  if (document.fonts && document.fonts.ready && document.fonts.ready.then) {',
    '    document.fonts.ready.then(finish);',
    '  } else {',
    '    finish();',
    '  }',
    '}',
    'window.addEventListener("load", __wfMathRender);',
  ].join('\n')
);

/** 桥接脚本的 CSP 哈希（固定文本 ⇒ 常量；改动上面的脚本必须同步此值，测试会钉住） */
export const MATH_MEASURE_BRIDGE_CSP_HASH = 'sha256-8ZGXOybcMOjU1y9Bd3F3KG/RbHCGyyDqQdAq9IvJZBM=';

/* -------------------------------------------------------------- 文档装配 */

export const MATH_WORK_HOST_REQUIRED_CSP = "default-src 'none'";

function escapeHtmlText(raw) {
  return String(raw).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeNonce(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'wf-math';
}

const PALETTE = {
  light: { background: '#FFFFFF', text: '#18191C' },
  dark: { background: '#121316', text: '#E6E8EC' },
};

/** 归一化一个批次（去重、限长、限条数；非法即抛错，绝不半批次） */
export function normalizeMathBatch(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('math work host batch must be a non-empty array');
  }
  if (items.length > MATH_WORK_HOST_MAX_BATCH) {
    throw new Error(`math work host batch too large: ${String(items.length)} > ${String(MATH_WORK_HOST_MAX_BATCH)}`);
  }
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const id = typeof item?.id === 'string' && item.id.length > 0 ? item.id : null;
    const latex = typeof item?.latex === 'string' ? item.latex : null;
    if (id === null || latex === null || latex.length === 0) throw new Error('math work host batch item needs {id, latex}');
    if (latex.length > MATH_WORK_HOST_MAX_LATEX_CHARS) {
      throw new Error(`math work host item ${id} too long: ${String(latex.length)} chars`);
    }
    if (seen.has(id)) throw new Error(`duplicate math work host item id: ${id}`);
    seen.add(id);
    out.push({ id, latex, displayMode: item.displayMode === true || item.displayMode === 'block' });
  }
  void options;
  return out;
}

/**
 * 装配工作宿主文档（**脚本全禁，只放行两条哈希**；断网；公式只作文本）。
 *
 * @param input.items      归一化后的批次
 * @param input.widthPx    测量宽度（= 真实内容宽度，屏宽变化即换批次重测）
 * @param input.fontScale  字号倍数（1 / 1.5 / 2.0 档位）
 * @param input.theme      主题（只影响背景/前景，不影响尺寸）
 */
export function buildMathWorkHostDocument(input) {
  const items = normalizeMathBatch(input.items);
  const theme = input.theme === 'dark' ? 'dark' : 'light';
  const palette = PALETTE[theme];
  const widthPx =
    Number.isFinite(input.widthPx) && input.widthPx > 0 ? Math.min(2048, Math.floor(input.widthPx)) : 320;
  const fontScale = Number.isFinite(input.fontScale) && input.fontScale > 0 ? Math.min(3, input.fontScale) : 1;
  const nonce = sanitizeNonce(input.sessionNonce ?? 'wf-math');
  const csp = `${MATH_WORK_HOST_REQUIRED_CSP}; script-src '${MATH_WORK_HOST_ENGINE.scriptCspHash}' '${MATH_MEASURE_BRIDGE_CSP_HASH}'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';`;
  const batch = { items, widthPx, fontScale, theme };
  const html = `<!DOCTYPE html>
<html data-wf-nonce="${nonce}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<style>
  html, body { margin: 0; padding: 0; background-color: ${palette.background}; color: ${palette.text};
    font-size: ${String(16 * fontScale)}px; overflow: visible; -webkit-text-size-adjust: 100%; }
  #wf-math-stage { display: block; width: ${String(widthPx)}px; }
  .katex-display { margin: 0; width: max-content; min-width: 100%; }
  .wf-measure-note { font-family: monospace; font-size: 10px; }
</style>
<style>${getLoadedKatexAssets()?.cssText ?? ''}</style>
</head>
<body>
<div id="wf-math-batch" style="display:none">${escapeHtmlText(JSON.stringify(batch))}</div>
<div id="wf-math-stage"></div>
<script>${MATH_ENGINE_INLINE_TAG_PLACEHOLDER}</script>
<script>${MATH_MEASURE_BRIDGE_SCRIPT}</script>
</body>
</html>`;
  return Object.freeze({
    html,
    csp,
    widthPx,
    fontScale,
    theme,
    javaScriptEnabled: true,
    originWhitelist: Object.freeze(['about:blank']),
    engineAssetId: MATH_WORK_HOST_ENGINE.assetId,
    engineVersion: MATH_WORK_HOST_ENGINE.version,
    engineScriptIntegrity: MATH_WORK_HOST_ENGINE.scriptCspHash,
    bridgeScriptIntegrity: MATH_MEASURE_BRIDGE_CSP_HASH,
    allowsUserScript: false,
    allowsNetwork: false,
    itemCount: items.length,
  });
}

/**
 * 注入点占位标记：文档里引擎 `<script>` 的内容由宿主在装载前**原样替换**成锁定资产文本
 * （替换后字节哈希必须等于 CSP 里的 `scriptCspHash`，否则浏览器拒绝执行 —— 这是浏览器级兜底）。
 */
const MATH_ENGINE_INLINE_TAG_PLACEHOLDER = '/*@@WF_LOCKED_KATEX_ASSET@@*/';

/** 把占位注释替换成**逐字节原样**的引擎文本；缺失占位即抛错（防止"静默装了空脚本"） */
export function injectLockedMathEngine(html, engineText = getLoadedKatexAssets()?.sourceText ?? '') {
  if (!html.includes(MATH_ENGINE_INLINE_TAG_PLACEHOLDER)) {
    throw new Error('math work host document is missing the locked-engine placeholder');
  }
  if (typeof engineText !== 'string' || engineText.length === 0) {
    throw new Error('locked math engine text is empty');
  }
  return html.split(MATH_ENGINE_INLINE_TAG_PLACEHOLDER).join(engineText);
}

/* ------------------------------------------------------- 回传消息校验 */

function finiteOrNull(value) {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(num) ? num : null;
}

/**
 * 解析并**严格校验**工作宿主回传的消息（引擎产物一律当不可信数据）。
 *
 * 不以 `measured` 开头、字段类型不对、`clipped` 不是布尔 —— 一律返回 `{ok:false}` 且不写缓存。
 */
export function parseMathWorkHostMessage(raw) {
  let envelope;
  try {
    envelope = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    return { ok: false, diagnosticCode: 'MATH_WORK_HOST_BAD_JSON', reasons: [String(error)] };
  }
  if (envelope === null || typeof envelope !== 'object') {
    return { ok: false, diagnosticCode: 'MATH_WORK_HOST_BAD_ENVELOPE', reasons: ['envelope is not an object'] };
  }
  if (envelope.kind === 'error') {
    const body = envelope.body ?? {};
    return {
      ok: false,
      diagnosticCode: typeof body.diagnosticCode === 'string' ? body.diagnosticCode : 'MATH_WORK_HOST_ERROR',
      reasons: [typeof body.message === 'string' ? body.message : 'work host reported an error'],
    };
  }
  if (envelope.kind !== 'measured') {
    return { ok: false, diagnosticCode: 'MATH_WORK_HOST_UNKNOWN_KIND', reasons: [`kind ${String(envelope.kind)}`] };
  }
  const body = envelope.body;
  if (body === null || typeof body !== 'object' || !Array.isArray(body.items)) {
    return { ok: false, diagnosticCode: 'MATH_WORK_HOST_BAD_BODY', reasons: ['body.items must be an array'] };
  }
  const items = [];
  for (const rawItem of body.items) {
    if (rawItem === null || typeof rawItem !== 'object') continue;
    const id = typeof rawItem.id === 'string' ? rawItem.id : null;
    if (id === null) continue;
    if (rawItem.status !== 'ok') {
      items.push({
        id,
        status: 'error',
        diagnosticCode: typeof rawItem.diagnosticCode === 'string' ? rawItem.diagnosticCode : 'MATH_WORK_HOST_RENDER_FAILED',
        message: typeof rawItem.message === 'string' ? rawItem.message : null,
      });
      continue;
    }
    const heightPx = finiteOrNull(rawItem.heightPx);
    const widthPx = finiteOrNull(rawItem.widthPx);
    const baselinePx = finiteOrNull(rawItem.baselinePx);
    /**
     * **块级公式没有"基线"这一说**（它在自己的块里居中，不与正文共享基线），行内公式才必须回传基线。
     * 早先这里一律要求 `baselinePx` 有限，真机上四条块级公式全被判 `MATH_WORK_HOST_BAD_METRICS`
     * 而整批降级 —— 校验条件比度量契约更严，就等于把所有块级公式判死。
     */
    const blockMode = rawItem.displayMode === true;
    const baselineUsable = blockMode ? baselinePx === null || baselinePx !== undefined : baselinePx !== null;
    if (heightPx === null || widthPx === null || !baselineUsable || heightPx <= 0 || widthPx < 0) {
      items.push({ id, status: 'error', diagnosticCode: 'MATH_WORK_HOST_BAD_METRICS', message: null });
      continue;
    }
    items.push({
      id,
      status: 'ok',
      displayMode: rawItem.displayMode === true,
      widthPx,
      heightPx,
      baselinePx,
      naturalWidthPx: finiteOrNull(rawItem.naturalWidthPx) ?? widthPx,
      overflowXPx: finiteOrNull(rawItem.overflowXPx) ?? 0,
      lineHeightPx: finiteOrNull(rawItem.lineHeightPx) ?? heightPx,
      clipOverflowYPx: finiteOrNull(rawItem.clipOverflowYPx) ?? 0,
      clipped: rawItem.clipped === true,
      markup: typeof rawItem.markup === 'string' ? rawItem.markup : '',
      markupBytes: finiteOrNull(rawItem.markupBytes) ?? 0,
    });
  }
  const textProbe = body.textProbe !== null && typeof body.textProbe === 'object' ? body.textProbe : null;
  return {
    ok: items.length > 0 && items.some((item) => item.status === 'ok'),
    diagnosticCode: 'MATH_WORK_HOST_MEASURED',
    reasons: [],
    items,
    widthPx: finiteOrNull(body.widthPx),
    fontScale: finiteOrNull(body.fontScale) ?? 1,
    katexVersion: typeof body.katexVersion === 'string' ? body.katexVersion : null,
    devicePixelRatio: finiteOrNull(body.devicePixelRatio) ?? 1,
    elapsedMs: finiteOrNull(body.elapsedMs) ?? 0,
    textProbeBaselinePx: textProbe === null ? null : finiteOrNull(textProbe.baselinePx),
    textProbeLineHeightPx: textProbe === null ? null : finiteOrNull(textProbe.lineHeightPx),
  };
}

/** 行内公式与正文的基线差（绝对值；`null` = 缺数据，绝不当成 0） */
export function inlineBaselineDeltaPx(item, textProbeBaselinePx) {
  if (item === null || item === undefined || item.status !== 'ok') return null;
  if (textProbeBaselinePx === null || textProbeBaselinePx === undefined) return null;
  if (!Number.isFinite(item.baselinePx) || !Number.isFinite(textProbeBaselinePx)) return null;
  return Math.round(Math.abs(item.baselinePx - textProbeBaselinePx) * 100) / 100;
}
