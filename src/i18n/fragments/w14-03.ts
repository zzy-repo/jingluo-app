/**
 * W14-03 的文案片段：模型来源（三行手风琴 / 托管 Key / 协议自动适配）+ 钱包与自动兑现。
 *
 * 为什么是一个**独立片段文件**而不是往 `zh.ts` / `en.ts` 里塞：
 * 这两个文件是 W14 其它工作包并行改写的热文件，谁先提交谁就把别人的 key 冲掉。
 * 片段只导出 `zh` / `en` 两份同键对象，接线（合并进 `src/i18n/index.ts`）由合并步统一做 ——
 * 本包**不改** `src/i18n/index.ts`（写入范围如此）。
 *
 * 键名口径：`models.` / `wallet.` 前缀 + 点分层级。与本仓库既有的扁平驼峰 key 不同，
 * 这是任务书对 W14 的显式要求（`models.` / `wallet.` 前缀），片段内部自洽即可：
 * `en` 用 `Record<keyof typeof zh, string>` 钉住「zh 有、en 必须也有」，缺一个就 tsc 红。
 *
 * 文案纪律：
 *   · 不写任何 Key / 卡密 / 账号的示例值（尾号、卡密一律来自运行期，不在文案里举例）；
 *   · 只写「用户需要知道的事实」：谁下发、能不能点、为什么不能点、下一步去哪。
 */

/** 中文（唯一真源：`en` 的键集合由它派生） */
export const zh = {
  // ── 模型来源：三行手风琴 ──
  'models.title': '模型来源',
  'models.rowBuiltin': '内置服务',
  'models.rowBuiltinDesc': '内置服务的 Key 由服务端下发，本机无需填写；每次启动会与服务端自动对齐。',
  'models.rowThirdParty': '第三方服务',
  'models.rowThirdPartyDesc': '填服务地址即可，协议自动识别',
  'models.rowOfficial': 'DeepSeek 官方服务',
  'models.rowOfficialDesc': '使用 DeepSeek 官方地址与模型',
  'models.rowConfigured': '已配置',
  'models.rowCurrent': '当前使用',
  'models.rowUnconfigured': '未配置',
  'models.back': '返回',
  'models.confirmUse': '确认使用',

  // ── 模型来源：内置服务的托管 Key ──
  'models.managedKeyIssuedBy': '由服务下发',
  'models.managedKeyIdle': '尚未对齐',
  'models.managedKeyAligning': '正在对齐…',
  'models.managedKeyAligned': '已对齐',
  'models.managedKeyRetry': '对齐失败，可重试',
  'models.managedKeySignedOut': '未登录',
  'models.managedKeySignedOutHint': '请先登录：登录成功后会自动下发并完成对齐',
  'models.managedKeyAligningHint': '对齐中，暂时不能操作',
  'models.managedKeyRetryAction': '重试',
  'models.managedKeyRealignAction': '重新对齐',
  'models.alignUnwired': '未接线：缺少托管 Key 网关，对齐计划已生成但不会发请求',

  // ── 模型来源：第三方协议自动适配 ──
  'models.protocolDetectedOpenai': '已识别为 OpenAI 兼容',
  'models.protocolDetectedAnthropic': '已识别为 Anthropic 兼容',
  'models.protocolProbing': '正在后台探测协议…',
  'models.protocolChanged': '协议已切换，已填的服务地址与模型已迁移',
  'models.probeUnwired': '未接线：缺少协议探测通道，已按本地判定显示',
  'models.fieldBaseUrl': '服务地址',
  'models.fieldModel': '模型',
  'models.fieldApiKey': 'API Key',
  'models.fieldApiKeyPlaceholder': '请输入 API Key',
  'models.fieldBaseUrlFixed': '地址固定，无需填写',

  // ── 模型来源：连通性测试（#68；文案逐字取自 Legacy `ConnectionTestField` / `describeProbe` 与 zh.ts）──
  'models.testLabel': '连通性测试',
  'models.test': '测试',
  'models.testing': '测试中…',
  'models.testBaseUrlRequired': '请先填写服务地址',
  'models.testApiKeyRequired': '请先填写 API Key',
  'models.testInvalid': '服务地址必须以 http:// 或 https:// 开头，并且是合法地址',
  'models.testTimeout': '连接超时，请检查地址与网络后再试',
  'models.testNetwork': '无法连接：{message}（地址错误、服务未启动或被跨域策略拦截）',
  'models.testHtml': '请求返回的是网页（HTTP {status}），不是接口数据；通常是服务地址的路径不匹配或服务异常',
  'models.testBadJson': '返回的不是 JSON：{message}',
  'models.testHttp': '请求失败（HTTP {status}）：{message}',
  'models.testOk': '连接成功（HTTP {status}），共 {count} 个模型：{models}',
  'models.testOkEmpty': '连接成功（HTTP {status}），但接口没有返回模型列表',

  // ── 模型来源：模型候选与内置只读模型（#69；文案逐字取自 Legacy `ModelField` / `BuiltInModelField`）──
  'models.modelsLoading': '加载中…',
  'models.modelsRefresh': '刷新',
  'models.modelsEmpty': '接口返回空模型列表，可直接手动输入。',
  'models.modelsFailed': '模型列表加载失败，可直接手动输入。',
  'models.modelsAvailable': '可选模型',
  'models.modelBuiltInHint': '只读；本渠道无需填写',

  // ── 钱包 ──
  'wallet.title': '我的钱包',
  'wallet.myCards': '我的卡密',
  'wallet.balance': '剩余余额',
  'wallet.unitYuan': '元',
  'wallet.recharge': '去支付',
  'wallet.payUnwired': '未接线：当前版本未接入支付通道',
  'wallet.payOpened': '已打开支付页面，完成后返回本页即可刷新',
  'wallet.transactions': '历史消费',
  'wallet.noticeCredited': '已到账 {amount}',
  'wallet.noticeRedeemFailed': '兑换没有成功，可手动再试一次',
  'wallet.goRedeem': '去兑换',
  'wallet.cardMasked': '卡密',
  'wallet.orderList': '订单',
  'wallet.orderId': '订单号',
  'wallet.orderAmount': '金额',
  'wallet.orderStatus': '状态',
  'wallet.orderTime': '时间',
  'wallet.orderRedeemed': '已到账',
  'wallet.orderStatusPaid': '待兑现',
  'wallet.orderStatusFulfilled': '已到账',
  'wallet.orderStatusCreated': '已创建',
  'wallet.orderStatusPaying': '支付中',
  'wallet.orderStatusExpired': '已过期',
  'wallet.orderStatusFailed': '失败',
  'wallet.orderStatusUnknown': '未知状态',
  'wallet.empty': '暂无订单',
  'wallet.redeemUnwired': '未接线：缺少兑换网关，兑现计划已生成但不会发请求',
} as const

/** 英文：键集合与 zh 逐一对应（少一个就是编译错误，不是运行期缺文案） */
export const en: Record<keyof typeof zh, string> = {
  'models.title': 'Model sources',
  'models.rowBuiltin': 'Built-in service',
  'models.rowBuiltinDesc':
    'The built-in service key is issued by the server — nothing to fill in here; it realigns with the server on every launch.',
  'models.rowThirdParty': 'Third-party service',
  'models.rowThirdPartyDesc': 'Just set the endpoint; the protocol is detected for you',
  'models.rowOfficial': 'DeepSeek official service',
  'models.rowOfficialDesc': 'Uses the official DeepSeek endpoint and models',
  'models.rowConfigured': 'Configured',
  'models.rowCurrent': 'In use',
  'models.rowUnconfigured': 'Not configured',
  'models.back': 'Back',
  'models.confirmUse': 'Use this service',

  'models.managedKeyIssuedBy': 'Issued by the service',
  'models.managedKeyIdle': 'Not aligned yet',
  'models.managedKeyAligning': 'Aligning…',
  'models.managedKeyAligned': 'Aligned',
  'models.managedKeyRetry': 'Alignment failed — you can retry',
  'models.managedKeySignedOut': 'Not signed in',
  'models.managedKeySignedOutHint': 'Sign in first: the key is issued and aligned automatically after sign-in',
  'models.managedKeyAligningHint': 'Aligning — actions are disabled for now',
  'models.managedKeyRetryAction': 'Retry',
  'models.managedKeyRealignAction': 'Re-align',
  'models.alignUnwired': 'Not wired: the managed-key gateway is missing; the plan is built but no request is sent',

  'models.protocolDetectedOpenai': 'Detected: OpenAI compatible',
  'models.protocolDetectedAnthropic': 'Detected: Anthropic compatible',
  'models.protocolProbing': 'Probing the protocol in the background…',
  'models.protocolChanged': 'Protocol switched — your endpoint and model were carried over',
  'models.probeUnwired': 'Not wired: no probe channel; showing the local verdict',
  'models.fieldBaseUrl': 'Endpoint',
  'models.fieldModel': 'Model',
  'models.fieldApiKey': 'API key',
  'models.fieldApiKeyPlaceholder': 'Enter your API key',
  'models.fieldBaseUrlFixed': 'Fixed endpoint — nothing to fill in',

  'models.testLabel': 'Connection test',
  'models.test': 'Test',
  'models.testing': 'Testing…',
  'models.testBaseUrlRequired': 'Enter a Service URL first',
  'models.testApiKeyRequired': 'Enter an API Key first',
  'models.testInvalid': 'Service URL must start with http:// or https:// and be a valid URL',
  'models.testTimeout': 'Connection timed out; check the URL and your network',
  'models.testNetwork': 'Cannot connect: {message} (wrong URL, service down, or blocked by CORS)',
  'models.testHtml':
    'The endpoint returned a web page (HTTP {status}) instead of API data; the path is usually wrong or the service is broken',
  'models.testBadJson': 'Response is not JSON: {message}',
  'models.testHttp': 'Request failed (HTTP {status}): {message}',
  'models.testOk': 'Connected (HTTP {status}); {count} models: {models}',
  'models.testOkEmpty': 'Connected (HTTP {status}) but no model list was returned',

  'models.modelsLoading': 'Loading…',
  'models.modelsRefresh': 'Refresh',
  'models.modelsEmpty': 'The endpoint returned no models; you can enter one manually.',
  'models.modelsFailed': 'Could not load models; you can enter one manually.',
  'models.modelsAvailable': 'Available models',
  'models.modelBuiltInHint': 'Read-only; nothing to fill in for this channel',

  'wallet.title': 'My wallet',
  'wallet.myCards': 'My cards',
  'wallet.balance': 'Balance',
  'wallet.unitYuan': 'CNY',
  'wallet.recharge': 'Top up',
  'wallet.payUnwired': 'Not wired: payment checkout is unavailable in this build',
  'wallet.payOpened': 'Payment page opened. Return here after checkout to refresh.',
  'wallet.transactions': 'Spending history',
  'wallet.noticeCredited': 'Credited {amount}',
  'wallet.noticeRedeemFailed': 'The redemption did not go through; you can retry manually',
  'wallet.goRedeem': 'Open redeem',
  'wallet.cardMasked': 'Card',
  'wallet.orderList': 'Orders',
  'wallet.orderId': 'Order no.',
  'wallet.orderAmount': 'Amount',
  'wallet.orderStatus': 'Status',
  'wallet.orderTime': 'Time',
  'wallet.orderRedeemed': 'Credited',
  'wallet.orderStatusPaid': 'Awaiting redeem',
  'wallet.orderStatusFulfilled': 'Credited',
  'wallet.orderStatusCreated': 'Created',
  'wallet.orderStatusPaying': 'Paying',
  'wallet.orderStatusExpired': 'Expired',
  'wallet.orderStatusFailed': 'Failed',
  'wallet.orderStatusUnknown': 'Unknown status',
  'wallet.empty': 'No orders yet',
  'wallet.redeemUnwired': 'Not wired: the redeem gateway is missing; the plan is built but no request is sent',
}

/** 片段形态：合并步只需要这两份对象 */
export type W1403Fragment = { readonly zh: typeof zh; readonly en: typeof en }
