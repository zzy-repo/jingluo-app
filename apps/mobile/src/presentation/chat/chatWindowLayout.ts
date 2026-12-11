const PERSISTENT_SIDEBAR_MIN_WIDTH = 960
const MAX_DRAWER_WIDTH = 300
const MIN_REVEALED_CHAT_WIDTH = 48

export const resolveChatWindowLayout = (windowWidth: number, insets: { left: number; right: number }) => {
  const width = Math.max(0, windowWidth - insets.left - insets.right)
  const persistentSidebar = width >= PERSISTENT_SIDEBAR_MIN_WIDTH
  const drawerWidth = Math.min(MAX_DRAWER_WIDTH, Math.max(0, width - MIN_REVEALED_CHAT_WIDTH))
  return { persistentSidebar, drawerWidth, chatWidth: width - (persistentSidebar ? drawerWidth : 0) }
}
