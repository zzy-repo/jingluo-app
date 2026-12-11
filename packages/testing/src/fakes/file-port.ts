/**
 * 内存版 `FilePort` 测试替身 —— **全仓唯一允许放测试替身的地方**（包 `@jingluo/testing`）。
 *
 * 为什么在这个包而不是 `src/services/platform/`（方案病灶 4）：测试替身与生产代码同目录时，
 * 生产入口 `import` 一下就把它带进产物里（内存版 FilePort 会让「文件真的落盘了吗」这件事
 * 永远看不出问题）。搬进本包后，`MONO-NO-FAKE-IN-PROD` 门禁把「生产代码引用替身」变成硬错误，
 * 而 `src/services/platform/filePortFake.ts` 只剩一行过渡门面，Phase 5 删除。
 *
 * 依赖口径：只依赖 `@jingluo/contracts/files`（契约真源），不依赖 `apps/**`、`packages/core`、
 * `packages/infrastructure` —— 替身不能把实现拖进测试进程，否则「测的是替身还是实现」又说不清。
 *
 * 用法（单测里）：
 *   import { createFakeFilePort, createMemoryByteStore } from '@jingluo/testing/fakes/file-port'
 */
import {
  FilePortError,
  assertBytes,
  isUnderPrefix,
  normalizeLogicalPath,
  type ByteStore,
  type FilePort,
  type FilePortErrorKind,
} from '@jingluo/contracts/files'

export type { ByteStore } from '@jingluo/contracts/files'

export interface FakeFilePort extends FilePort {
  /** 把某个文件标成损坏：之后 readBytes 报 corrupt，直到被写入/删除 */
  corrupt(path: string): void
  /** 注入故障：之后所有操作报该 kind（unavailable / denied）；传 null 恢复 */
  failWith(kind: 'unavailable' | 'denied' | null): void
}

/** 内存 fake：行为符合 FilePort 合同，供上层单测使用。 */
export const createFakeFilePort = (): FakeFilePort => {
  const files = new Map<string, Uint8Array>()
  const corrupted = new Set<string>()
  let fault: FilePortErrorKind | null = null
  const check = () => {
    if (fault) {
      throw new FilePortError(fault, `fake file port fault: ${fault}`)
    }
  }
  return {
    readBytes: async (path) => {
      const name = normalizeLogicalPath(path)
      check()
      const found = files.get(name)
      if (!found) {
        throw new FilePortError('not_found', `no such file: ${name}`)
      }
      if (corrupted.has(name)) {
        throw new FilePortError('corrupt', `file is corrupt: ${name}`)
      }
      return found.slice()
    },
    writeBytes: async (path, bytes) => {
      const name = normalizeLogicalPath(path)
      const copy = assertBytes(bytes).slice()
      check()
      corrupted.delete(name)
      files.set(name, copy)
    },
    exists: async (path) => (check(), files.has(normalizeLogicalPath(path))),
    remove: async (path) => {
      const name = normalizeLogicalPath(path)
      check()
      corrupted.delete(name)
      files.delete(name)
    },
    list: async (prefix) => {
      const dir = prefix === undefined || prefix === '' ? '' : normalizeLogicalPath(prefix)
      check()
      return [...files.keys()].filter((key) => isUnderPrefix(key, dir)).sort()
    },
    corrupt: (path) => void corrupted.add(path),
    failWith: (kind) => void (fault = kind),
  }
}

export interface MemoryByteStore extends ByteStore {
  /** 直接访问底层 Map（测试用：塞入损坏值） */
  readonly raw: Map<string, unknown>
  /** 注入后端故障：之后每次调用抛出该名字的 Error（如 SecurityError）；null 恢复 */
  failWith(errorName: string | null): void
}

/** 内存字节库：给 Web 版 FilePort 适配器用的最简后端（非持久）。 */
export const createMemoryByteStore = (): MemoryByteStore => {
  const raw = new Map<string, unknown>()
  let faultName: string | null = null
  const guard = () => {
    if (faultName) {
      throw Object.assign(new Error('memory byte store fault'), { name: faultName })
    }
  }
  return {
    raw,
    get: async (path) => (guard(), raw.get(path)),
    put: async (path, bytes) => (guard(), void raw.set(path, bytes)),
    delete: async (path) => (guard(), void raw.delete(path)),
    keys: async () => (guard(), [...raw.keys()]),
    has: async (path) => (guard(), raw.has(path)),
    failWith: (errorName) => void (faultName = errorName),
  }
}
