// 只写 **STORE（不压缩）** 的 ZIP 写入器 —— 本套件造旧版备份归档用的。
//
// 为什么自己搓而不是引一个压缩库：
//   1. 被测读取器只认旧壳导出器产出的 STORE 包（`legacyBackupArchive.ts` 文件头「条目写的是
//      ZIP STORE（不压缩）」），而 `tests/unit/c-line-legacy-backup-archive.test.mjs` 已证明
//      「method≠0 要另判」。用通用压缩库反而测不出这个区别；
//   2. 本包的可写范围不允许新增依赖，本机 worktree 里也没有 `node_modules`
//      （`tests/unit/legacy-backup-import-226.test.mjs` 依赖 `fflate`，在本 worktree 里直接
//      ERR_MODULE_NOT_FOUND）。零依赖 = 这套护栏在任何一台机器上都能跑。
//
// 实现照 `apps/mobile/src/shell/adapters/legacyBackupArchive.ts` 读取端的事实：
// 本地头 / 中央目录 / EOCD，字段宽度全部按 ZIP 规范，mtime 钉成 1980-01-01（与旧壳一致）。

const encoder = new TextEncoder()

/** 文件名 / 内容统一转字节。`bytes` 原样用，`string` 按 UTF-8 编。 */
export const bytesOf = (value) => (typeof value === 'string' ? encoder.encode(value) : value)
export const jsonOf = (value) => encoder.encode(JSON.stringify(value))

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    table[index] = crc >>> 0
  }
  return table
})()

export const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  }
  return (crc ^ 0xffffffff) >>> 0
}

const concat = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/**
 * `entries` = `[{ path, bytes|string }]`，**顺序即条目顺序**（读取器会判「第一个条目必须是
 * manifest.json」）。`method` 用来伪造「压缩方式不对」的包（用例 06 用）。
 */
export const storeZip = (entries, { method = 0 } = {}) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path)
    const data = bytesOf(entry.bytes)
    const crc = crc32(data)
    const local = new Uint8Array(30)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0, true)
    localView.setUint16(8, method, true)
    localView.setUint16(10, 0, true)
    localView.setUint16(12, 0x0021, true) // 1980-01-01，与旧壳 zipWriter 的 mtime 一致
    localView.setUint32(14, crc, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, nameBytes.length, true)
    localView.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, 0, true)
    centralView.setUint16(10, method, true)
    centralView.setUint16(12, 0, true)
    centralView.setUint16(14, 0x0021, true)
    centralView.setUint32(16, crc, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, nameBytes.length, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint16(34, 0, true)
    centralView.setUint16(36, 0, true)
    centralView.setUint32(38, 0, true)
    centralView.setUint32(42, offset, true)

    const localChunk = concat([local, nameBytes, data])
    locals.push(localChunk)
    centrals.push(concat([central, nameBytes]))
    offset += localChunk.length
  }
  const directory = concat(centrals)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(4, 0, true)
  eocdView.setUint16(6, 0, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, directory.length, true)
  eocdView.setUint32(16, offset, true)
  eocdView.setUint16(20, 0, true)
  return concat([...locals, directory, eocd])
}