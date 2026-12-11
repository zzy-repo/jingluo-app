/**
 * 内存版 `DurableFilePort` —— 内容寻址仓（p2a-content-store）与附件原件迁移
 * （fixB-file-objects-v2）两条用例共用的**同一套**替身。
 *
 * 为什么抽出来：两份工厂曾经逐字相同 21 行多（check:test-duplication R1），而它们的语义本来就是同一件事：
 *   · **每次写入都记账**（`writes.atomic` / `plain` / `bytes`）—— 「去重命中不重复写字节」才是真断言，
 *     而不是看返回值的自我确认；
 *   · `tamper()` 直接改字节、`faults.corruptAtomic` 让原子写故意写坏（长度不变、内容变）——
 *     「回读重算哈希」「去重命中也要重算」才证伪得动；
 *   · 未命中一律抛契约里的 `FilePortError('not_found')`（`content-store` 用 `instanceof` + `kind` 判定，
 *     换个错误类就不是同一条判据）。
 *
 * `faults` 常驻但默认关闭：只需要「记账」的用例不碰它，行为与原来的同名工厂逐字等价。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { FilePortError } from '../../packages/contracts/src/files.ts'

const sha256Hex = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

export const createMemoryDurablePort = () => {
  const files = new Map()
  const writes = { atomic: 0, plain: 0, bytes: 0 }
  const faults = { corruptAtomic: false }

  const port = {
    async readBytes(path) {
      const value = files.get(path)
      if (value === undefined) {
        throw new FilePortError('not_found', `no such file: ${path}`)
      }
      return value.slice()
    },
    async writeBytes(path, bytes) {
      files.set(path, bytes.slice())
      writes.plain += 1
      writes.bytes += bytes.byteLength
    },
    async exists(path) {
      return files.has(path)
    },
    async remove(path) {
      files.delete(path)
    },
    async list(prefix = '') {
      return [...files.keys()]
        .filter((key) => prefix === '' || key.startsWith(`${prefix}/`))
        .sort()
    },
    async writeAtomic(targetPath, bytes) {
      const stored = bytes.slice()
      if (faults.corruptAtomic && stored.byteLength > 0) {
        stored[0] = stored[0] ^ 0xff
      }
      files.set(targetPath, stored)
      writes.atomic += 1
      writes.bytes += stored.byteLength
      return { path: targetPath, byteLength: stored.byteLength, sha256: sha256Hex(bytes) }
    },
    async renameAtomic(fromPath, toPath) {
      const value = files.get(fromPath)
      if (value === undefined) throw new Error(`no such file: ${fromPath}`)
      files.set(toPath, value)
      files.delete(fromPath)
    },
    async copyStream(fromPath, toPath) {
      const value = await port.readBytes(fromPath)
      files.set(toPath, value)
      writes.atomic += 1
      writes.bytes += value.byteLength
      return { byteLength: value.byteLength, sha256: sha256Hex(value) }
    },
    async stat(path) {
      const value = files.get(path)
      return value === undefined ? null : { byteLength: value.byteLength, mtimeMs: 0 }
    },
    async availableDiskBytes() {
      return null
    },
  }

  return {
    port,
    writes,
    faults,
    files,
    /** 直接改字节（模拟磁盘损坏 / 位翻转） */
    tamper(path, mutate) {
      const value = files.get(path)
      assert.ok(value instanceof Uint8Array, `tamper 目标不存在：${path}`)
      const copy = value.slice()
      mutate(copy)
      files.set(path, copy)
    },
    keysUnder: (prefix) => [...files.keys()].filter((key) => key.startsWith(`${prefix}/`)),
  }
}
