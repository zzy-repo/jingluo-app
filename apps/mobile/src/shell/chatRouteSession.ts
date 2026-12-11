/** Auxiliary routes do not own chat session identity. Explicit navigation to chat without
 * a session ID still opens a new chat; opening settings does not. */
export function resolveActiveChatSession(pathname: string, routeSessionId: string | null, lastChatSessionId: string | null): string | null {
  return pathname === '/' ? routeSessionId : lastChatSessionId
}
