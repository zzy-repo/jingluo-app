import {
  SecureStoreError,
  assertSecureKey,
  assertSecureValue,
  classifyStorageFault,
  type SecureStorePort,
} from './secureStore.js'

/** Web Storage 形状：由调用方注入（不在本文件里取全局），Node 单测可塞假对象。 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(index: number): string | null
  readonly length: number
}

/**
 * 可选加密包装：由调用方注入（例如基于 WebCrypto 的实现）。
 * decrypt 在密文被篡改/格式不对时必须抛错，适配器会把它归为 corrupt。
 * 本适配器不自带密钥管理：密钥放哪里是 cipher 实现的责任。
 */
export interface SecureCipher {
  encrypt(plain: string): Promise<string>
  decrypt(blob: string): Promise<string>
}

export type WebSecureStoreOptions = {
  /** null/undefined 表示宿主没有可用存储：所有操作报 unavailable */
  storage: StorageLike | null | undefined
  /** 命名空间前缀，默认 `chat-demo:secure:` */
  prefix?: string
  cipher?: SecureCipher
}

const PLAIN_TAG = 'p1:'
const CIPHER_TAG = 'c1:'

export const createWebSecureStore = (options: WebSecureStoreOptions): SecureStorePort => {
  const { storage, cipher } = options
  const prefix = options.prefix ?? 'chat-demo:secure:'
  const tag = cipher ? CIPHER_TAG : PLAIN_TAG
  // 所有操作串行：后发的写一定后落地（加密是异步的，不串行会乱序）
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task)
    tail = result.catch(() => undefined)
    return result
  }
  const guarded = async <T>(task: (target: StorageLike) => Promise<T> | T): Promise<T> => {
    if (!storage) {
      throw new SecureStoreError('unavailable', 'no storage available')
    }
    try {
      return await task(storage)
    } catch (error) {
      throw classifyStorageFault(error)
    }
  }
  const decode = async (key: string, raw: string): Promise<string> => {
    if (!raw.startsWith(tag)) {
      throw new SecureStoreError('corrupt', `stored value for "${key}" has an unknown envelope`)
    }
    const body = raw.slice(tag.length)
    if (!cipher) {
      return body
    }
    try {
      return await cipher.decrypt(body)
    } catch (cause) {
      throw new SecureStoreError('corrupt', `stored value for "${key}" failed to decrypt`, cause)
    }
  }
  return {
    get: async (key) => {
      const name = assertSecureKey(key)
      return enqueue(() =>
        guarded(async (s) => {
          const raw = s.getItem(prefix + name)
          return raw === null ? null : decode(name, raw)
        })
      )
    },
    set: async (key, value) => {
      const name = assertSecureKey(key)
      const text = assertSecureValue(value)
      return enqueue(() =>
        guarded(async (s) => {
          s.setItem(prefix + name, tag + (cipher ? await cipher.encrypt(text) : text))
        })
      )
    },
    remove: async (key) => {
      const name = assertSecureKey(key)
      return enqueue(() => guarded((s) => s.removeItem(prefix + name)))
    },
    keys: async () =>
      enqueue(() =>
        guarded((s) => {
          const names: string[] = []
          for (let i = 0; i < s.length; i += 1) {
            const full = s.key(i)
            if (full !== null && full.length > prefix.length && full.startsWith(prefix)) {
              names.push(full.slice(prefix.length))
            }
          }
          return names
        })
      ),
  }
}
