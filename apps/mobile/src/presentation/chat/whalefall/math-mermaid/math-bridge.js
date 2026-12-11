/**
 * W5/D2 任务 2 —— 数学渲染桥（宿主适配层与纯逻辑之间的唯一接缝）
 *
 * - 引擎来源：**随包离线** `katex.min.js`（Metro `require`），版本必须等于清单锁定版本；
 * - 路由：完全委托 `offline-math.js::resolveMathRoute`（安全优先，四条路线）；
 * - 输出：`katex-standard` 路线产出「静态离线文档 + `javaScriptEnabled:false`」的 WebView props，
 *   其余三条路线**不建 WebView**（由 `primitives.js` 回落到 SDK 既有投影）。
 *
 * 本文件不 import react / react-native（可被 Node 单测直接调用）。
 */

import {
  MATH_ROUTE,
  buildMathHostProps,
  createOfflineMathEngine,
  offlineMathAssetSummary,
  resetOfflineMathEngine,
  resolveMathRoute,
  typesetComplexMath,
} from './offline-math.js';
import { getLoadedKatexAssets } from './offline-assets-loader.js';

/**
 * 读取已按需懒加载到内存中的离线 KaTeX 引擎文本（避免启动期阻塞解析）。
 */
function loadBundledKatex() {
  const loaded = getLoadedKatexAssets();
  if (!loaded?.sourceText) return null;
  try {
    const mod = { exports: {} };
    const evalEngine = new Function('module', 'exports', loaded.sourceText);
    evalEngine(mod, mod.exports);
    return mod.exports?.default ?? mod.exports;
  } catch {
    return null;
  }
}

/**
 * 创建数学渲染桥。
 *
 * @param options.katexModule 显式注入的 katex 模块（缺省读随包离线资产）
 */
export function createMathBridge(options = {}) {
  let engine = null;
  let engineError = null;

  function ensureEngine() {
    if (engine !== null) return engine;
    if (engineError !== null) return null;
    const katexModule = options.katexModule ?? loadBundledKatex();
    if (katexModule === null) {
      // 懒加载尚未完成时不缓存永久失败，待 preloadMathAssets 就绪后可重试
      return null;
    }
    try {
      engine = createOfflineMathEngine(katexModule, { version: katexModule.version });
    } catch (error) {
      engineError = String(error && error.message ? error.message : error);
      engine = null;
    }
    return engine;
  }

  return {
    /** 离线引擎是否可用（不可用时复杂公式一律原文回退，绝不"猜着渲染"） */
    isAvailable() {
      return ensureEngine() !== null;
    },
    /** 引擎不可用的原因（诊断栏用；可用时为 null） */
    unavailableReason() {
      return engineError;
    },
    /** 路由分级（一次调用 = 一个决策；含真实排版） */
    decide(node) {
      const rawLatex = typeof node?.rawLatex === 'string' ? node.rawLatex : '';
      if (rawLatex.length === 0) {
        return { route: MATH_ROUTE.SOURCE_FALLBACK, rawLatex, reason: '空公式 → 原文回退' };
      }
      return resolveMathRoute(rawLatex, {
        displayMode: node.display === 'block',
        engine: ensureEngine() ?? undefined,
      });
    },
    typesetForReading(latex, displayMode) {
      return typesetComplexMath(latex, { engine: ensureEngine() ?? undefined, displayMode });
    },
    /** `katex-standard` 路线的静态 WebView props（`javaScriptEnabled` 恒 false） */
    buildHostProps(node, decision, buildOptions = {}) {
      return buildMathHostProps(node, decision, buildOptions);
    },
    /** 资产摘要（版本/字节/SHA-256/字族数量） */
    assetSummary() {
      return offlineMathAssetSummary();
    },
    /** 复位引擎单例（测试/热重载） */
    reset() {
      engine = null;
      engineError = null;
      resetOfflineMathEngine();
    },
  };
}

export { MATH_ROUTE, typesetComplexMath };
