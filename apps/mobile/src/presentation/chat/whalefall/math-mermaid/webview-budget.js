/**
 * F02-A / F02-B —— **进程级 WebView 并发账本**（唯一真源，诊断栏与证据脚本都读它）
 *
 * 为什么要单独一个账本：本任务的硬指标是「整个进程高级 WebView 严格 ≤ 2（1 工作宿主 + 1 查看器）」，
 * 以及「普通 Markdown 与纯 `ui@2` 保持 0 WebView」。这两条都必须是**可观测的数字**，不能靠自觉。
 *
 * 两类计数刻意分开（口径写清楚，绝不混算）：
 * - `privileged`（高级 / 可开脚本的工作宿主与专用查看器）：本任务的硬上限 ≤ 2；
 * - `sandboxed`（`javaScriptEnabled:false` 的静态展示宿主）：w5 已确立的「渲染一次带脚本、
 *   展示永远无脚本」形态，它们不是"高级 WebView"，但**总数也照实记录**，不做美化。
 *
 * 本文件不 import react / react-native（组件在挂载/卸载时调用）。
 */

/** 宿主种类（与组件真的挂载的 WebView 一一对应） */
export const WEBVIEW_KIND = Object.freeze({
  /** 数学排版/测绘工作宿主（可开脚本；CSP 只放行锁定 KaTeX + 桥接脚本哈希） */
  MATH_TYPESET_HOST: 'math-typeset-host',
  /** 数学静态展示宿主（`javaScriptEnabled:false`） */
  MATH_STATIC: 'math-static',
  /** 图形工作宿主（可开脚本；CSP 只放行锁定 Mermaid + 桥接脚本哈希） */
  GRAPHICS_WORK_HOST: 'graphics-work-host',
  /** 图形专用查看器（`javaScriptEnabled:false`，只展示已净化 SVG） */
  GRAPHICS_VIEWER: 'graphics-viewer',
  /** SDK 既有受限 Rich Host（静态 html/svg/mermaid 块，`javaScriptEnabled:false`） */
  RICH_HOST_STATIC: 'rich-host-static',
});

/** 计入"高级 WebView ≤ 2"的种类（工作宿主 + 专用查看器） */
export const PRIVILEGED_KINDS = Object.freeze([
  WEBVIEW_KIND.MATH_TYPESET_HOST,
  WEBVIEW_KIND.GRAPHICS_WORK_HOST,
  WEBVIEW_KIND.GRAPHICS_VIEWER,
]);

const active = new Map();
const maxByKind = new Map();
let privilegedNow = 0;
let privilegedMax = 0;
let allNow = 0;
let allMax = 0;
let mountTotal = 0;
const mountCountByKind = new Map();

function bump(map, key, delta) {
  const next = Math.max(0, (map.get(key) ?? 0) + delta);
  map.set(key, next);
  return next;
}

/** 记录一次 WebView 挂载（组件 `useEffect(() => { noteWebviewMount(kind); return () => noteWebviewUnmount(kind); }, [])`） */
export function noteWebviewMount(kind) {
  const current = bump(active, kind, 1);
  bump(maxByKind, kind, 0);
  maxByKind.set(kind, Math.max(maxByKind.get(kind) ?? 0, current));
  mountTotal += 1;
  mountCountByKind.set(kind, (mountCountByKind.get(kind) ?? 0) + 1);
  allNow += 1;
  allMax = Math.max(allMax, allNow);
  if (PRIVILEGED_KINDS.includes(kind)) {
    privilegedNow += 1;
    privilegedMax = Math.max(privilegedMax, privilegedNow);
  }
  return snapshotOf(kind);
}

/** 记录一次 WebView 卸载 */
export function noteWebviewUnmount(kind) {
  bump(active, kind, -1);
  allNow = Math.max(0, allNow - 1);
  if (PRIVILEGED_KINDS.includes(kind)) privilegedNow = Math.max(0, privilegedNow - 1);
  return snapshotOf(kind);
}

function snapshotOf() {
  return webviewBudgetSnapshot();
}

/** 并发快照（不可变） */
export function webviewBudgetSnapshot() {
  const activeByKind = {};
  for (const kind of Object.values(WEBVIEW_KIND)) activeByKind[kind] = active.get(kind) ?? 0;
  const maxOfKind = {};
  for (const kind of Object.values(WEBVIEW_KIND)) maxOfKind[kind] = maxByKind.get(kind) ?? 0;
  const mounts = {};
  for (const kind of Object.values(WEBVIEW_KIND)) mounts[kind] = mountCountByKind.get(kind) ?? 0;
  return Object.freeze({
    /** 高级（可开脚本的工作宿主 + 专用查看器）并发峰值：本任务硬指标 ≤ 2 */
    privilegedConcurrentMax: privilegedMax,
    privilegedActive: privilegedNow,
    /** 全部 WebView（含静态展示宿主）并发峰值：照实记录，不做美化 */
    allConcurrentMax: allMax,
    allActive: allNow,
    mountTotal,
    activeByKind: Object.freeze(activeByKind),
    maxByKind: Object.freeze(maxOfKind),
    mountsByKind: Object.freeze(mounts),
    exposesCounters: true,
  });
}

/** 复位（每个验收场景开始时调用；只清账本，不动任何宿主实例） */
export function resetWebviewBudget() {
  active.clear();
  maxByKind.clear();
  mountCountByKind.clear();
  privilegedNow = 0;
  privilegedMax = 0;
  allNow = 0;
  allMax = 0;
  mountTotal = 0;
}
