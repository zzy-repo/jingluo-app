/**
 * 稳定序列化：对象键按 UTF-16 码元序排序，数组保持顺序，输出与键的书写顺序无关。
 *
 * 用途只有一个：给「前缀指纹」提供与键序无关的输入口径。语义对齐 `JSON.stringify`：
 * 对象里值为 `undefined` / 函数 / symbol 的键被省略，数组里这类元素写成 `null`，
 * 非有限数字写成 `null`，顶层 `undefined` 写成 `null`。纯函数，无 IO。
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || value === undefined) {
    return 'null'
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'boolean':
      return value ? 'true' : 'false'
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'object':
      break
    default:
      return 'null' // function / symbol
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const parts: string[] = []
  for (const key of Object.keys(record).sort()) {
    const item = record[key]
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
      continue
    }
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`)
  }
  return `{${parts.join(',')}}`
}
