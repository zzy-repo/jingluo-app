/**
 * 宿主返回端口的界面注入点（范式照 `presentation/chat/chatScreenPortsContext.tsx`）。
 *
 * 为什么要有这一层 Provider：`BackNavigationPort` 由根布局在宿主分支里装配（`app/_layout.tsx` 的
 * `createWebHostPorts` / `createNativeHostPorts` / `pickHostPorts`），而消费它的页面（设置弹层容器、
 * 设置子页外壳、钱包 / 模型等复用外壳的整屏页）在树下很远的位置，且**不许自己 import 宿主 API**。
 * 所以端口只能「从上面注入下来」。
 *
 * 三种状态，与 chat 端口同一口径：
 *   · Provider 给了端口        → 用它；
 *   · Provider 显式给 `null`   → 这台机器装不出返回能力（页面据此不注册，而不是假装注册成功）；
 *   · 没有 Provider（undefined）→ 独立挂载（`/preview` 旁路、单个组件单测）返回 null，不抛。
 *
 * 注意：`null` / 缺失**不是**「Web 上什么都不做」——Web 实现恒 `available`，Provider 在
 * `app/_layout.tsx` 里无条件挂载，因此浏览器里永远拿得到可用的端口（浏览器后退 = 子页回主页）。
 */
import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'

import type { BackNavigationPort } from '../infrastructure/platform/backNavigationPort.js'

/** undefined = 没有 Provider；null = Provider 显式声明「本机没有这个能力」。两者对界面等价。 */
const BackNavigationContext = createContext<BackNavigationPort | null | undefined>(undefined)

export interface BackNavigationProviderProps {
  /** 装配好的宿主返回端口；传 null 表示这台机器装不出来（绝不用假端口顶替） */
  readonly port: BackNavigationPort | null
  readonly children: ReactNode
}

export function BackNavigationProvider(props: BackNavigationProviderProps): ReactNode {
  return <BackNavigationContext.Provider value={props.port}>{props.children}</BackNavigationContext.Provider>
}

/** 拿端口；缺席返回 null（调用方据此不注册 —— 装配未完成，不是平台降级） */
export const useBackNavigationPort = (): BackNavigationPort | null =>
  useContext(BackNavigationContext) ?? null
