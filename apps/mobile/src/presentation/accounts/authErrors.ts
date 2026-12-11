/** 账号界面错误分类纯函数（严格按 AccountErrorKind 映射，不读后端原文 message）。 */
import type { AccountErrorBody } from '@jingluo/account'

/** 用户可据以行动的失败类别 */
export type AuthErrorCategory =
  /** 密码不对 / 凭据不匹配（服务端明确这么说时才算） */
  | 'credentials'
  /** 账号不存在（仅在服务端明确返回 accountNotFound 时触发，不猜测 401/404）。 */
  | 'accountNotFound'
  /** 网络不可达 / 超时：**设备当时没有可用网络**，这一跳根本没出去 */
  | 'network'
  /** 服务端不可用或正在维护（5xx / 无状态码的 server 类错误） */
  | 'maintenance'
  /** 限流（429）：与内容对错无关，重试太快 */
  | 'rateLimited'
  /** 验证码错 / 过期（只用于「提交验证码」这一步） */
  | 'verification'
  /** 邮箱已被注册 */
  | 'emailTaken'
  /** 注册通道关闭（403 的一种） */
  | 'registerClosed'
  /** 账号被停用（403 的一种） */
  | 'suspended'
  /** 会话失效，需要重新登录 */
  | 'sessionExpired'
  /** 客户端提交的内容不合要求（服务端明确判「请求参数不合法」，如 400 + `consumeErrBadRequest`） */
  | 'badInput'
  /** 本机安全存储超出容量上限（payloadTooLarge）。 */
  | 'sessionTooLarge'
  /** 无法识别的 4xx 失败（无明确错误正文，不编成密码错或输入错误）。 */
  | 'unrecognized'
  /** 功能未开放（例如绑定接口不在白名单里） */
  | 'unsupported'
  /** 结果因会话换代被丢弃：**不该弹给用户**，界面静默处理 */
  | 'superseded'
  /** 归不进以上任何一类的兜底 */
  | 'unknown'

/** 登录页显示的错误分组（`maintenance` 对应「服务不可用」）。 */
export type LoginErrorGroup = 'credentials' | 'accountNotFound' | 'network' | 'maintenance' | 'unknown'

/** 分类上下文：由控制器注入 `deviceOnline` 保持本文件纯性。 */
export interface AuthErrorContext {
  /**
   * 设备当前是否有网。
   * `true` = 本机有网但服务端不可达（→ 服务不可用）；`false` = 设备离线（→ 网络故障）；
   * `null` / `undefined` = 未知（原生端暂无探针，**保守按网络故障**，不改既有单测口径）。
   */
  readonly deviceOnline?: boolean | null
}

/**
 * 错误体 → 用户可行动的类别。严格按 `@jingluo/account` `AccountErrorKind` 枚举分类，
 * 绝不读取后端英文原文 `message`（契约里根本没有这个字段；用例里有负向对照守着）。
 */
export const classifyAuthError = (
  body: AccountErrorBody | null | undefined,
  context?: AuthErrorContext,
): AuthErrorCategory => {
  if (body === null || body === undefined) {
    return 'unknown'
  }
  const status = body.status
  switch (body.kind) {
    case 'network':
    case 'timeout':
      // ── #119 的根因修复点之一 ────────────────────────────────────────────
      // 修之前：任何传输层失败（DNS 解析不到 / 连接被拒 / 真的断网）都归 'network'，
      // 界面统一显示「网络连接失败」，用户会把「服务端地址根本不通」当成自己 WiFi 的问题。
      // 现在：设备有网却连不上服务端 = 服务不可用（maintenance）；设备本来就没网 = 网络故障；
      //       上下文缺失（原生端暂无探针）保守回 network。
      return context?.deviceOnline === true ? 'maintenance' : 'network'
    case 'invalidCredentials':
      // 基准口径（`src/i18n/zh.ts:1162` `sub2authCredentialInvalid`）：
      // **401 不拆**「账号不存在」—— 上游对两者回同一个状态码就是为了防账号枚举，
      // 客户端再猜一次就是把「密码错」误报成「没这个账号」。
      return 'credentials'
    case 'accountNotFound':
      // 服务端明确表态（网关已翻译成独立 kind）：只有这一条路才允许说「这个邮箱没注册过」
      return 'accountNotFound'
    case 'emailTaken':
      return 'emailTaken'
    case 'registerClosed':
      return 'registerClosed'
    case 'accountSuspended':
      return 'suspended'
    case 'noPermission':
      return 'unsupported'
    case 'rateLimited':
      return 'rateLimited'
    case 'noSession':
    case 'notStored':
      return 'sessionExpired'
    case 'staleResult':
      // 会话换代把结果丢了：这不是用户造成的，界面不许弹错
      return 'superseded'
    case 'payloadTooLarge':
      // Issue #194 ④（路径 1）：这是**本机安全存储**装不下会话载荷，与用户输入无关。
      // 以前落 `badInput`（「提交的内容不符合要求」），用户会反复改密码。
      return 'sessionTooLarge'
    case 'server': {
      // ── ACC-02（P2）：404 **不再**等于「该邮箱没有账号」 ──────────────────
      // 修之前这里 `status === 404 → accountNotFound`，把「接口路径不存在」说成
      // 「该邮箱还没有注册账号，请先注册」。实测（`curl /api/v1/auth/nope`，见
      // `audit/domains/01-accounts.md`）未知路径回的是**纯文本** `404 page not found`，不是
      // envelope；而真实登录失败走 401 `INVALID_CREDENTIALS` —— 于是这条规则在线上只在
      // 「反代 / 前缀错配 / 网关灰度」时命中，把排查方向引到用户身上（去注册一个已存在的账号）。
      // 现在：404 与「服务端说了但没说清」一起归「接口不可用」。
      if (status === 404) {
        return 'maintenance'
      }
      // 5xx 与「没给状态码的服务端错误」都算维护：宁可说服务端暂时不可用，也不能说用户凭据错
      if (status === undefined || status >= 500) {
        return 'maintenance'
      }
      return 'unknown'
    }
    case 'badResponse': {
      // 同 `server`：HTTP 404 ★ 只说明★ 这个路径没有东西，与「账号是否存在」无关。
      // 「账号不存在」的唯一入口是上面的 `kind: 'accountNotFound'`（服务端在 envelope 里
      // 明确给了 `USER_NOT_FOUND` 一类语义，由 `@jingluo/account` 归一成独立 kind）。
      if (status === 404) {
        return 'maintenance'
      }
      if (body.i18nKey === 'auth.error.unsupported') {
        return 'unsupported'
      }
      if (status === 401) {
        return 'credentials'
      }
      // 网关把「连不上服务端」的 502/503/504 也可能折进这里（有状态码但没有合法正文）
      if (status === 502 || status === 503 || status === 504) {
        return 'maintenance'
      }
      // ── Issue #194 ④（路径 2）：剩下的以前一律 `badInput`，三种不同的失败说同一句话 ──
      //
      // 网关的 `mapHttpErrorKind` 只把 **401** 认成凭据错误，HTTP **400** 无论正文说什么都折成
      // `badResponse`；但同一处赋值把正文里的 `i18nKey` **原样带了过来**（见
      // `packages/account/src/gateway/sub2apiAuthGateway.ts` 的 `mapTransportFailure`：
      // `kind` 由 `mapHttpErrorKind` 决定，`i18nKey` 用 `parseSub2ApiError` 的结果）。
      // 所以这里按「服务端在正文里**自己说了**什么」判，不靠状态码猜：
      //   - `consumeErrUnauthorized` ← 映射表里的 UNAUTHORIZED / INVALID_TOKEN / TOKEN_EXPIRED /
      //     TOKEN_REVOKED / EMPTY_TOKEN 一类（`packages/account/src/errors.ts`）＝ 服务端明说认证失败；
      //     真实 sub2api 的登录失败是 401（`tools/mock-sub2api/server.mjs` 的注释：
      //     「未注册的邮箱会自动建号…真实实例回 401」），所以这条是**兼容 400 口径的实例**，不是主线。
      //   - `consumeErrBadRequest` ＝ 400 的兜底映射，服务端判「请求参数不合法」→ 这才是 `badInput`。
      //   - 其余（没有可识别正文）→ `unrecognized`：既不说是密码错，也不说是用户填错。
      if (body.i18nKey === 'consumeErrUnauthorized') {
        return 'credentials'
      }
      if (body.i18nKey === 'consumeErrBadRequest' || status === 422) {
        return 'badInput'
      }
      return 'unrecognized'
    }
    default: {
      const _exhaustive: never = body.kind
      void _exhaustive
      return 'unknown'
    }
  }
}

/** 提交验证码步骤的错误分类（保留限流/网络/维护，其余校验错归 verification）。 */
export const classifyVerifyCodeError = (
  body: AccountErrorBody | null | undefined,
  context?: AuthErrorContext,
): AuthErrorCategory => {
  const base = classifyAuthError(body, context)
  switch (base) {
    case 'credentials':
    case 'badInput':
    // #194 ④ 之后，「没有可识别正文的 400」从 `badInput` 挪到了 `unrecognized`。这一步两者同义：
    // 密码在第一步已经过了，此时 400 只能是验证码不对（契约：400 = 码错 / 码过期）。
    case 'unrecognized':
    case 'verification':
    // 走到这一步时邮箱早已存在（密码过了 / 码已发出），所以即使服务端以
    // `kind: 'accountNotFound'` 明确表态，也不该在这里说「没这个账号」——
    // 那只会教用户去注册一个已经存在的账号（HTTP 404 已按 ACC-02 归「接口不可用」，不经这条）
    case 'accountNotFound':
      return 'verification'
    default:
      return base
  }
}

/** 两步验证页的错误分类：与验证码同一套口径（密码在第一步已经过了） */
export const classifyTwoFactorError = classifyVerifyCodeError

/** 登录页展示分组：将其余状态压入 unknown，但保留各自文案键。 */
export const groupLoginError = (category: AuthErrorCategory): LoginErrorGroup => {
  switch (category) {
    case 'credentials':
      return 'credentials'
    case 'accountNotFound':
      return 'accountNotFound'
    case 'network':
      return 'network'
    case 'maintenance':
      return 'maintenance'
    default:
      return 'unknown'
  }
}

/** 类别 → i18n 键（`src/i18n/fragments/w14-02.ts`） */
const COPY_KEY: Record<AuthErrorCategory, string> = {
  credentials: 'auth.error.credentials',
  accountNotFound: 'auth.error.accountNotFound',
  network: 'auth.error.network',
  maintenance: 'auth.error.maintenance',
  rateLimited: 'auth.error.rateLimited',
  verification: 'auth.error.verification',
  emailTaken: 'auth.error.emailTaken',
  registerClosed: 'auth.error.registerClosed',
  suspended: 'auth.error.suspended',
  sessionExpired: 'auth.error.sessionExpired',
  badInput: 'auth.error.badInput',
  sessionTooLarge: 'auth.error.sessionTooLarge',
  unrecognized: 'auth.error.unrecognized',
  unsupported: 'auth.error.unsupported',
  superseded: '',
  unknown: 'auth.error.unknown',
}

/** 类别对应的文案键；`superseded` 返回空串（界面据此**不显示**任何错误）。 */
export const errorCopyKey = (category: AuthErrorCategory | null): string =>
  category === null ? '' : COPY_KEY[category]

/** 类别 + 限流秒数 → 文案键（429 带秒数走 `auth.error.rateLimitedIn`）。 */
export const errorCopyKeyOf = (
  category: AuthErrorCategory | null,
  rateLimitSeconds: number | null | undefined,
): string => {
  if (isSilentError(category)) {
    return ''
  }
  if (category === 'rateLimited' && typeof rateLimitSeconds === 'number') {
    return 'auth.error.rateLimitedIn'
  }
  return errorCopyKey(category)
}

/** `errorCopyKeyOf` 的插值参数：只有「限流 + 有秒数」那一档需要 `{seconds}`，其余给空对象 */
export const errorCopyParamsOf = (
  category: AuthErrorCategory | null,
  rateLimitSeconds: number | null | undefined,
): Record<string, number> =>
  category === 'rateLimited' && typeof rateLimitSeconds === 'number' ? { seconds: rateLimitSeconds } : {}

/** 服务端要求进入 2FA 挑战（这不是错误，而是下一步流程的信号） */
export const isTwoFactorChallenge = (
  body: AccountErrorBody | null | undefined,
): body is AccountErrorBody & { readonly twoFactorRequired?: boolean; readonly challengeToken?: string } => {
  if (body === null || body === undefined) {
    return false
  }
  if (body.twoFactorRequired === true) {
    return true
  }
  return typeof body.challengeToken === 'string' && body.challengeToken.trim() !== ''
}

/** 从 2FA 挑战响应体中读取挑战票据（无票据但标记了 twoFactorRequired 时返回空串） */
export const readTwoFactorChallengeToken = (body: AccountErrorBody | null | undefined): string | null => {
  if (!isTwoFactorChallenge(body)) {
    return null
  }
  return typeof body.challengeToken === 'string' ? body.challengeToken.trim() : ''
}

/**
 * 仅在服务端故障（maintenance / unrecognized）且含 requestId 时返回可复制的诊断请求 ID；
 * credentials 密码错误等常规用户输入错误返回 null，避免弹出诊断噪音。
 */
export const diagnosticRequestIdOf = (
  category: AuthErrorCategory | null | undefined,
  body: AccountErrorBody | null | undefined,
): string | null => {
  if (category !== 'maintenance' && category !== 'unrecognized') {
    return null
  }
  const raw = body?.requestId
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 该类别是否必须静默（不弹错、不写错误条） */
export const isSilentError = (category: AuthErrorCategory | null): boolean => category === 'superseded'

/**
 * 登录接口（诊断行用）。**只有这一处写端点**：改网关路径时改这里，界面自动跟着变。
 * Issue #119 要求「不能所有失败都显示『网络连接失败』」——光换主文案不够，
 * 还得让人看得见**这次到底打到哪、有没有拿到响应**，否则下一次排查又得靠猜。
 */
export const LOGIN_ENDPOINT = 'POST /api/v1/auth/login'

/** 错误条第二行（诊断行）要用的结构化事实；文案在屏幕层用 t() 拼 */
export interface AuthErrorDiagnostic {
  /** 打的是哪个接口（含 method） */
  readonly endpoint: string
  /** 服务端状态码；`null` = 请求没拿到响应（断网 / DNS / 被浏览器拦） */
  readonly status: number | null
  /** 服务端原话（没有就 null） */
  readonly serverMessage: string | null
  /** 是否「一个字节的响应都没收到」——这是「网络故障」与「服务不可用」的分界线 */
  readonly noResponse: boolean
  readonly requestId?: string | null
}

export const authErrorDiagnostic = (body: AccountErrorBody | null | undefined): AuthErrorDiagnostic | null => {
  if (body === null || body === undefined) {
    return null
  }
  const status = typeof body.status === 'number' ? body.status : null
  const requestId = typeof body.requestId === 'string' && body.requestId.trim() !== '' ? body.requestId.trim() : null
  return {
    endpoint: LOGIN_ENDPOINT,
    status,
    serverMessage: null,
    noResponse: status === null,
    ...(requestId === null ? {} : { requestId }),
  }
}
