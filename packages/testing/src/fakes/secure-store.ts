/**
 * 内存版 `SecureStorePort` 测试替身 —— 与 `./file-port.ts` 同属 `@jingluo/testing`（唯一允许放
 * 测试替身的地方）。仅供 `tests/**` 使用；生产代码 import 它会被 `MONO-NO-FAKE-IN-PROD` 拦下。
 *
 * 依赖口径：只依赖 `@jingluo/contracts/security`（契约真源），不依赖任何实现包。
 *
 * 用法（单测里）：
 *   import { createFakeSecureStore } from '@jingluo/testing/fakes/secure-store'
 */
import {
  SecureStoreError,
  assertSecureKey,
  assertSecureValue,
  type SecureStoreErrorKind,
  type SecureStorePort,
} from '@jingluo/contracts/security'

export interface FakeSecureStore extends SecureStorePort {
  /** 把某个 key 标成损坏：之后 get 报 corrupt，直到被 set/remove 覆盖 */
  corrupt(key: string): void
  /** 注入故障：之后所有操作报该 kind；传 null 恢复 */
  failWith(kind: SecureStoreErrorKind | null): void
}

/** 内存 fake：行为符合 SecureStorePort 合同，供上层单测使用（不加密、不持久）。 */
export const createFakeSecureStore = (): FakeSecureStore => {
  const values = new Map<string, string>()
  const corrupted = new Set<string>()
  let fault: SecureStoreErrorKind | null = null
  const check = () => {
    if (fault) {
      throw new SecureStoreError(fault, `fake secure store fault: ${fault}`)
    }
  }
  return {
    get: async (key) => {
      const name = assertSecureKey(key)
      check()
      if (corrupted.has(name)) {
        throw new SecureStoreError('corrupt', `stored value for "${name}" is corrupt`)
      }
      return values.get(name) ?? null
    },
    set: async (key, value) => {
      const name = assertSecureKey(key)
      const text = assertSecureValue(value)
      check()
      corrupted.delete(name)
      values.set(name, text)
    },
    remove: async (key) => {
      const name = assertSecureKey(key)
      check()
      corrupted.delete(name)
      values.delete(name)
    },
    keys: async () => (check(), [...values.keys()]),
    corrupt: (key) => void corrupted.add(key),
    failWith: (kind) => void (fault = kind),
  }
}
