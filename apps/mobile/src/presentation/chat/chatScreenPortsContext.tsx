import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'

import type { ChatScreenPorts } from './chatScreenCore.js'
import type { ChatScreenPortsExtras } from './chatScreenWiring.js'

export type ChatScreenPortsWithExtras = ChatScreenPorts & Partial<ChatScreenPortsExtras>
export type OptimisticSessionSwitchHandler = (target: string | null) => void

const ChatScreenPortsContext = createContext<ChatScreenPorts | null | undefined>(undefined)
const OptimisticSessionSwitchContext = createContext<OptimisticSessionSwitchHandler | undefined>(undefined)

export interface ChatScreenPortsProviderProps {
  readonly ports: ChatScreenPorts | null
  readonly onOptimisticSessionSwitch?: OptimisticSessionSwitchHandler
  readonly children: ReactNode
}

export function ChatScreenPortsProvider(props: ChatScreenPortsProviderProps): ReactNode {
  return (
    <OptimisticSessionSwitchContext.Provider value={props.onOptimisticSessionSwitch}>
      <ChatScreenPortsContext.Provider value={props.ports}>{props.children}</ChatScreenPortsContext.Provider>
    </OptimisticSessionSwitchContext.Provider>
  )
}

export const useChatScreenPortsOptional = (): ChatScreenPorts | null => useContext(ChatScreenPortsContext) ?? null
export const useOptimisticSessionSwitch = (): OptimisticSessionSwitchHandler | undefined =>
  useContext(OptimisticSessionSwitchContext)

export const useChatScreenPorts = (): ChatScreenPorts => {
  const ports = useContext(ChatScreenPortsContext)
  if (ports === null || ports === undefined) {
    throw new Error(
      '聊天工作台端口缺失：需要 ChatScreenPortsProvider 注入用例 / 时钟 / ID / 会话读取（装配点在 app/_layout.tsx）'
    )
  }
  return ports
}
