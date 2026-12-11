/**
 * 离线数学（KaTeX / MathJax）与 Mermaid 图形资产的按需异步懒加载器。
 *
 * 作用（保护冷启动）：
 * 仅在模块首次进入实际公式/图形渲染路径或首屏交互完成后（runAfterInteractions）
 * 才通过动态 `import()` 解析 ~4.8MB 的随包离线引擎文本与字体资产，避免阻塞应用冷启动。
 */

export const KATEX_ENGINE_VERSION = '0.16.22';

export const KATEX_SOURCE_META = Object.freeze({
  assetId: 'katex',
  version: '0.16.22',
  byteLength: 276701,
  sha256: 'e8d885505949f3a5f4abdd5dd0d53696bd1371ad26ffbf4f310dcd77c8cdae89',
  scriptCspHash: 'sha256-6NiFUFlJ86X0q91d0NU2lr0Tca0m/79PMQ3Nd8jNrok=',
});

export const MATHJAX_ENGINE_META = Object.freeze({
  version: '3.2.1',
  sha256: '6a342be6abf360942fb24923cf4156bae40565b5c0b705beb61f2fa2290c59b8',
  scriptCspHash: 'sha256-ajQr5qvzYJQvskkjz0FWuuQFZbXAtwW+th8voikMWbg=',
  byteLength: 1678316,
  modules: 237,
});

export const MERMAID_SOURCE_META = Object.freeze({
  assetId: 'mermaid',
  version: '11.12.0',
  byteLength: 2748992,
  sha256: '07e37dfa97b337ccc85365d57eddf99b9706f09db3b59b260d0333b23b343c4b',
  scriptCspHash: 'sha256-B+N9+pezN8zIU2XVft35m5cG8J2ztZsmDQMzsjs0PEs=',
});

export const KATEX_BUNDLED_FAMILIES_STATIC = Object.freeze([
  'KaTeX_AMS',
  'KaTeX_Main',
  'KaTeX_Math',
  'KaTeX_Size1',
  'KaTeX_Size2',
  'KaTeX_Size3',
  'KaTeX_Size4',
]);

let cachedKatex = null;
let cachedMathjax = null;
let cachedMermaid = null;
let katexPromise = null;
let mathjaxPromise = null;
let mermaidPromise = null;
const listeners = new Set();

function notify() {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeOfflineAssetsReady(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isKatexAssetsReady() {
  return cachedKatex !== null;
}

export function isMathjaxAssetReady() {
  return cachedMathjax !== null;
}

export function isMathAssetsReady() {
  return cachedKatex !== null && cachedMathjax !== null;
}

export function isMermaidAssetReady() {
  return cachedMermaid !== null;
}

export function getLoadedKatexAssets() {
  return cachedKatex;
}

export function getLoadedMathjaxText() {
  return cachedMathjax;
}

export function getLoadedMermaidText() {
  return cachedMermaid;
}

export async function preloadKatexAssets() {
  if (cachedKatex !== null) return cachedKatex;
  if (katexPromise === null) {
    katexPromise = Promise.all([
      import('./offline-katex/katex-source.js'),
      import('./katex-offline-assets.js'),
    ]).then(([sourceMod, assetsMod]) => {
      cachedKatex = Object.freeze({
        sourceText: sourceMod.default,
        sourceMeta: sourceMod.ASSET_META,
        cssText: assetsMod.KATEX_CSS_TEXT,
        manifest: assetsMod.KATEX_ASSET_MANIFEST,
        fontDataUrls: assetsMod.KATEX_FONT_DATA_URLS,
      });
      notify();
      return cachedKatex;
    }).catch((error) => {
      katexPromise = null;
      throw error;
    });
  }
  return katexPromise;
}

export async function preloadMathjaxAsset() {
  if (cachedMathjax !== null) return cachedMathjax;
  if (mathjaxPromise === null) {
    mathjaxPromise = import('./offline-mathjax/mathjax-source.js')
      .then((mod) => {
        cachedMathjax = mod.default;
        notify();
        return cachedMathjax;
      })
      .catch((error) => {
        mathjaxPromise = null;
        throw error;
      });
  }
  return mathjaxPromise;
}

export async function preloadMathAssets() {
  await Promise.all([preloadKatexAssets(), preloadMathjaxAsset()]);
  return true;
}

export async function preloadMermaidAsset() {
  if (cachedMermaid !== null) return cachedMermaid;
  if (mermaidPromise === null) {
    mermaidPromise = import('./offline-mermaid/mermaid-source.js')
      .then((mod) => {
        cachedMermaid = mod.default;
        notify();
        return cachedMermaid;
      })
      .catch((error) => {
        mermaidPromise = null;
        throw error;
      });
  }
  return mermaidPromise;
}
