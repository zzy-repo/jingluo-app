/**
 * **内置渠道 / 消费网关地址的传输守卫**（Issue #162，#129 拆出；基准 `92b87a24`
 * `src/services/consume/http.ts:316-347 readConsumeEndpoints` 的同口径纯函数版）。
 *
 * ## 为什么需要它
 *
 * 内置渠道（`ours` / `builtin`）的推理地址由 `consume.baseUrl` 同源派生（`deriveInferenceBaseUrl`），
 * 用户**看不见、也改不了**，Key 由服务端下发。地址走明文 HTTP 时，中间人能直接读走 Bearer Key / JWT，
 * 而用户没有任何界面能核对。基准的抉择：https 是默认要求，**唯一默认豁免是本机回环**
 * （`127.0.0.1` / `localhost` / `[::1]`，本地联调实例只有本机可达），非回环明文一律拒绝。
 *
 * 基准另有「产物自证」的 `ALLOW_INSECURE_CONSUME` staging 联调包（#601/#651）。本仓没有那条注入链，
 * 所以这里**只留参数位、没有任何调用点传 true**，也**不许**从界面开关 / query / 存储读（用户可改 = 等于没有守卫）。
 *
 * ## 什么**不**在这里拦
 *
 * 用户自填的第三方中转（`locked: false`，他自己的内网地址）：基准同样放行。守卫只管内置值。
 *
 * 纯逻辑：不读存储、不发请求、不 import 平台包，裸 Node 可直接单测。
 */

/** 只认「http://回环主机[:端口]」，可带一个尾斜杠（基准同一条正则） */
export const LOOPBACK_BASE_PATTERN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i

/** 是否本机回环明文地址（默认豁免的那一种；带路径的地址不算，调用方先取 origin） */
export const isLoopbackBaseUrl = (url: string): boolean => LOOPBACK_BASE_PATTERN.test(url.trim())

export type SecureBaseUrlVerdict =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false
      /** empty = 空串；invalid = 解析不了 / 不是 http(s) 绝对地址；insecure = 非回环明文 */
      readonly reason: 'empty' | 'invalid' | 'insecure'
      readonly url: string
    }

export type SecureBaseUrlOptions = {
  /** 放行非回环明文。**全仓没有调用点传 true**（见文件头）。 */
  readonly allowInsecure?: boolean
}

/**
 * 判定一个内置地址能不能用（不抛异常）：
 *   1. 空串 → `empty`；2. `https://` → 通过；3. `http://` + 回环 → 通过；
 *   4. `http://` + 非回环 → 仅 `allowInsecure === true` 才通过，否则 `insecure`；5. 其它 / 解析不了 → `invalid`。
 */
export const inspectSecureBaseUrl = (url: string, options: SecureBaseUrlOptions = {}): SecureBaseUrlVerdict => {
  const value = typeof url === 'string' ? url.trim() : ''
  if (value === '') {
    return { ok: false, reason: 'empty', url: value }
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, reason: 'invalid', url: value }
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: value }
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: 'invalid', url: value }
  }
  if (isLoopbackBaseUrl(value) || options.allowInsecure === true) {
    return { ok: true, url: value }
  }
  return { ok: false, reason: 'insecure', url: value }
}

/** 守卫拒绝时抛的错误：带原因与地址（内置地址不含凭据，可进日志） */
export class InsecureBaseUrlError extends Error {
  readonly reason: 'insecure' | 'invalid'
  readonly url: string

  constructor(reason: 'insecure' | 'invalid', url: string) {
    super(
      reason === 'insecure'
        ? `内置服务地址必须是 https（非回环明文 http 一律拒绝，明文会把 Key 暴露给中间人）：${url}`
        : `内置服务地址不是合法的 http(s) 绝对地址：${url}`,
    )
    this.name = 'InsecureBaseUrlError'
    this.reason = reason
    this.url = url
  }
}

/** 断言版：通过返回原地址，拒绝抛 {@link InsecureBaseUrlError}。空串不抛（「没配置」由调用方的既有分支处理）。 */
export const assertSecureBaseUrl = (url: string, options: SecureBaseUrlOptions = {}): string => {
  const verdict = inspectSecureBaseUrl(url, options)
  if (verdict.ok || verdict.reason === 'empty') {
    return verdict.url
  }
  throw new InsecureBaseUrlError(verdict.reason, verdict.url)
}
