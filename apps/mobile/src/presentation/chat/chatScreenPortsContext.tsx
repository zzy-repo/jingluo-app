import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'

import type { ChatScreenPorts } from './chatScreenCore.js'
import type { ChatScreenPortsExtras } from './chatScreenWiring.js'

export type ChatScreenPortsWithExtras = ChatScreenPorts & Partial<ChatScreenPortsExtras>

const ChatScreenPortsContext = createContext<ChatScreenPorts | null | undefined>(undefined)

export interface ChatScreenPortsProviderProps {
  readonly ports: ChatScreenPorts | null
  readonly children: ReactNode
}

export function ChatScreenPortsProvider(props: ChatScreenPortsProviderProps): ReactNode {
  return <ChatScreenPortsContext.Provider value={props.ports}>{props.children}</ChatScreenPortsContext.Provider>
}

export const useChatScreenPortsOptional = (): ChatScreenPorts | null => useContext(ChatScreenPortsContext) ?? null

export const useChatScreenPorts = (): ChatScreenPorts => {
  const ports = useContext(ChatScreenPortsContext)
  if (ports === null || ports === undefined) {
    throw new Error(
      '聊天工作台端口缺失：需要 ChatScreenPortsProvider 注入用例 / 时钟 / ID / 会话读取（装配点在 app/_layout.tsx）'
    )
  }
  return ports
}
