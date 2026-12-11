// [layer: unit | 依赖: 无（内存假文件系统注入 expo-file-system 替身，零设备零网络） | 耗时: <3s]
//
// R2 P0-01：原生文件端口的 `DurableFilePort` 五件套（writeAtomic / renameAtomic / copyStream /
// stat / availableDiskBytes）。补齐之前 `createNativeFilePort()` 只有整份读写，启动入口据此判
// blocked、内容寻址仓不激活、原件继续走兼容窗口内的老 BLOB 列（`file_objects.bytes`）。
//
// 这里钉住的是**行为**，不是「方法存在」：
//   1. `writeAtomic` 中途失败：目标路径保持原内容、临时文件不残留（失败保护不能只是注释）；
//   2. `writeAtomic` 成功：回读字节与写入一致、收据的 sha256 与真 SHA-256（node:crypto）逐字相等；
//   3. `renameAtomic` 跨设备：显式 `unavailable`，**不许**静默退化成「复制 + 删源」；
//   4. `copyStream`：分块（单块不超过 `DEFAULT_COPY_CHUNK_BYTES`）、边写边累计的摘要正确、
//      `onProgress` 单调递增；
//   5. `stat`：缺失返回 `null`（不是抛错），存在给出长度与时间戳；
//   6. `availableDiskBytes`：宿主读不到（没字段 / 取值抛错）必须 `null`，绝不编数字；
//   7. 启动判定：真端口判可用（形状 + 行为探针），普通 `FilePort` 判 blocked 并逐条点名缺什么，
//      「名字齐但元数 0 的 stub」「形状对但行为假的实现」都判不合约 —— 存在不等于具备。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule(
      'export const Paths = { document: "file:///stub-doc", cache: "file:///stub-cache", bundle: "" };' +
        'export class File { constructor(uri) { this.uri = uri } }' +
        'export class Directory { constructor(uri) { this.uri = uri } }'
    ),
  },
})

const native = await loadTsModule('packages/infrastructure/src/filesystem/native.ts')
const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const { FilePortError, normalizeLogicalPath } = await loadTsModule('packages/contracts/src/files.ts')

const DOC = 'file:///doc'
const bytesOf = (text) => new TextEncoder().encode(text)
const textOf = (bytes) => new TextDecoder().decode(bytes)
const sha256Of = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

/** 期待被拒绝：返回错误本身；没拒就是用例失败 */
const errorOf = async (run) => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected rejection, got resolution')
}

/**
 * 内存假文件系统：形状对齐 `expo-file-system` SDK 52+ 的 File / Directory / Paths。
 *
 * 除了「能读能写」，它还要能**按需坏掉**：`faults.write` 模拟写一半失败（I/O 错误）、
 * `faults.move` 模拟跨设备改名（EXDEV）。没有这两个注入点，「失败保护」那几条断言只能证明
 * 代码跑得起来，证明不了目标文件真的没被破坏。
 */
const createMemoryHost = ({ availableDiskSpace } = {}) => {
  const fileMap = new Map()
  const dirSet = new Set()
  const writeLog = []
  const faults = { write: null, move: null }

  class FakeHandle {
    constructor(uri) {
      this.uri = uri
      this.offset = 0
      this.readPos = 0
    }
    readBytes(length) {
      const data = fileMap.get(this.uri)
      if (data === undefined) {
        throw new Error(`ENOENT: no such file or directory, open '${this.uri}'`)
      }
      const piece = data.subarray(this.readPos, this.readPos + length)
      this.readPos += piece.length
      return piece
    }
    writeBytes(piece) {
      const current = fileMap.get(this.uri) ?? new Uint8Array(0)
      const next = new Uint8Array(Math.max(current.length, this.offset + piece.length))
      next.set(current, 0)
      next.set(piece, this.offset)
      fileMap.set(this.uri, next)
      writeLog.push(piece.length)
    }
    close() {}
  }

  class FakeFile {
    constructor(uri) {
      this.uri = uri
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return fileMap.has(this.uri)
    }
    get size() {
      return fileMap.get(this.uri)?.length ?? 0
    }
    get modificationTime() {
      return fileMap.has(this.uri) ? 1_700_000_000_000 : null
    }
    bytes() {
      const data = fileMap.get(this.uri)
      if (data === undefined) {
        throw new Error(`ENOENT: no such file or directory, stat '${this.uri}'`)
      }
      return data
    }
    write(content) {
      const bytes = content instanceof Uint8Array ? content.slice() : bytesOf(String(content))
      const fault = faults.write === null ? null : faults.write(this.uri, bytes)
      if (fault !== null && fault !== undefined) {
        // 半写：先落一部分字节再抛，模拟「写到一半 I/O 失败」
        if (fault.partialBytes > 0) {
          fileMap.set(this.uri, bytes.subarray(0, fault.partialBytes))
        }
        throw fault.error
      }
      fileMap.set(this.uri, bytes)
    }
    open() {
      return new FakeHandle(this.uri)
    }
    delete() {
      fileMap.delete(this.uri)
    }
    async move(destination, options = {}) {
      const toUri = destination.uri
      const error = faults.move === null ? null : faults.move(this.uri, toUri)
      if (error !== null && error !== undefined) {
        throw error
      }
      const data = fileMap.get(this.uri)
      if (data === undefined) {
        throw new Error(`ENOENT: no such file or directory, move '${this.uri}'`)
      }
      if (fileMap.has(toUri) && options.overwrite !== true) {
        throw new Error('DestinationAlreadyExists')
      }
      fileMap.set(toUri, data)
      fileMap.delete(this.uri)
    }
  }

  class FakeDirectory {
    constructor(uri) {
      this.uri = uri
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return dirSet.has(this.uri) || [...fileMap.keys()].some((uri) => uri.startsWith(`${this.uri}/`))
    }
    create() {
      dirSet.add(this.uri)
    }
    list() {
      const prefix = `${this.uri}/`
      const out = []
      const seen = new Set()
      for (const uri of fileMap.keys()) {
        if (!uri.startsWith(prefix)) {
          continue
        }
        const rest = uri.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) {
          out.push(new FakeFile(uri))
          continue
        }
        const dirUri = `${prefix}${rest.slice(0, slash)}`
        if (!seen.has(dirUri)) {
          seen.add(dirUri)
          out.push(new FakeDirectory(dirUri))
        }
      }
      return out
    }
  }

  const Paths = { document: DOC, cache: 'file:///cache' }
  if (availableDiskSpace !== undefined) {
    Object.defineProperty(Paths, 'availableDiskSpace', {
      enumerable: true,
      get: typeof availableDiskSpace === 'function' ? availableDiskSpace : () => availableDiskSpace,
    })
  }

  return {
    module: { File: FakeFile, Directory: FakeDirectory, Paths },
    fileMap,
    writeLog,
    faults,
    seed: (uri, bytes) => {
      fileMap.set(uri, bytes.slice())
    },
    /** 残留的临时文件（`writeAtomic` 失败后必须为空） */
    tempFiles: () => [...fileMap.keys()].filter((uri) => uri.includes('.tmp-')).sort(),
    textAt: (uri) => {
      const data = fileMap.get(uri)
      return data === undefined ? null : textOf(data)
    },
  }
}

const portOf = (host) => native.createNativeFilePort({ module: host.module })

/** 只有整份读写能力的端口（`createNativeFilePort` 补齐**之前**的形状） */
const createPlainPort = () => {
  const files = new Map()
  return {
    async readBytes(rawPath) {
      const p = normalizeLogicalPath(rawPath)
      const bytes = files.get(p)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `file not found: ${p}`)
      }
      return bytes.slice()
    },
    async writeBytes(rawPath, bytes) {
      files.set(normalizeLogicalPath(rawPath), bytes.slice())
    },
    async exists(rawPath) {
      return files.has(normalizeLogicalPath(rawPath))
    },
    async remove(rawPath) {
      files.delete(normalizeLogicalPath(rawPath))
    },
    async list(prefix = '') {
      const norm = prefix === '' ? '' : normalizeLogicalPath(prefix)
      return [...files.keys()]
        .filter((key) => norm === '' || key === norm || key.startsWith(`${norm}/`))
        .sort()
    },
  }
}

test('#293 isolated native workspace writes and reads without changing matching main paths', async () => {
  const host = createMemoryHost()
  host.seed(`${DOC}/objects/a.bin`, bytesOf('original'))
  const options = { module: host.module, workspaceDirectory: 'jingluo-recovery-v1' }
  assert.equal(await native.createNativeFilePort(options).stat('objects/a.bin'), null)
  await native.createNativeFilePort(options).writeAtomic('objects/a.bin', bytesOf('recovery'))
  assert.equal(host.textAt(`${DOC}/objects/a.bin`), 'original')
  assert.equal(host.textAt(`${DOC}/jingluo-recovery-v1/objects/a.bin`), 'recovery')
  assert.equal(await native.createNativeFilePort(options).stat('objects/a.bin') !== null, true)
  assert.throws(() => native.createNativeFilePort({ ...options, workspaceDirectory: '../main' }), TypeError)
})

// ───────────────────────── ① writeAtomic 失败保护 ─────────────────────────

test('R2dur ①：writeAtomic 中途失败 → 目标保持原内容、临时文件不残留', async () => {
  const host = createMemoryHost()
  host.seed(`${DOC}/objects/s1/a.bin`, bytesOf('old-content'))
  const port = portOf(host)
  host.faults.write = (uri) =>
    uri.includes('.tmp-') ? { partialBytes: 4, error: new Error('EIO: i/o error') } : null

  const error = await errorOf(() => port.writeAtomic('objects/s1/a.bin', bytesOf('new-content-much-longer')))
  assert.equal(error instanceof FilePortError, true, '底层异常必须归到 FilePortError')
  assert.equal(error.kind, 'unavailable', `I/O 失败归 unavailable，实际 ${error.kind}`)
  assert.equal(host.textAt(`${DOC}/objects/s1/a.bin`), 'old-content', '目标文件必须保持原内容（不许半写）')
  assert.deepEqual(host.tempFiles(), [], '失败后不许留下临时文件')
})

test('R2dur ①b：writeAtomic 在发布那一步失败（跨设备 move）→ 目标仍是原内容、无残留', async () => {
  const host = createMemoryHost()
  host.seed(`${DOC}/objects/s1/a.bin`, bytesOf('old-content'))
  const port = portOf(host)
  host.faults.move = () => new Error('EXDEV: Invalid cross-device link')

  const error = await errorOf(() => port.writeAtomic('objects/s1/a.bin', bytesOf('new-bytes')))
  assert.equal(error.kind, 'unavailable')
  assert.equal(host.textAt(`${DOC}/objects/s1/a.bin`), 'old-content', '发布失败不能动到目标原文件')
  assert.deepEqual(host.tempFiles(), [], '发布失败后临时文件也要清掉')
})

// ───────────────────────── ② writeAtomic 成功收据 ─────────────────────────

test('R2dur ②：writeAtomic 成功 → 回读字节一致、收据 sha256/长度与内容匹配', async () => {
  const host = createMemoryHost()
  host.seed(`${DOC}/objects/s1/a.bin`, bytesOf('要被整体替换掉的旧内容'))
  const port = portOf(host)
  const payload = bytesOf('content-addressed-object-payload')

  const receipt = await port.writeAtomic('objects/s1/a.bin', payload)

  assert.equal(receipt.path, 'objects/s1/a.bin', '收据给的是逻辑路径（不是 uri）')
  assert.equal(receipt.byteLength, payload.byteLength)
  assert.equal(receipt.sha256, sha256Of(payload), '收据 sha256 必须等于真 SHA-256')
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(await port.readBytes('objects/s1/a.bin'), payload, '回读必须与写入逐字节一致')
  assert.deepEqual(host.tempFiles(), [], '成功路径也不许留临时文件')

  // 反向对照：写入的字节换了，收据必须跟着换（不是常量、不是长度凑数）
  const other = payload.slice()
  other[0] = payload[0] === 0x41 ? 0x42 : 0x41
  assert.equal(other.byteLength, payload.byteLength, '构造等长不同内容')
  assert.notDeepEqual(other, payload)
  const second = await port.writeAtomic('objects/s1/a.bin', other)
  assert.notEqual(second.sha256, receipt.sha256, '等长不同内容的摘要必须不同（长度不是身份）')
})

// ───────────────────────── ③ renameAtomic 跨设备 ─────────────────────────

test('R2dur ③：renameAtomic 跨设备 → 显式 unavailable（不静默复制）', async () => {
  const host = createMemoryHost()
  const payload = bytesOf('object-bytes')
  host.seed(`${DOC}/objects/s1/a.bin`, payload)
  const port = portOf(host)
  host.faults.move = () => new Error('EXDEV: cross-device link not permitted')

  const error = await errorOf(() => port.renameAtomic('objects/s1/a.bin', 'objects/s2/b.bin'))
  assert.equal(error instanceof FilePortError, true)
  assert.equal(error.kind, 'unavailable', `跨设备必须是 unavailable，实际 ${error.kind}`)
  assert.match(error.message, /cross-device/i, '错误信息必须说清楚是跨设备改名不支持')
  assert.equal(await port.exists('objects/s1/a.bin'), true, '源必须还在（没有偷偷搬走 / 删掉）')
  assert.equal(await port.exists('objects/s2/b.bin'), false, '目标不许出现（不许退化成复制）')
})

test('R2dur ③b：renameAtomic 正常路径 → 源消失、目标内容一致', async () => {
  const host = createMemoryHost()
  const payload = bytesOf('object-bytes')
  host.seed(`${DOC}/objects/s1/a.bin`, payload)
  const port = portOf(host)

  await port.renameAtomic('objects/s1/a.bin', 'objects/s2/b.bin')
  assert.equal(await port.exists('objects/s1/a.bin'), false)
  assert.deepEqual(await port.readBytes('objects/s2/b.bin'), payload)

  const missing = await errorOf(() => port.renameAtomic('objects/s2/none.bin', 'objects/s2/c.bin'))
  assert.equal(missing.kind, 'not_found', '源不存在是 not_found，不是静默成功')
})

// ───────────────────────── ④ copyStream 分块 + 哈希 + 进度 ────────────────

test('R2dur ④：copyStream 分块复制、哈希正确、onProgress 单调递增', async () => {
  const chunkBytes = native.DEFAULT_COPY_CHUNK_BYTES
  const payload = Uint8Array.from({ length: chunkBytes * 2 + 13 }, (_, index) => (index * 31) % 251)
  const host = createMemoryHost()
  host.seed(`${DOC}/objects/s1/big.bin`, payload)
  const port = portOf(host)
  const progress = []

  const result = await port.copyStream('objects/s1/big.bin', 'objects/s2/copy.bin', (written) => {
    progress.push(written)
  })

  assert.equal(result.byteLength, payload.byteLength)
  assert.equal(result.sha256, sha256Of(payload), '边写边累计的摘要必须等于真 SHA-256')
  assert.equal(sha256Of(await port.readBytes('objects/s2/copy.bin')), result.sha256, '目标文件内容必须一致')

  assert.equal(host.writeLog.length, Math.ceil(payload.byteLength / chunkBytes), '必须按块写，不是一次性整份')
  assert.ok(
    Math.max(...host.writeLog) <= chunkBytes,
    `单块不得超过 DEFAULT_COPY_CHUNK_BYTES（${chunkBytes}），实际 ${Math.max(...host.writeLog)}`
  )

  assert.ok(progress.length >= 2, '进度回调至少要被调用两次（多块）')
  for (let index = 1; index < progress.length; index += 1) {
    assert.ok(progress[index] > progress[index - 1], `onProgress 必须单调递增：${progress.join(',')}`)
  }
  assert.equal(progress.at(-1), payload.byteLength, '最后一条进度 = 总字节数')

  const missing = await errorOf(() => port.copyStream('objects/s1/none.bin', 'objects/s2/x.bin'))
  assert.equal(missing.kind, 'not_found')
})

// ───────────────────────── ⑤ stat ────────────────────────────────────────

test('R2dur ⑤：stat 缺失返回 null（不抛错），存在给出长度与时间戳', async () => {
  const host = createMemoryHost()
  const port = portOf(host)

  assert.equal(await port.stat('objects/s1/none.bin'), null, '缺失必须是 null，不是抛错、也不是编一个长度')
  assert.equal(await port.stat('objects'), null, '目录 / 前缀没有对应文件时同样是 null')

  const payload = bytesOf('1234567')
  await port.writeAtomic('objects/s1/a.bin', payload)
  const stat = await port.stat('objects/s1/a.bin')
  assert.notEqual(stat, null)
  assert.equal(stat.byteLength, payload.byteLength)
  assert.equal(typeof stat.mtimeMs, 'number')
  assert.ok(Number.isFinite(stat.mtimeMs), 'mtimeMs 必须是有限数字')

  const invalid = await errorOf(() => port.stat('../escape'))
  assert.equal(invalid.kind, 'invalid_path', '逻辑路径穿越必须是 invalid_path')
})

// ───────────────────────── ⑥ availableDiskBytes ─────────────────────────

test('R2dur ⑥：availableDiskBytes 取不到返回 null（绝不编数字）', async () => {
  // 宿主没有这个字段（老 SDK / Web 壳）
  const noField = portOf(createMemoryHost())
  assert.equal(await noField.availableDiskBytes(), null, '没有字段就必须是 null')

  // 有字段但取值抛错
  const throwing = portOf(
    createMemoryHost({
      availableDiskSpace: () => {
        throw new Error('not implemented on this platform')
      },
    })
  )
  assert.equal(await throwing.availableDiskBytes(), null, '取值抛错必须落到 null，不是抛给上层')

  // 宿主明确给了数字：如实转达（不缩放、不取整、不替换成 0）
  const known = portOf(createMemoryHost({ availableDiskSpace: 12_345_678 }))
  assert.equal(await known.availableDiskBytes(), 12_345_678)

  // 模块整个缺失：能力不可用，同样是 null（DataProtection 屏据此显示「未知」）
  const absent = native.createNativeFilePort({ module: null })
  assert.equal(await absent.availableDiskBytes(), null)
})

// ───────────────────────── ⑦ 启动判定：不放水 ────────────────────────────

test('R2dur ⑦：启动判定按能力核验 —— 真端口可用，普通端口/名字齐的 stub/行为假的实现都 blocked', async () => {
  const host = createMemoryHost()
  const real = portOf(host)

  // ① 补好之后的真端口：十个方法都在，形状核验通过
  const shape = bootPorts.resolveBootDurableFiles(real)
  assert.equal(shape.status, 'wired', shape.reason)
  assert.equal(shape.missing.length, 0)
  assert.equal(shape.nonConforming.length, 0)
  assert.equal(shape.evidence, 'structural', '没跑探针时只许自称形状证据')
  assert.equal(shape.port, real, '必须交出同一个实例（不包一层）')

  // ② 行为探针真的跑一遍：写入 → 回读 → stat → 复制 → 改名 → 清理
  const probe = await bootPorts.probeDurableFiles(real)
  assert.equal(probe.conforming, true, probe.reason)
  assert.deepEqual(probe.checked, [
    'writeAtomic',
    'readBytes',
    'stat',
    'copyStream',
    'renameAtomic',
    'availableDiskBytes',
  ])
  assert.deepEqual(host.tempFiles(), [], '探针跑完必须自己清理干净')
  assert.deepEqual(await real.list('staging/durable-probe'), [], '探针不许在 staging 留垃圾')

  const wired = bootPorts.createBootPorts({ files: real, durableProbe: probe })
  const durableDecision = wired.decisions.find((entry) => entry.port === 'durableFiles')
  assert.equal(durableDecision.status, 'wired')
  assert.equal(durableDecision.injected, true)
  assert.equal(wired.hostInputs.durableFiles, real)
  assert.match(durableDecision.reason, /行为探针/)

  // ③ 只有整份读写的端口：明确 blocked，并逐条点名缺什么
  const plain = createPlainPort()
  const blocked = bootPorts.resolveBootDurableFiles(plain)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.missing.includes('writeAtomic'), true)
  assert.equal(blocked.missing.includes('stat'), true)
  assert.match(blocked.reason, /writeAtomic/)
  assert.equal(bootPorts.createBootPorts({ files: plain }).hostInputs.durableFiles, undefined)

  // ④ 十个名字都在，但五个原子方法全是 `() => {}`（元数 0）：名字齐 ≠ 能力齐
  const stub = {
    ...plain,
    writeAtomic: () => {},
    renameAtomic: () => {},
    copyStream: () => {},
    stat: () => {},
    availableDiskBytes: () => {},
  }
  const stubShape = bootPorts.resolveBootDurableFiles(stub)
  assert.equal(stubShape.status, 'blocked', '元数 0 的 stub 不许判可用')
  assert.equal(stubShape.missing.length, 0, '它确实有这五个名字')
  assert.ok(stubShape.nonConforming.length >= 4, `形状不符必须点名，实际 ${stubShape.nonConforming.join('；')}`)
  assert.match(stubShape.reason, /形状与契约不符/)

  // ⑤ 别名伪造：`writeAtomic` 直接指向 `writeBytes`（拿整份写冒充原子写）
  const aliased = { ...plain, writeAtomic: plain.writeBytes, renameAtomic: () => {}, copyStream: () => {}, stat: () => {}, availableDiskBytes: async () => null }
  const aliasedShape = bootPorts.resolveBootDurableFiles(aliased)
  assert.equal(aliasedShape.status, 'blocked')
  assert.equal(
    aliasedShape.nonConforming.some((fault) => fault.includes('与 writeBytes 是同一个函数')),
    true,
    `别名必须被点名，实际 ${aliasedShape.nonConforming.join('；')}`
  )

  // ⑥ 形状对、行为假的实现：只有行为探针能抓住 —— 并且带证据时判定真的变成 blocked
  const liar = {
    ...plain,
    // 签名与契约**完全一致**（元数 2/2/2/1/0），所以形状核验放它过去 —— 只有行为能揭穿
    writeAtomic: async (targetPath, bytes) => undefined,
    renameAtomic: async (fromPath, toPath) => {},
    copyStream: async (fromPath, toPath, onProgress) => ({ byteLength: 0, sha256: 'not-a-digest' }),
    stat: async (path) => null,
    availableDiskBytes: async () => null,
  }
  assert.equal(bootPorts.resolveBootDurableFiles(liar).status, 'wired', '形状这一层抓不住它（这正是要看行为的原因）')
  const liarProbe = await bootPorts.probeDurableFiles(liar)
  assert.equal(liarProbe.conforming, false, '行为探针必须判它不合约')
  const liarResolved = bootPorts.resolveBootDurableFiles(liar, { probe: liarProbe })
  assert.equal(liarResolved.status, 'blocked')
  assert.equal(liarResolved.evidence, 'behavioral')
  assert.equal(bootPorts.createBootPorts({ files: liar, durableProbe: liarProbe }).hostInputs.durableFiles, undefined)
})
