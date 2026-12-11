/**
 * sub2api / 账单契约错误与状态文案片段（docs/sub2api-client-contract.md §4.1）。
 *
 * 严格约束：
 * - 永远不向界面直接展示后端英文原始 `message`，全部经 `i18nKey` 查表；
 * - `consumeErrCardUsed` 必须提醒「若余额已增加无需重复兑换」（超时后可能是上次已成功）；
 * - `consumeRedeemProcessing` 明确「正在处理，不是失败」，禁止提示换卡。
 */

export const zh = {
  consumeErrUnauthorized: '登录状态已失效，请重新登录',
  consumeErrAccountDisabled: '当前账号已停用，请联系客服处理',
  consumeErrForbidden: '当前账号无权执行此操作',
  consumeErrKeyInvalid: 'API Key 无效或已停用，请重新检查',
  consumeErrKeyMissing: '尚未配置可用 API Key，请先登录或在模型页配置',
  consumeErrKeyExpired: 'API Key 已过期，请重新生成或更换',
  consumeErrKeyQuotaExhausted: '当前 API Key 额度已用完，请调整限额或更换 Key',
  consumeErrKeyExists: '该自定义 API Key 已存在，请换一个名称或值',
  consumeErrRateLimited: '请求过于频繁，请稍后再试',
  consumeErrInsufficientBalance: '账户余额不足，请先充值后再试',
  consumeErrGroupNotAllowed: '当前分组不可用，请联系管理员或切换分组',
  consumeErrCardNotFound: '未找到该卡密，请核对后重试',
  consumeErrCardNotFoundOrExpired: '卡密不存在或已过期，请核对后重试',
  consumeErrCardUsed: '该卡密已被使用；若余额已增加则无需重复兑换',
  consumeRedeemProcessing: '兑换正在处理中，请稍候查看余额，无需更换卡密或重复提交',
  consumeErrBadRequest: '请求参数有误，请检查后重试',
  consumeErrServerUnavailable: '服务暂时不可用，请稍后重试',
  consumeErrNetwork: '网络连接失败，请检查网络后重试',
  consumeErrTimeout: '请求超时，请先查看余额或记录确认结果后再决定是否重试',
  consumeErrCancelled: '操作已取消',
  consumeErrTwoFactorRequired: '当前账号已开启两步验证，请输入 6 位验证码',
  consumeErrUnknown: '操作失败，请稍后重试',
} as const

export const en: Record<keyof typeof zh, string> = {
  consumeErrUnauthorized: 'Your session has expired. Please sign in again.',
  consumeErrAccountDisabled: 'This account is disabled. Please contact support.',
  consumeErrForbidden: 'You do not have permission to perform this action.',
  consumeErrKeyInvalid: 'The API key is invalid or disabled.',
  consumeErrKeyMissing: 'No API key available. Sign in or configure a key on the Models page.',
  consumeErrKeyExpired: 'The API key has expired. Please issue or select a new one.',
  consumeErrKeyQuotaExhausted: 'This API key has reached its USD quota.',
  consumeErrKeyExists: 'This custom API key already exists.',
  consumeErrRateLimited: 'Too many requests. Please wait and try again.',
  consumeErrInsufficientBalance: 'Insufficient account balance. Please top up first.',
  consumeErrGroupNotAllowed: 'This model group is not allowed for your account.',
  consumeErrCardNotFound: 'Card key not found. Please check and try again.',
  consumeErrCardNotFoundOrExpired: 'Card key not found or expired.',
  consumeErrCardUsed: 'This card key has already been used. If your balance increased, no need to redeem again.',
  consumeRedeemProcessing: 'Redemption is processing. Check your balance shortly without re-submitting or changing the card.',
  consumeErrBadRequest: 'Invalid request. Please check your input and try again.',
  consumeErrServerUnavailable: 'Service temporarily unavailable. Please try again later.',
  consumeErrNetwork: 'Network error. Please check your connection and try again.',
  consumeErrTimeout: 'Request timed out. Check your balance or history before retrying.',
  consumeErrCancelled: 'Operation cancelled.',
  consumeErrTwoFactorRequired: 'Two-factor authentication is required. Enter your 6-digit code.',
  consumeErrUnknown: 'Request failed. Please try again later.',
}
