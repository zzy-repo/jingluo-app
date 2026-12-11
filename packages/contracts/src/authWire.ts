/**
 * 认证接口的**线上契约唯一真源**（wire format）。
 *
 * ## 为什么这个文件存在
 *
 * 仓库里有两份各自独立的认证网关实现，走同一个后端：
 *   · `packages/account/src/gateway/sub2apiAuthGateway.ts`（账号域，装配层用）
 *   · `src/infrastructure/providers/consumeAuthGateway.ts`（消费域，老 Web 链路用）
 *
 * 在 2026-12-02 之前，两份实现各自把路径与请求体键名**写死在自己的文件里**，没有任何共享常量。
 * 结果是它们漂移了：
 *   · 一份发 `{"refresh_token": ...}`（正确）
 *   · 一份发 `{"RefreshToken": ...}`（错误）
 * 而服务端 Go 结构体 `RefreshTokenRequest` 的字段名是 `RefreshToken`、json tag 却是 `refresh_token`，
 * 所以 PascalCase 请求体被 validator 判 `400 required`，**根本走不到令牌判定**。
 * 线上表现：Web 与 App 的登录态一旦过期就再也续不上，用户被踢回登录页。
 *
 * 靠"记得两边都改"来维持一致性已经被证明是失败的。所以键名与路径挪到这里，
 * 两份实现都从这里取——想漂移都漂不了。
 *
 * ## 实测记录（2026-12-02，对 https://api.nekoai.com.cn，结论稳定可复现）
 *
 *   POST /api/v1/auth/refresh
 *     {"RefreshToken": "x"}  → 400  Field validation for 'RefreshToken' failed on the 'required' tag
 *     {"refresh_token": "x"} → 401  REFRESH_TOKEN_INVALID   （绑定成功，进入令牌判定）
 *     两个键同发              → 401  （证明确实按 snake_case 绑定）
 *
 * 响应侧**没变**：`access_token` / `refresh_token` 为 snake_case，但历史实现也接受 camelCase，
 * 因此读取器保持双形兼容（`readAuthTokenPair`）。
 *
 * ## 边界
 * 本文件只放**字符串常量与纯函数**，不 import 任何东西（`packages/contracts` 必须保持零依赖，
 * 见 package.json 的 `matrixNote` 与 `check-mono-boundaries.mjs` 的 `MONO-CONTRACTS-ZERO`）。
 */

/** 认证相关路径（唯一真源；两份认证网关都从这里取，不许再写死字面量）。 */
export const AUTH_PATHS = {
  login: '/api/v1/auth/login',
  /** 两步验证的第二段（`POST`，带 `code`）。 */
  loginTwoFactor: '/api/v1/auth/login/2fa',
  register: '/api/v1/auth/register',
  /**
   * 刷新令牌。请求体**必须**是 `{ refresh_token }`，见 {@link buildRefreshTokenRequest}。
   */
  refresh: '/api/v1/auth/refresh',
  sendVerifyCode: '/api/v1/auth/send-verify-code',
  forgotPassword: '/api/v1/auth/forgot-password',
  resetPassword: '/api/v1/auth/reset-password',
  /** 当前登录用户（`GET`）。 */
  me: '/api/v1/auth/me',
  revokeAllSessions: '/api/v1/auth/revoke-all-sessions',
  validateInvitationCode: '/api/v1/auth/validate-invitation-code',
} as const

/** 刷新令牌的请求体形状。键名是契约里最容易漂移的一处，所以用类型钉死。 */
export type RefreshTokenRequest = { readonly refresh_token: string }

/**
 * 构造刷新令牌请求体。
 *
 * **不要**在调用点手写 `{ refresh_token: ... }`，也不要写 `{ RefreshToken: ... }`——
 * 前者只是碰巧对，后者是 400。一律走这个函数，键名就只有这一处。
 */
export const buildRefreshTokenRequest = (refreshToken: string): RefreshTokenRequest => ({
  refresh_token: refreshToken,
})

/** 从任意响应体里读一个字符串键（snake → camel 双形），缺失或非字符串返回 null。 */
const readStringEither = (raw: unknown, snake: string, camel: string): string | null => {
  if (raw === null || typeof raw !== 'object') {
    return null
  }
  const record = raw as Record<string, unknown>
  const snakeValue = record[snake]
  if (typeof snakeValue === 'string' && snakeValue.length > 0) {
    return snakeValue
  }
  const camelValue = record[camel]
  if (typeof camelValue === 'string' && camelValue.length > 0) {
    return camelValue
  }
  return null
}

/**
 * 从响应体读 `access_token`（双形兼容）。
 *
 * 兼容理由：服务端是 snake_case，但历史实现与部分夹具给的是 camelCase。
 * 读取侧放宽不构成安全问题（键名不是权限判据），写入侧才是——写入侧已由
 * {@link buildRefreshTokenRequest} 钉死。
 */
export const readAccessToken = (raw: unknown): string | null =>
  readStringEither(raw, 'access_token', 'accessToken')

/** 从响应体读 `refresh_token`（双形兼容，理由同上）。 */
export const readRefreshToken = (raw: unknown): string | null =>
  readStringEither(raw, 'refresh_token', 'refreshToken')
