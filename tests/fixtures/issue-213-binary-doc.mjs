// Synthetic MS-CFB v3 / MS-DOC Word 97, no user content. WordDocument spans 128
// FAT-linked sectors; the selected 1Table uses the mini FAT. The first logical
// piece lives at the end of the file, the second is earlier and is UTF-16LE.
export const DOC_TEXT = 'Synthetic “binary” Word\n汉字 😀\n'
export const makeBinaryDoc = () => {
  const S = 512
  const END = 0xfffffffe
  const FREE = 0xffffffff
  const bytes = new Uint8Array(134 * S)
  const view = new DataView(bytes.buffer)
  const u16 = (at, n) => view.setUint16(at, n, true)
  const u32 = (at, n) => view.setUint32(at, n, true)
  const sector = (n) => (n + 1) * S
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  u16(24, 0x3e); u16(26, 3); u16(28, 0xfffe); u16(30, 9); u16(32, 6)
  u32(44, 2); u32(48, 2); u32(56, 4096); u32(60, 3); u32(64, 1); u32(68, END)
  bytes.fill(0xff, 76, S)
  u32(76, 0); u32(80, 1)
  bytes.fill(0xff, sector(0), sector(2))
  const fat = (id, n) => u32(sector(0) + id * 4, n)
  fat(0, 0xfffffffd); fat(1, 0xfffffffd)
  for (let i = 2; i <= 4; i += 1) fat(i, END)
  for (let i = 5; i < 133; i += 1) fat(i, i === 132 ? END : i + 1)
  bytes.fill(0xff, sector(3), sector(4))
  u32(sector(3), END)
  const dir = (id, { name, type, left = FREE, child = FREE, start, size, color = 1 }) => {
    const at = sector(2) + id * 128
    for (let i = 0; i < name.length; i += 1) u16(at + i * 2, name.charCodeAt(i))
    u16(at + 64, (name.length + 1) * 2)
    bytes[at + 66] = type; bytes[at + 67] = color
    u32(at + 68, left); u32(at + 72, FREE); u32(at + 76, child)
    u32(at + 116, start); u32(at + 120, size)
  }
  dir(0, { name: 'Root Entry', type: 5, child: 1, start: 4, size: 64 })
  dir(1, { name: 'WordDocument', type: 2, left: 2, start: 5, size: 128 * S })
  dir(2, { name: '1Table', type: 2, color: 0, start: 0, size: 33 })
  const word = sector(5)
  const table = sector(4)
  const compressed = Uint8Array.from([...Buffer.from('Synthetic '), 0x93, ...Buffer.from('binary'), 0x94, ...Buffer.from(' Word\r')])
  const wide = '汉字 😀\r'
  u16(word, 0xa5ec); u16(word + 2, 0xc1); u16(word + 6, 0x409)
  u16(word + 10, 0x1200); u16(word + 12, 0xbf)
  const tail = 127 * S
  u32(word + 24, 2048); u32(word + 28, tail + compressed.length)
  u16(word + 32, 14); u16(word + 62, 22); u32(word + 64, 128 * S)
  u32(word + 76, compressed.length + wide.length); u16(word + 152, 0x5d)
  u32(word + 0x1a2, 0); u32(word + 0x1a6, 33)
  bytes.set(compressed, word + tail)
  for (let i = 0; i < wide.length; i += 1) u16(word + 2048 + i * 2, wide.charCodeAt(i))
  bytes[table] = 2
  u32(table + 1, 28); u32(table + 5, 0); u32(table + 9, compressed.length)
  u32(table + 13, compressed.length + wide.length)
  u32(table + 19, 0x40000000 + tail * 2); u32(table + 27, 2048)
  return { bytes, view, word, table, fatAt: sector(0), miniFatAt: sector(3), dirAt: sector(2) }
}
