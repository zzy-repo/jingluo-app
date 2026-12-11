/**
 * `scripts/perf/import-bench` 专用的 **ZIP STORE 写入器**（只写不读）。
 *
 * 为什么基准要自己写 ZIP：旧版鲸落备份是「主归档 `.zip` + 附件包 `.attachments.zip` + 清单
 * `b-*.manifest.json`」三件套，主归档是 STORE（不压缩，`zipWriter.ts:139-140` 的 `ZipPassThrough`、
 * mtime 钉死 1980-01-01）。仓库里写这份字节的 `packages/infrastructure/src/archive/zipWriter.ts`
 * 依赖 fflate，而基准必须能在**没有 node_modules** 的环境里跑（本 worktree 就没有装依赖）。
 *
 * 于是这里只实现「生产读取端（`legacyBackupArchive.ts:readStoreZip`）真的接受的那一种字节」：
 *   · method 0（STORE）、无加密、无 data descriptor、无 extra field、ZIP32；
 *   · 中央目录紧跟数据区，EOCD 里 `directoryOffset + directoryBytes === eocdAt`（读取端硬校验这一条）。
 *
 * 这个文件**不测任何东西**，它只是样本生成器的一部分；它的正确性由 `--self-check` 用生产读取端
 * 反向验证（写出来的归档必须能被 `readLegacyBackupSet` 判成 `state:'valid'`）。
 */

/** CRC32 表（多项式 0xEDB88320），与 ZIP 规范一致。 */
const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
    table[index] = crc >>> 0
  }
  return table
})()

export const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]) & 0xff]
  }
  return (crc ^ 0xffffffff) >>> 0
}

const utf8 = (text) => new TextEncoder().encode(text)

/** 1980-01-01 00:00 的 DOS 时间/日期（导出器把它钉死成这个值，不是「现在」）。 */
const DOS_DATE = 0x0021
const DOS_TIME = 0x0000

/**
 * 写一个 STORE ZIP。`entries` 的顺序就是中央目录与数据区的顺序 —— 生产读取端要求
 * **第一个条目是 `manifest.json`**，所以调用方要负责把这个条目排在最前面。
 *
 * @param {readonly { path: string, bytes: Uint8Array }[]} entries
 * @returns {Uint8Array}
 */
export const writeStoreZip = (entries) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = utf8(entry.path)
    const crc = crc32(entry.bytes)
    const size = entry.bytes.byteLength
    const local = new Uint8Array(30 + name.length)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0, true)
    localView.setUint16(8, 0, true)
    localView.setUint16(10, DOS_TIME, true)
    localView.setUint16(12, DOS_DATE, true)
    localView.setUint32(14, crc, true)
    localView.setUint32(18, size, true)
    localView.setUint32(22, size, true)
    localView.setUint16(26, name.length, true)
    localView.setUint16(28, 0, true)
    local.set(name, 30)

    const central = new Uint8Array(46 + name.length)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, 0, true)
    centralView.setUint16(10, 0, true)
    centralView.setUint16(12, DOS_TIME, true)
    centralView.setUint16(14, DOS_DATE, true)
    centralView.setUint32(16, crc, true)
    centralView.setUint32(20, size, true)
    centralView.setUint32(24, size, true)
    centralView.setUint16(28, name.length, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint16(34, 0, true)
    centralView.setUint16(36, 0, true)
    centralView.setUint32(38, 0, true)
    centralView.setUint32(42, offset, true)
    central.set(name, 46)

    locals.push(local, entry.bytes)
    centrals.push(central)
    offset += local.length + size
  }
  const directoryBytes = centrals.reduce((total, part) => total + part.length, 0)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(4, 0, true)
  eocdView.setUint16(6, 0, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, directoryBytes, true)
  eocdView.setUint32(16, offset, true)
  eocdView.setUint16(20, 0, true)

  const totalBytes = offset + directoryBytes + eocd.length
  const out = new Uint8Array(totalBytes)
  let at = 0
  for (const part of locals) {
    out.set(part, at)
    at += part.length
  }
  for (const part of centrals) {
    out.set(part, at)
    at += part.length
  }
  out.set(eocd, at)
  return out
}