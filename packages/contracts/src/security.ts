/**
 * SecureStorePort：敏感字符串（API Key、设备码等）的存取端口。
 *
 * 约定：
 * - 值是字符串；空串是合法值，与「不存在」（get 返回 null）不同。
 * - 所有操作返回 Promise；同一实例上的写操作按调用顺序生效（后发的覆盖先发的）。
 * - 失败一律是 {@link SecureStoreError}，带 kind：
 *   unavailable（介质不可用/暂时失败）、denied（权限被拒）、corrupt（存的值读不出来）。
 * - 非法参数（空 key、非字符串值）是调用方编程错误，抛 TypeError，不归类。
 * - 原生实现（Android Keystore / iOS Keychain）不在本目录；本机无法验证，见 P3-d 报告。
 */
export type SecureStoreErrorKind = 'unavailable' | 'denied' | 'corrupt'

export class SecureStoreError extends Error {
  readonly kind: SecureStoreErrorKind

  constructor(kind: SecureStoreErrorKind, message: string, cause?: unknown) {
    // 不用 `new Error(msg, { cause })`：那是 ES2022 / Chrome 93+ 的选项，
    // 最低支持的 WebView 83 会静默丢掉 cause（不报错，但 cause 就没了）。手动赋值两边都成立；
    // `curly` 规则要求 if 带花括号（与 P3-f 的 RestoreError 同一写法）。
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'SecureStoreError'
    this.kind = kind
  }
}

export interface SecureStorePort {
  /** 不存在返回 null；值损坏抛 corrupt */
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  /** 删除不存在的 key 视为成功 */
  remove(key: string): Promise<void>
  /** 当前所有逻辑 key（含值已损坏的） */
  keys(): Promise<string[]>
}

export const assertSecureKey = (key: unknown): string => {
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('SecureStore key must be a non-empty string')
  }
  return key
}

export const assertSecureValue = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw new TypeError('SecureStore value must be a string')
  }
  return value
}

/** 把底层异常按名字归类：SecurityError / NotAllowedError → denied，其余 → unavailable */
export const classifyStorageFault = (error: unknown): SecureStoreError => {
  if (error instanceof SecureStoreError) {
    return error
  }
  const name = (error as { name?: unknown } | null)?.name
  const denied = name === 'SecurityError' || name === 'NotAllowedError'
  return new SecureStoreError(
    denied ? 'denied' : 'unavailable',
    denied ? 'secure storage access denied' : 'secure storage unavailable',
    error
  )
}
