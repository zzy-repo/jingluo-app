import { sha256Hex } from './sha256.js'

/** 稳定的 canonical JSON。保留旧格式的键排序、undefined 省略及稀疏数组行为。 */
export const canonicalJson = (value: unknown): string => serialize(value, new Set<object>())

/** `ancestors` 只跟踪当前递归路径。兄弟节点共享引用不算环。 */
const serialize = (value: unknown, ancestors: Set<object>): string => {
  if (value === null) {return 'null'}
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('canonicalJson: non-finite number')
      }
      return JSON.stringify(value)
    case 'object': {
      if (ancestors.has(value)) {
        throw new TypeError('canonicalJson: circular reference')
      }
      if (Array.isArray(value)) {
        ancestors.add(value)
        try {
          return `[${value.map((item) => (item === undefined ? 'null' : serialize(item, ancestors))).join(',')}]`
        } finally {
          ancestors.delete(value)
        }
      }
      const proto = Object.getPrototypeOf(value) as unknown
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('canonicalJson: non-plain object')
      }
      const record = value as Record<string, unknown>
      const parts: string[] = []
      ancestors.add(value)
      try {
        for (const key of Object.keys(record).sort()) {
          const item = record[key]
          if (item === undefined) {continue}
          parts.push(`${JSON.stringify(key)}:${serialize(item, ancestors)}`)
        }
      } finally {
        ancestors.delete(value)
      }
      return `{${parts.join(',')}}`
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`)
  }
}

/** 二进制值的摘要标记。对账用摘要比对内容，真实字节经独立通道传递。 */
export const BINARY_MARKER = '__blob' as const

export type BinaryDescriptor = {
  readonly __blob: true
  readonly size: number
  readonly type: string
  readonly sha256: string
}

/** 二进制形态：`Blob` / `ArrayBuffer` / `ArrayBufferView`（TypedArray、DataView）。 */
export const isBinaryValue = (value: unknown): boolean => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return true
  }
  if (typeof ArrayBuffer === 'undefined') {
    return false
  }
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

/** 零拷贝优先提取字节视图：标准 ArrayBuffer 视图直接共享只读子视图，仅 SharedArrayBuffer 时做安全拷贝。 */
export const binaryBytesOf = async (value: unknown): Promise<Uint8Array> => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer())
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value)
  }
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    if (view.buffer instanceof ArrayBuffer) {
      return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    }
    const copy = new Uint8Array(view.byteLength)
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    return copy
  }
  throw new TypeError('binaryBytesOf: 不是二进制值')
}

/** Blob 自带 MIME，其余二进制类型默认记空串。 */
export const binaryTypeOf = (value: unknown): string => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return typeof value.type === 'string' ? value.type : ''
  }
  return ''
}

export const binaryDescriptorOf = (bytes: Uint8Array, type: string, sha256: string): BinaryDescriptor => ({
  __blob: true,
  size: bytes.byteLength,
  type,
  sha256,
})

export type HashFn = (data: Uint8Array) => Promise<string>
export type Sha256Fn = (bytes: Uint8Array) => Promise<string>
type BinaryTypeOf = (value: unknown) => string

/** 一处二进制叶子：路径（逐层字段名 / 数组下标）、字节、MIME 与摘要。 */
export type BinaryVisit = {
  readonly path: readonly string[]
  readonly bytes: Uint8Array
  readonly type: string
  readonly sha256: string
}

export type BinaryWalkOptions = {
  /** 每遇到一处二进制调用一次，可将真实字节登记到独立通道。 */
  readonly onBinary?: (visit: BinaryVisit) => void
  /** 递归用：当前路径上的对象集合（外部不要传）。 */
  readonly ancestors?: Set<object>
}

/**
 * 同步校验整棵对象树是否为不含任何二进制叶子的干净纯 JSON 结构（同时照常执行循环引用与非纯对象原型校验）。
 * 若返回 true，说明整棵子树既无二进制也无需剥离 undefined 键或稀疏空洞，可直接零拷贝返回原值，
 * 彻底省去大会话树（数万条消息）在 Hermes 上的数十万至数百万次 async/await 微任务与路径数组拷贝。
 */
const isPurePlainJsonWithoutBinary = (value: unknown, ancestors: Set<object>): boolean => {
  if (value === null || typeof value !== 'object') {
    return true
  }
  if (isBinaryValue(value)) {
    return false
  }
  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular reference')
  }
  if (Array.isArray(value)) {
    ancestors.add(value)
    try {
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) {
          return false
        }
        const item = value[i]
        if (item !== undefined && !isPurePlainJsonWithoutBinary(item, ancestors)) {
          return false
        }
      }
      return true
    } finally {
      ancestors.delete(value)
    }
  }
  const proto = Object.getPrototypeOf(value) as unknown
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJson: non-plain object')
  }
  const record = value as Record<string, unknown>
  ancestors.add(value)
  try {
    for (const key of Object.keys(record)) {
      const item = record[key]
      if (item === undefined || !isPurePlainJsonWithoutBinary(item, ancestors)) {
        return false
      }
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

/** 先将二进制叶子替换为摘要描述，再交给 canonicalJson 序列化。 */
export const createBinaryDescriptorWalker = (resolveType: BinaryTypeOf) =>
  async function withBinaryDescriptors(
    value: unknown,
    sha256: Sha256Fn,
    options: BinaryWalkOptions = {},
  ): Promise<unknown> {
    const ancestors = options.ancestors ?? new Set<object>()
    if (isPurePlainJsonWithoutBinary(value, ancestors)) {
      return value
    }
    return visitBinary(value, sha256, resolveType, {
      ...options,
      ancestors,
      path: [],
    })
  }

const visitBinary = async (
  value: unknown,
  sha256: Sha256Fn,
  resolveType: BinaryTypeOf,
  options: BinaryWalkOptions & { readonly path: readonly string[] },
): Promise<unknown> => {
  const ancestors = options.ancestors ?? new Set<object>()
  const path = options.path
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (isBinaryValue(value)) {
    const bytes = await binaryBytesOf(value)
    const type = resolveType(value)
    const digest = await sha256(bytes)
    options.onBinary?.({ path, bytes, type, sha256: digest })
    return binaryDescriptorOf(bytes, type, digest)
  }
  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular reference')
  }
  if (Array.isArray(value)) {
    ancestors.add(value)
    try {
      const out: unknown[] = []
      for (const [index, item] of value.entries()) {
        out.push(
          item === undefined
            ? undefined
            : await visitBinary(item, sha256, resolveType, { ...options, ancestors, path: [...path, String(index)] }),
        )
      }
      return out
    } finally {
      ancestors.delete(value)
    }
  }
  const proto = Object.getPrototypeOf(value) as unknown
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJson: non-plain object')
  }
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  ancestors.add(value)
  try {
    for (const key of Object.keys(record)) {
      const item = record[key]
      if (item === undefined) {
        continue
      }
      out[key] = await visitBinary(item, sha256, resolveType, { ...options, ancestors, path: [...path, key] })
    }
  } finally {
    ancestors.delete(value)
  }
  return out
}

export const withBinaryDescriptors = createBinaryDescriptorWalker(binaryTypeOf)

const encoder = new TextEncoder()

export const utf8 = (text: string): Uint8Array => encoder.encode(text)

export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalJson(value))

const BYTE_TO_HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

const toHex = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer)
  let hex = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hex += BYTE_TO_HEX[bytes[i]!]
  }
  return hex
}

export const webCryptoSha256: HashFn = async (data) => {
  const subtle = globalThis.crypto?.subtle
  const safeView =
    data.buffer instanceof ArrayBuffer
      ? (data as Uint8Array<ArrayBuffer>)
      : (() => {
          const copy = new Uint8Array(data.byteLength)
          copy.set(data)
          return copy
        })()
  if (!subtle) {
    // 非安全上下文没有 subtle，使用同一算法的纯 TS 标准 SHA-256。
    return sha256Hex(safeView)
  }
  return toHex(await subtle.digest('SHA-256', safeView))
}
