/** 预览目录唯一清单（目录页与 preview/[page] 共同消费）。 */
export type PreviewPageId = 'login' | 'wallet' | 'chat' | 'settings'

export interface PreviewPageEntry {
  readonly id: PreviewPageId
  readonly title: string
  readonly replaced: readonly string[]
  readonly note: string
  readonly route: string
}

export const PREVIEW_PAGES: readonly PreviewPageEntry[] = Object.freeze([
  {
    id: 'login',
    title: '登录页',
    route: '/login',
    replaced: ['AccountsContainer（会话槽 / 网关 / 时钟）', '登录用例与后端 401', 'SecureStore 登录态'],
    note: 'Mock：无网关、无 SecureStore、无会话；点「登录」不发请求。',
  },
  {
    id: 'wallet',
    title: '钱包页',
    route: '/wallet',
    replaced: ['WalletService（余额 / 订单 / 兑换）', '幂等键来源与兑换网关', '网页支付回跳对账'],
    note: 'Mock：无 WalletService / 无兑换网关 / 无支付回跳；余额与订单是固定样本，点「充值」「兑换」都不发请求。',
  },
  {
    id: 'chat',
    title: '聊天工作台',
    route: '/',
    replaced: ['ChatScreenPorts（发轮用例 / 时钟 / ID / 会话读取）', 'SSE 流式链路', '盘上会话（expo-sqlite）'],
    note: 'Mock：无 ChatScreenPorts（无发轮用例 / 无 SSE / 无盘上会话）；标题是覆盖值，动作全是空实现。',
  },
  {
    id: 'settings',
    title: '设置页（数据管理）',
    route: '/settings/data',
    replaced: ['8 个外部端口（models / wallet / purchases / …）', '迁移 journal 与 SecureStore 凭据', '存储阻止 / 强制更新事实'],
    note: 'Mock：8 个外部端口用空对象占位、迁移事实用常量；不读 journal、不读 SecureStore、不写设置。',
  },
])

export const findPreviewPage = (id: string): PreviewPageEntry | null =>
  PREVIEW_PAGES.find((page) => page.id === id) ?? null
