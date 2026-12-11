// MS-CFB: bounded, read-only stream access for the binary Word parser.
// All allocations are bounded by the caller's byte budget and the actual container size.
const FREE = 0xffffffff
const END = 0xfffffffe
const FAT = 0xfffffffd
const DIF = 0xfffffffc
const MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

export function openDocCompound(bytes: Uint8Array, reject: (reason: string) => never) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (at: number) => view.getUint16(at, true)
  const u32 = (at: number) => view.getUint32(at, true)
  if (bytes.length < 512 || !MAGIC.every((value, i) => bytes[i] === value)) reject('cfb-signature')
  const version = u16(26)
  const shift = u16(30)
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12)) ||
      u16(28) !== 0xfffe || u16(32) !== 6 || u32(56) !== 4096) reject('cfb-header')
  const sectorSize = 1 << shift
  const sectorCount = bytes.length / sectorSize - 1
  if (!Number.isInteger(sectorCount) || sectorCount < 1) reject('cfb-size')
  const words = sectorSize / 4
  const owned = new Uint8Array(sectorCount)
  const claim = (id: number) => {
    if (id >= sectorCount || owned[id] !== 0) reject('cfb-sector-allocation')
    owned[id] = 1
    return (id + 1) * sectorSize
  }
  const fatCount = u32(44)
  const difCount = u32(72)
  if (fatCount < Math.ceil(sectorCount / words) || fatCount > sectorCount ||
      difCount !== Math.max(0, Math.ceil((fatCount - 109) / (words - 1))) ||
      fatCount + difCount > sectorCount) reject('cfb-fat-count')
  const fatIds: number[] = []
  const difIds: number[] = []
  const collectFat = (id: number) => {
    if (fatIds.length < fatCount) {
      claim(id)
      fatIds.push(id)
    } else if (id !== FREE) reject('cfb-difat-padding')
  }
  for (let at = 76; at < 512; at += 4) collectFat(u32(at))
  let dif = u32(68)
  for (let i = 0; i < difCount; i += 1) {
    const at = claim(dif)
    difIds.push(dif)
    for (let j = 0; j < words - 1; j += 1) collectFat(u32(at + j * 4))
    dif = u32(at + sectorSize - 4)
  }
  if (dif !== END || fatIds.length !== fatCount) reject('cfb-difat-chain')
  const fatNext = (id: number) => u32((fatIds[Math.floor(id / words)] + 1) * sectorSize + (id % words) * 4)
  for (const id of fatIds) if (fatNext(id) !== FAT) reject('cfb-fat-marker')
  for (const id of difIds) if (fatNext(id) !== DIF) reject('cfb-difat-marker')

  const chain = (start: number, count: number | undefined) => {
    if (count !== undefined && count > sectorCount) reject('cfb-chain-length')
    const offsets: number[] = []
    let id = start
    while (id !== END) {
      if (offsets.length === count) reject('cfb-chain-length')
      offsets.push(claim(id))
      id = fatNext(id)
    }
    if (count !== undefined && offsets.length !== count) reject('cfb-chain-length')
    return offsets
  }
  const dirCount = u32(40)
  if (version === 3 && dirCount !== 0) reject('cfb-directory-count')
  const dir = chain(u32(48), version === 4 ? dirCount : undefined)
  if (dir.length === 0) reject('cfb-directory-empty')
  const maxEntries = dir.length * (sectorSize / 128)
  const entry = (id: number) => {
    if (id >= maxEntries) reject('cfb-directory-id')
    return dir[Math.floor(id / (sectorSize / 128))] + ((id * 128) % sectorSize)
  }
  const nameAt = (at: number) => {
    const len = u16(at + 64)
    if (len < 4 || len > 64 || len % 2 !== 0 || u16(at + len - 2) !== 0) reject('cfb-directory-name')
    let name = ''
    for (let i = 0; i < len - 2; i += 2) {
      const ch = u16(at + i)
      if (ch === 0) reject('cfb-directory-name')
      name += String.fromCharCode(ch)
    }
    return name.toUpperCase()
  }
  const streamSize = (at: number) => {
    const size = u32(at + 120)
    if ((version === 4 && u32(at + 124) !== 0) || size > bytes.length) reject('cfb-stream-size')
    return size
  }
  const root = entry(0)
  if (bytes[root + 66] !== 5 || nameAt(root) !== 'ROOT ENTRY' ||
      u32(root + 68) !== FREE || u32(root + 72) !== FREE) reject('cfb-root')
  const miniSize = streamSize(root)
  const miniRoot = chain(u32(root + 116), Math.ceil(miniSize / sectorSize))
  const miniFat = chain(u32(60), u32(64))
  if (miniSize % 64 !== 0 || miniSize / 64 > miniFat.length * words) reject('cfb-mini-size')
  const miniOwned = new Uint8Array(miniSize / 64)
  const miniChain = (start: number, size: number) => {
    const offsets: number[] = []
    let id = start
    for (let i = 0; i < Math.ceil(size / 64); i += 1) {
      if (id >= miniOwned.length || miniOwned[id] !== 0) reject('cfb-mini-allocation')
      miniOwned[id] = 1
      offsets.push(miniRoot[Math.floor(id * 64 / sectorSize)] + ((id * 64) % sectorSize))
      id = u32(miniFat[Math.floor(id / words)] + (id % words) * 4)
    }
    if (id !== END) reject('cfb-mini-chain')
    return offsets
  }

  // Walk the directory from the actual root: an orphan entry or a same-named
  // stream inside an embedded object is not the document's stream.
  const visited = new Uint8Array(maxEntries)
  visited[0] = 1
  const streams = new Map<string, { size: number; offsets: number[]; unit: number }>()
  const wanted = new Set(['WORDDOCUMENT', '0TABLE', '1TABLE', 'ENCRYPTIONINFO', 'ENCRYPTEDPACKAGE'])
  const pending: Array<{ id: number; top: boolean }> = []
  const push = (id: number, top: boolean) => {
    if (id === FREE) return
    if (id >= maxEntries || visited[id] !== 0) reject('cfb-directory-tree')
    visited[id] = 1
    pending.push({ id, top })
  }
  push(u32(root + 76), true)
  const topNames = new Set<string>()
  while (pending.length > 0) {
    const next = pending.pop()
    if (next === undefined) break
    const { id, top } = next
    const at = entry(id)
    const name = nameAt(at)
    const type = bytes[at + 66]
    const child = u32(at + 76)
    if (top) {
      if (topNames.has(name)) reject('cfb-directory-duplicate')
      topNames.add(name)
    }
    push(u32(at + 68), top)
    push(u32(at + 72), top)
    if (type === 1) {
      push(child, false)
      continue
    }
    if (type !== 2 || child !== FREE) reject('cfb-directory-type')
    const size = streamSize(at)
    const start = u32(at + 116)
    const unit = size < 4096 ? 64 : sectorSize
    const offsets = size < 4096 ? miniChain(start, size) : chain(start, Math.ceil(size / sectorSize))
    if (top && wanted.has(name)) streams.set(name, { size, offsets, unit })
  }
  for (let id = 1; id < maxEntries; id += 1) {
    if (visited[id] === 0 && bytes[entry(id) + 66] !== 0) reject('cfb-directory-orphan')
  }
  for (let id = 0; id < sectorCount; id += 1) {
    if (owned[id] === 0 && fatNext(id) !== FREE) reject('cfb-sector-orphan')
  }
  return {
    has: (name: string) => streams.has(name.toUpperCase()),
    read(name: string): Uint8Array {
      const stream = streams.get(name.toUpperCase()) ?? reject('cfb-stream-missing')
      const result = new Uint8Array(stream.size)
      stream.offsets.forEach((offset, i) => {
        const at = i * stream.unit
        result.set(bytes.subarray(offset, offset + Math.min(stream.unit, result.length - at)), at)
      })
      return result
    },
  }
}
