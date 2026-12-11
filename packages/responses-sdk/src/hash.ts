/**
 * 指纹工具：只用于「这一轮的历史和上一轮还是同一条吗」这类**本地一致性判断**，
 * 不是密码学摘要，也不上送服务端。所以用 FNV-1a + 长度前缀即可，
 * 免掉 Web 档与原生档在 crypto.subtle 可用性上的差异。
 */

/**
 * 稳定序列化：对象键排序后再拼。
 *
 * 为什么不能直接 JSON.stringify —— 宿主拼出来的请求对象键序不保证稳定，
 * 直接序列化会让「语义没变」的两轮算出不同指纹，于是每轮都误判成全量重建。
 */
const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

const fnv1a = (input: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 打指纹。带上长度是为了让「前缀 A 恰好被哈希成前缀 B」这类碰撞至少长度先对不上，
 * 校验失败时也能从指纹里看出是「短了」还是「变了」。
 */
export const fingerprintOf = (value: unknown): string => {
  const text = stableStringify(value)
  return `${text.length.toString(16)}-${fnv1a(text)}`
}
