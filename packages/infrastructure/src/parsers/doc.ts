import {
  assertWithinParserLimits,
  fileExtensionOf,
  parserFail,
  type ParserPort,
} from '@jingluo/contracts/attachments'
import { DEFAULT_PARSER_LIMITS } from '@jingluo/contracts/limits'
import { openDocCompound } from './docCompound.js'

const FIB_LAYOUT = new Map([
  [0xc1, [0x5d, 0]], [0xd9, [0x6c, 2]], [0x101, [0x88, 2]],
  [0x10c, [0xa4, 2]], [0x112, [0xb7, 5]],
])
// MS-DOC §2.9.73: unlike Windows-1252, some bytes (e.g. 0x80) map to themselves.
const COMPRESSED = [
  0x80, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x8e, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x9e, 0x178,
]
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

// No DOM, Node, decoding APIs, macros, embedded objects, or external references.
// Only the main story's text is emitted; drawing/formatting data are not interpreted.
export const docParser: ParserPort = {
  parserId: 'doc',
  parserVersion: 'doc@1',
  accepts: ({ name, mimeType }) => fileExtensionOf(name) === 'doc' || mimeType.toLowerCase() === 'application/msword',
  parse: async ({ bytes, name }, limits = DEFAULT_PARSER_LIMITS) => {
    // A caller may lower the default budgets, but not widen this parser's hard bounds.
    const bounded = {
      maxBytes: Math.min(limits.maxBytes, DEFAULT_PARSER_LIMITS.maxBytes),
      maxChars: Math.min(limits.maxChars, DEFAULT_PARSER_LIMITS.maxChars),
    }
    const budget = (chars: number) => assertWithinParserLimits({ name, byteLength: bytes.length, chars }, bounded)
    const reject = (reason: string): never => parserFail('corrupt', { name, reason })
    const encrypted = (): never => parserFail('encrypted', { name })
    budget(0)
    const compound = openDocCompound(bytes, reject)
    if (!compound.has('WordDocument') && compound.has('EncryptionInfo') && compound.has('EncryptedPackage')) encrypted()
    const word = compound.read('WordDocument')
    const fib = viewOf(word)
    const w16 = (at: number) => fib.getUint16(at, true)
    const w32 = (at: number) => fib.getUint32(at, true)
    if (word.length < 32 || w16(0) !== 0xa5ec) reject('doc-fib-signature')
    const flags = w16(10)
    if ((flags & 0x0100) !== 0) encrypted() // Includes XOR obfuscation (fObfuscated).
    if (w16(2) < 0xc1) parserFail('unsupported', { name, reason: 'doc-version' })
    if (word.length < 154 || w16(32) !== 14 || w16(62) !== 22) reject('doc-fib-layout')
    const fibEnd = 154 + w16(152) * 8
    const used = w32(64) // cbMac: meaningful bytes in WordDocument, excluding padding
    if (used > word.length || fibEnd + 2 > used) reject('doc-fib-size')
    const additional = w16(fibEnd)
    const fibTextMin = fibEnd + 2 + additional * 2
    if (fibTextMin > used) reject('doc-fib-version-size')
    const version = additional === 0 ? w16(2) : w16(fibEnd + 2)
    const layout = FIB_LAYOUT.get(version) ?? parserFail('unsupported', { name, reason: 'doc-version' })
    if (w16(152) !== layout[0] || additional !== layout[1]) reject('doc-fib-version-layout')

    const ccpText = w32(76)
    const extra = [80, 84, 92, 96, 100, 104].reduce((sum, at) => sum + w32(at), 0)
    const total = ccpText + (extra === 0 ? 0 : extra + 1)
    if (total > 0x7fffffff || total > used) reject('doc-story-size')
    budget(ccpText) // UTF-16 units, before allocating or decoding anything from the piece table
    const table = compound.read((flags & 0x0200) === 0 ? '0Table' : '1Table')
    const t = viewOf(table)
    const t32 = (at: number) => t.getUint32(at, true)
    const clx = w32(0x1a2)
    const end = clx + w32(0x1a6)
    if (end > table.length || end - clx < 9) reject('doc-clx-size')
    let at = clx
    let prcs = 0
    while (at < end && table[at] === 1) {
      if (at + 3 > end) reject('doc-clx-prc')
      const length = t.getUint16(at + 1, true)
      if (length > 0x3fa2) reject('doc-clx-prc')
      at += 3 + length
      prcs += 1
    }
    if (at + 9 > end || table[at] !== 2) reject('doc-clx-pcdt')
    const plc = at + 5
    const plcSize = t32(at + 1)
    const pieces = (plcSize - 4) / 12
    if (plc + plcSize !== end || pieces < 0 || !Number.isInteger(pieces) || pieces > total ||
        t32(plc) !== 0 || t32(plc + pieces * 4) !== total) reject('doc-plc-layout')

    const units = new Uint16Array(ccpText)
    const pcd = plc + (pieces + 1) * 4
    for (let i = 0; i < pieces; i += 1) {
      const from = t32(plc + i * 4)
      const to = t32(plc + (i + 1) * 4)
      const descriptor = pcd + i * 8
      const raw = t32(descriptor + 2)
      const prm = t.getUint16(descriptor + 6, true)
      const compressed = (raw & 0x40000000) !== 0
      const stride = compressed ? 1 : 2
      const offset = (raw & 0x3fffffff) / (compressed ? 2 : 1)
      if (to <= from || to > total || (raw & 0x80000000) !== 0 || (prm & 1) !== 0 && (prm >>> 1) >= prcs ||
          !Number.isInteger(offset) || offset < fibTextMin || offset + (to - from) * stride > used) reject('doc-piece-range')
      for (let cp = from; cp < Math.min(to, ccpText); cp += 1) {
        const cursor = offset + (cp - from) * stride
        const code = compressed ? word[cursor] : w16(cursor)
        units[cp] = compressed && code >= 0x80 && code < 0xa0 ? COMPRESSED[code - 0x80] : code
      }
    }
    // Validate UTF-16 across piece boundaries and expose field display text only.
    const chunks: string[] = []
    const fields: boolean[] = []
    let hidden = 0
    let chunk = ''
    for (let i = 0; i < units.length; i += 1) {
      const code = units[i]
      if (code >= 0xd800 && code <= 0xdbff && !(units[i + 1] >= 0xdc00 && units[i + 1] <= 0xdfff) ||
          code >= 0xdc00 && code <= 0xdfff && !(units[i - 1] >= 0xd800 && units[i - 1] <= 0xdbff)) reject('doc-invalid-utf16')
      if (code === 0x13) {
        fields.push(false)
        hidden += 1
      } else if (code === 0x14) {
        if (fields.length === 0 || fields[fields.length - 1]) reject('doc-field-separator')
        fields[fields.length - 1] = true
        hidden -= 1
      } else if (code === 0x15) {
        const field = fields.pop()
        if (field === undefined) reject('doc-field-end')
        if (!field) hidden -= 1
      } else if (hidden === 0) {
        if (code === 0x07 || code === 0x09) chunk += '\t' // cell mark / tab
        else if (code >= 0x0a && code <= 0x0d) {
          if (code !== 0x0a || units[i - 1] !== 0x0d) chunk += '\n'
        } else if (code >= 0x20) chunk += String.fromCharCode(code)
      }
      if (chunk.length >= 4096) {
        chunks.push(chunk)
        chunk = ''
      }
    }
    if (fields.length !== 0) reject('doc-field-unclosed')
    chunks.push(chunk)
    return { text: chunks.join('') }
  },
}
