/**
 * F01 —— **连续文本阅读文档装配**（单一静态宿主，公式按实测宽高逐条落位）
 *
 * 为什么单独一份文档：验收要"零裁切 + 无大片多余空白"，还要同时看到行内公式、字号 2.0、
 * 深浅主题、屏宽变化后重测 —— 这些如果按"每公式一个 WebView"去拼，宿主数量会随公式数线性增长。
 * 这里把整段阅读内容装进**一个** `javaScriptEnabled:false` 的静态文档：正文与公式在同一 HTML 流里，
 * 行内公式的基线天然对齐；每个块级公式占位用工作宿主回传的**实测高度**，横向超宽走容器滚动。
 *
 * 纯 JS：不 import react / react-native / DOM。
 */

/** 阅读文档的固定排版常量（证据脚本与单测都按此断言，不留隐含魔法数） */
export const MATH_READING_LAYOUT = Object.freeze({
  /** 正文基准字号（dp），字号 2.0 档位即 32dp */
  baseFontSizePx: 16,
  lineHeightRatio: 1.65,
  /** 段间距 / 块间距（dp；与公式实测高无关，绝不参与"高度补偿"） */
  paragraphGapPx: 10,
  blockGapPx: 14,
});

function escapeHtmlText(raw) {
  return String(raw).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 与 `offline-math.js` 同口径的纵深防御（引擎产物一律当不可信数据） */
function scrubMarkup(markup) {
  return String(markup)
    .replace(/<\s*\/?\s*script\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*iframe\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*object\b[^>]*>/gi, '')
    .replace(/<\s*\/?\s*embed\b[^>]*>/gi, '')
    .replace(/\son[a-z]{2,}\s*=\s*("[^"]*"|'[^']*'|[^\s>]*)/gi, '')
    .replace(/\s(?:src|href)\s*=\s*(["'])(?:https?:|\/\/|javascript:)[^"']*\1/gi, '');
}

const PALETTE = {
  light: { background: '#FFFFFF', text: '#18191C', muted: '#5B6169', border: '#E3E5E8' },
  dark: { background: '#121316', text: '#E6E8EC', muted: '#9AA1AB', border: '#2A2D33' },
};

/** 阅读文档 CSP：**脚本全禁**、字体只走 `data:`（KaTeX 字形随包内联）、断网 */
export const MATH_READING_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

/**
 * 装配阅读文档。
 *
 * @param input.nodes        有序节点：[{kind:'prose', id, text} | {kind:'formula', id, latex, displayMode}]
 * @param input.measurements 以 `id` 为键的实测结果（来自共享工作宿主；**必须**齐全，缺一条即抛错）
 * @param input.theme        'light' | 'dark'
 * @param input.widthPx      内容宽度（屏宽变化即换批次重测）
 * @param input.fontScale    字号倍数（1 / 1.5 / 2.0）
 * @param input.katexCssText 随包 KaTeX CSS（字体已 base64 内联）
 */
export function buildMathReadingDocument(input) {
  const nodes = Array.isArray(input?.nodes) ? input.nodes : [];
  const measurements = input?.measurements ?? {};
  const theme = input?.theme === 'dark' ? 'dark' : 'light';
  const palette = PALETTE[theme];
  const widthPx = Number.isFinite(input?.widthPx) && input.widthPx > 0 ? Math.floor(input.widthPx) : 360;
  const fontScale = Number.isFinite(input?.fontScale) && input.fontScale > 0 ? Math.min(3, input.fontScale) : 1;
  const cssText = typeof input?.katexCssText === 'string' ? input.katexCssText : '';

  const boxes = [];
  const bodyParts = [];
  for (const node of nodes) {
    if (node?.kind === 'prose') {
      bodyParts.push(
        `<p class="wf-read-p" data-wf-id="${escapeHtmlText(node.id ?? '')}">${escapeHtmlText(node.text ?? '')}</p>`
      );
      continue;
    }
    if (node?.kind !== 'formula') continue;
    const measurement = measurements[node.id];
    if (measurement === undefined || measurement === null) {
      throw new Error(`math reading document requires a real measurement for ${String(node.id)} (no guessed heights)`);
    }
    if (!Number.isFinite(measurement.heightPx) || measurement.heightPx <= 0) {
      throw new Error(`measurement.heightPx for ${String(node.id)} must be positive`);
    }
    const markup = scrubMarkup(measurement.markup ?? '');
    const heightPx = Math.ceil(measurement.heightPx);
    const block = node.displayMode !== false;
    const box = {
      id: node.id,
      displayMode: block,
      heightPx,
      widthPx: Math.ceil(Number(measurement.widthPx) || 0),
      naturalWidthPx: Math.ceil(Number(measurement.naturalWidthPx) || 0),
      baselinePx: Number(measurement.baselinePx) || 0,
      overflowXPx: Math.max(0, Math.round(Number(measurement.overflowXPx) || 0)),
      clipped: measurement.clipped === true,
      clippedByConstruction: false,
      scrollableX: (Number(measurement.overflowXPx) || 0) > 0,
    };
    boxes.push(box);
    if (block) {
      bodyParts.push(
        `<div class="wf-read-block" data-wf-id="${escapeHtmlText(node.id)}" style="min-height:${String(heightPx)}px;">` +
          `<div class="wf-math-scroll">${markup}</div>` +
          `</div>`
      );
    } else {
      bodyParts.push(`<span class="wf-read-inline" data-wf-id="${escapeHtmlText(node.id)}">${markup}</span>`);
    }
  }

  const html = `<!DOCTYPE html>
<html data-wf-theme="${theme}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${MATH_READING_CSP}" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<style>
  html, body { margin: 0; padding: 0; background-color: ${palette.background}; color: ${palette.text};
    -webkit-text-size-adjust: 100%; overflow-x: hidden; overflow-y: auto; }
  .wf-read-p { margin: 0 0 ${String(MATH_READING_LAYOUT.paragraphGapPx)}px 0;
    font-size: ${String(MATH_READING_LAYOUT.baseFontSizePx * fontScale)}px;
    line-height: ${String(MATH_READING_LAYOUT.lineHeightRatio)}; }
  .wf-read-block { margin: 0 0 ${String(MATH_READING_LAYOUT.blockGapPx)}px 0; box-sizing: border-box; }
  .wf-math-scroll { width: 100%; overflow-x: auto; overflow-y: visible; -webkit-overflow-scrolling: touch; }
  .wf-read-inline { font-size: ${String(MATH_READING_LAYOUT.baseFontSizePx * fontScale)}px; }
  .katex-display { margin: 0; }
  .katex { color: ${palette.text}; }
</style>
<style>${cssText}</style>
</head>
<body>
<div class="wf-read-root" style="width:${String(widthPx)}px;">${bodyParts.join('\n')}</div>
</body>
</html>`;

  let bytes = 0;
  for (let i = 0; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) bytes += 4;
    else bytes += 3;
  }

  return Object.freeze({
    html,
    bytes,
    csp: MATH_READING_CSP,
    widthPx,
    fontScale,
    theme,
    boxes: Object.freeze(boxes.map((box) => Object.freeze(box))),
    /** 零裁切判定（**来自真实测量**：工作宿主里同一份 markup 装进「固定宽 + 实测高」框后无纵向溢出） */
    clipped: boxes.some((box) => box.clipped === true),
    clippedCount: boxes.filter((box) => box.clipped === true).length,
    javaScriptEnabled: false,
    originWhitelist: Object.freeze(['about:blank']),
  });
}
