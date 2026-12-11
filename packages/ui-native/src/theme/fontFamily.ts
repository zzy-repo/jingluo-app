/**
 * 字体族的**平台判定唯一入口**。
 *
 * 为什么需要它：`tokens.type.fontFamily.mono` 有 `ios` / `android` / `web` 三档（原生只能给首个
 * 可用族，Web 给整条 CSS 栈），但代码里此前一律写死 `.android` 那一档 —— 于是 iOS 上拿到的是
 * Android 的 `'monospace'`（iOS 没有这个族的别名，会静默回落到系统字体、等宽特征消失），
 * Web 上则被塞进单个族名而丢掉后备栈。Issue #14 实测 8 处（`Text` 的 mono 档、
 * `CodeBlockCard`、`InlineMathText`、`ErrorBoundaryCard`、`RichMessageBody`、
 * 邀请面板 / 卡号 / 设置里的只读值）。
 *
 * 口径：
 *   - 调用方只写「要哪一族」（`mono` / `sans`），不写平台键，也不写 `Platform.select` 的副本；
 *   - 判定只在这里做一次；将来加平台（tvOS / macOS）只改这个文件；
 *   - 值本身来自 `tokens.type.fontFamily`，本文件不新增任何字面族名。
 */
import { Platform } from 'react-native'

import { pickTokens } from './tokens.js'

/** 原生只能按平台挑一档；Web 用整条 CSS 栈（R-N-Web 会原样写进 `font-family`）。 */
const resolve = (family: { readonly ios: string; readonly android: string; readonly web: string }): string =>
  Platform.OS === 'ios' ? family.ios : Platform.OS === 'android' ? family.android : family.web

/**
 * 字体族与配色无关（深浅两套共用同一个对象），所以这里取一次静态值即可 ——
 * 也让模块级 `StyleSheet.create` 能直接引用，不必进组件取 `useTokens()`。
 */
const staticTokens = pickTokens('light')

/** 等宽族（代码块 / 行内代码 / 数学源码 / 卡号）。 */
export const monoFontFamily: string = resolve(staticTokens.type.fontFamily.mono)

/** 正文字族（系统栈）。 */
export const sansFontFamily: string = resolve(staticTokens.type.fontFamily.sans)
