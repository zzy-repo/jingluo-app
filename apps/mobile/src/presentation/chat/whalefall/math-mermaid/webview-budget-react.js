/**
 * F02-A —— WebView 账本的 **React 接线**（`webview-budget.js` 是纯账本，这里负责挂/卸）
 *
 * 为什么不用 `onMount` / `onUnmount`：它们**不是** `react-native-webview` 的属性。
 * 真机实测（`docs/evidence/f06/m1/math-android-release.json`）里写 `onMount` 时账本峰值恒为 0 ——
 * 也就是"证据说 0 个 WebView，屏幕上明明有 2 个"。这种假零比没有证据更糟，因此改为随组件
 * 真实挂载/卸载记账：`useEffect` 的 cleanup 与 React 卸载一一对应。
 */
import React from 'react';

import { noteWebviewMount, noteWebviewUnmount } from './webview-budget.js';

/**
 * @param kind  `WEBVIEW_KIND.*`
 * @param token 该实例的身份（source 变化 = 卸载旧的、挂载新的，账本随之增减）
 */
export function useWebviewBudget(kind, token, enabled = true) {
  React.useEffect(() => {
    if (!enabled) return undefined;
    noteWebviewMount(kind);
    return () => noteWebviewUnmount(kind);
  }, [kind, token, enabled]);
}
