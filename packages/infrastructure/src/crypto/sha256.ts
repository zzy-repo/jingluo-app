/**
 * 标准 SHA-256（FIPS 180-4）纯 TS 实现 —— WebCrypto 不可用时的**同一算法**兜底（P0-01）。
 *
 * 为什么这个文件必须存在：装配层的 `fallbackSha256Hex()` 原先在 `globalThis.crypto.subtle`
 * 不可用时，用「八路 32 位 FNV-1a」拼出 64 位十六进制顶上。长度像 SHA-256（64 个 hex 字符，
 * 刚好满足 `file_objects.sha256` 的长度约束），值完全不是 SHA-256。而那个值不是内部小工具，
 * 它是**用户数据的身份**：
 *   · 迁移对账：源库与目标库逐条比摘要。摘要不等价 ⇒ 把「没迁过去」判成「迁过去了」，
 *     随后按对账结论收尾，源侧那份就成了唯一副本；
 *   · 备份完整性：归档里每条记录的校验列。不等价 ⇒ 坏包被判成好包，恢复时把损坏内容
 *     写回用户的库（或好包被判成坏包，用户被迫放弃本来可恢复的数据）；
 *   · 附件去重：`file_objects.sha256` 是内容寻址主键。碰撞 ⇒ 两份不同文件被当成同一份，
 *     另一份永远丢；反向不等价 ⇒ 同一文件被重复存 N 份。
 * 所以「长度够就算」是错的判据，算法错也不是「降级运行」，而是**静默的数据错乱**。
 * 要么平台给真 SHA-256，要么这份手写实现给真 SHA-256，没有第三条路。
 *
 * 实现口径：
 *   · 全部 32 位无符号运算（`>>> 0`），不用 BigInt（旧 Hermes 没有，移动端也慢）；
 *   · 只吃字节（`Uint8Array`），不依赖 TextEncoder / DOM / Node 内置 —— 纯 ESM、零依赖；
 *   · 常量表与轮函数逐行对应 FIPS 180-4 §4.2.2（K）、§5.3.3（初值）与 §6.2.2（64 轮）。
 *
 * 自检：`tests/unit/fixA-sha256.test.mjs` 跑 `SHA256_TEST_VECTORS`（FIPS 180-4 / RFC 6234 官方三组）。
 */

/** FIPS 180-4 §4.2.2：64 个轮常量（前 64 个素数立方根小数部分的高 32 位）。 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** FIPS 180-4 §5.3.3：初始哈希值（前 8 个素数平方根小数部分的高 32 位）。 */
const INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

/** 32 位循环右移（`bits` 只取 2/6/7/11/13/17/18/19/22/25，均落在 1..31 内）。 */
const rotr = (value: number, bits: number): number => ((value >>> bits) | (value << (32 - bits))) >>> 0

const HEX_DIGITS = '0123456789abcdef'

const wordToHex = (word: number): string => {
  let out = ''
  for (let shift = 28; shift >= 0; shift -= 4) {
    out += HEX_DIGITS.charAt((word >>> shift) & 0xf)
  }
  return out
}

/** 一块 64 字节的压缩函数（FIPS 180-4 §6.2.2）：就地更新 `state`。 */
const compressBlock = (state: Uint32Array, schedule: Uint32Array, view: DataView, offset: number): void => {
  for (let t = 0; t < 16; t += 1) {
    schedule[t] = view.getUint32(offset + t * 4, false)
  }
  for (let t = 16; t < 64; t += 1) {
    const w15 = schedule[t - 15] as number
    const w2 = schedule[t - 2] as number
    const sigma0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0
    const sigma1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0
    // 四个 32 位数相加 < 2^34，double 精确，`>>> 0` 即 mod 2^32。
    schedule[t] = ((schedule[t - 16] as number) + sigma0 + (schedule[t - 7] as number) + sigma1) >>> 0
  }

  let a = state[0] as number
  let b = state[1] as number
  let c = state[2] as number
  let d = state[3] as number
  let e = state[4] as number
  let f = state[5] as number
  let g = state[6] as number
  let h = state[7] as number

  for (let t = 0; t < 64; t += 1) {
    const bigS1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
    const choose = ((e & f) ^ (~e & g)) >>> 0
    const temp1 = (h + bigS1 + choose + (K[t] as number) + (schedule[t] as number)) >>> 0
    const bigS0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
    const majority = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
    const temp2 = (bigS0 + majority) >>> 0
    h = g
    g = f
    f = e
    e = (d + temp1) >>> 0
    d = c
    c = b
    b = a
    a = (temp1 + temp2) >>> 0
  }

  state[0] = ((state[0] as number) + a) >>> 0
  state[1] = ((state[1] as number) + b) >>> 0
  state[2] = ((state[2] as number) + c) >>> 0
  state[3] = ((state[3] as number) + d) >>> 0
  state[4] = ((state[4] as number) + e) >>> 0
  state[5] = ((state[5] as number) + f) >>> 0
  state[6] = ((state[6] as number) + g) >>> 0
  state[7] = ((state[7] as number) + h) >>> 0
}

/** 增量摘要：`update` 可任意切块，`digest` 收尾后实例即结束。 */
export type Sha256Stream = {
  update(chunk: Uint8Array): void
  digest(): string
}

let nativeStreamFactory: (() => Sha256Stream) | null = null

/**
 * 注册宿主原生流式 SHA-256 工厂（如 react-native-quick-crypto 的 createHash('sha256')），
 * 启动时用官方测试向量校验一次后启用；未注册或校验失败自动回落纯 TS 实现。
 */
export const registerNativeSha256StreamFactory = (factory: (() => Sha256Stream) | null): boolean => {
  if (factory === null) {
    nativeStreamFactory = null
    return true
  }
  try {
    const encoder = new TextEncoder()
    for (const vec of SHA256_TEST_VECTORS) {
      const stream = factory()
      stream.update(encoder.encode(vec.ascii))
      if (stream.digest().toLowerCase() !== vec.hex) {
        return false
      }
    }
    nativeStreamFactory = factory
    return true
  } catch {
    return false
  }
}

/**
 * **增量** SHA-256 —— 原生端口的 `copyStream` 边读边写边累计摘要靠它（整份原件不进 JS 堆）。
 *
 * 为什么必须与 `sha256Hex` 共用同一份轮函数：内容寻址里的摘要值是**用户数据的身份**（见文件头）。
 * 两份实现在填充边界上差一块，得到的仍是「漂亮的 64 位 hex」，只是与真 SHA-256 不同 ——
 * 这种错没有任何长度类断言抓得住。所以压缩函数抽成 {@link compressBlock}，两条路径共用。
 *
 * 填充（§5.1.1）：已喂字节 → `0x80` → 若干 `0x00` → 8 字节**大端**比特长度；总长补齐到 64 的整数倍。
 * `blockLength >= 56` 时必须再开一整块（56 + 1 + 8 > 64），少开一块正是「填充少写」那类 bug。
 */
export const createSha256Stream = (): Sha256Stream => {
  if (nativeStreamFactory !== null) {
    try {
      return nativeStreamFactory()
    } catch {
      nativeStreamFactory = null
    }
  }
  const state = Uint32Array.from(INIT)
  const schedule = new Uint32Array(64)
  /** 未满 64 字节的尾巴（跨 `update` 调用保留） */
  const block = new Uint8Array(64)
  const blockView = new DataView(block.buffer)
  let blockLength = 0
  let totalBytes = 0
  let finished = false

  const feed = (bytes: Uint8Array): void => {
    let offset = 0
    if (blockLength > 0) {
      const take = Math.min(64 - blockLength, bytes.byteLength)
      block.set(bytes.subarray(0, take), blockLength)
      blockLength += take
      offset = take
      if (blockLength === 64) {
        compressBlock(state, schedule, blockView, 0)
        blockLength = 0
      }
    }
    if (bytes.byteLength - offset >= 64) {
      // 整块直接在调用方缓冲上压缩（视图只读），不复制
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let at = offset
      while (bytes.byteLength - at >= 64) {
        compressBlock(state, schedule, view, at)
        at += 64
      }
      offset = at
    }
    if (offset < bytes.byteLength) {
      block.set(bytes.subarray(offset), 0)
      blockLength = bytes.byteLength - offset
    }
  }

  return {
    update(chunk) {
      if (finished) {
        throw new Error('sha256 stream is already finished')
      }
      if (!(chunk instanceof Uint8Array)) {
        throw new TypeError('sha256 stream only takes Uint8Array chunks')
      }
      totalBytes += chunk.byteLength
      feed(chunk)
    },
    digest() {
      if (finished) {
        throw new Error('sha256 stream is already finished')
      }
      finished = true
      const tailLength = blockLength < 56 ? 64 : 128
      const tail = new Uint8Array(tailLength)
      tail.set(block.subarray(0, blockLength), 0)
      tail[blockLength] = 0x80
      const bitLength = totalBytes * 8
      const view = new DataView(tail.buffer)
      view.setUint32(tailLength - 8, Math.floor(bitLength / 0x100000000), false)
      view.setUint32(tailLength - 4, bitLength >>> 0, false)
      for (let offset = 0; offset < tailLength; offset += 64) {
        compressBlock(state, schedule, view, offset)
      }
      let hex = ''
      for (const word of state) {
        hex += wordToHex(word)
      }
      return hex
    },
  }
}

/**
 * 一次性 SHA-256：`bytes` → 64 个十六进制字符（小写，无前缀）。
 *
 * 实现就是 {@link createSha256Stream} 的「一次喂完 + 立刻收尾」：算法只有一处、填充只有一处，
 * 单次与增量不会各写一份然后在 448-bit 边界上悄悄漂开。
 */
export const sha256Hex = (bytes: Uint8Array): string => {
  const stream = createSha256Stream()
  stream.update(bytes)
  return stream.digest()
}

/**
 * FIPS 180-4 / RFC 6234 官方向量（`ascii` 是原文，`hex` 是期望摘要）。
 *
 * 三组覆盖三种不同的填充形状：
 *   · 空串 —— 一个字节都没有（只走填充块）；
 *   · `abc` —— 单块内的最小非空输入；
 *   · 56 字节 —— **448-bit 边界**：56 + 1(0x80) + 8(长度) = 65 > 64，必须再开一整块。
 * 第三组是「填充少写一块」这类 bug 的唯一探测器：错的实现照样吐 64 位 hex。
 */
export const SHA256_TEST_VECTORS = [
  {
    name: 'empty message',
    ascii: '',
    hex: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    name: 'abc',
    ascii: 'abc',
    hex: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  },
  {
    name: '448-bit boundary (56 bytes)',
    ascii: 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    hex: '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  },
] as const
