import { BackupError, fail } from './errors.js'
import {
  EXPORT_FORMAT_VERSION,
  type FileEntry,
  type SearchResult,
  type SessionIndexEntry,
} from './format.js'
import type {
  ArchiveChatMessage,
  ArchiveExtras,
  ArchiveFragment,
  ArchiveSessionFile,
} from './types.js'

/**
 * 按格式定义校验，返回只含已定义字段的新对象：容器与元数据严格校验，无法解析的内容片段丢弃。
 * 可空字段必须显式为 null；可选字段允许缺省，存在时严格校验。
 *
 * 未知内容（W4-A / 06 卷 4.3.2、spec E10「不静默丢失」）：**认识的键照常结构化，不认识的键
 * 收进 `extras` 原样带回**；整个片段类型不认识时保留为 `unknown` 片段而不是丢掉。
 * `toArchive.ts` 再把这些原样写回，所以「旧版本写出的归档被新版本读写一遍」不掉字。
 * 未知键只在真的存在时才产生，干净的 v3 归档扫描结果与 `format.ts` 完全一致。
 */

type Read<T> = (value: unknown) => T

const invalid = () => fail('backupIncomplete')

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : invalid()

const string: Read<string> = (value) => (typeof value === 'string' ? value : invalid())

const boolean: Read<boolean> = (value) => (typeof value === 'boolean' ? value : invalid())

const number: Read<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : invalid()

/** 非负安全整数（u32 等） */
const count: Read<number> = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : invalid()

const time: Read<string> = (value) => {
  if (typeof value !== 'string') {
    return invalid()
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(value)
  if (!match) {
    return invalid()
  }
  // Date 只保留毫秒；校验时补齐/截断精度，返回时保留原文，避免丢失微秒或纳秒。
  const milliseconds = `${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}Z`
  const parsed = new Date(milliseconds)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === milliseconds
    ? value
    : invalid()
}

const nullable =
  <T>(read: Read<T>): Read<T | null> =>
  (value) =>
    value === null ? null : read(value)

const list =
  <T>(read: Read<T>): Read<T[]> =>
  (value) =>
    Array.isArray(value) ? value.map(read) : invalid()

const oneOf =
  <const T extends string>(...values: T[]): Read<T> =>
  (value) =>
    values.includes(value as T) ? (value as T) : invalid()

/**
 * 收集对象上**不认识的键**：值一律原样带走（来自 `JSON.parse`，可结构化克隆）。
 * 一个都没有时返回 undefined，保证干净对象上不长出多余字段。
 */
const extras = (
  item: Record<string, unknown>,
  known: readonly string[]
): ArchiveExtras | undefined => {
  let rest: ArchiveExtras | undefined
  for (const key of Object.keys(item)) {
    if (known.includes(key)) {
      continue
    }
    if (rest === undefined) {
      rest = {}
    }
    rest[key] = item[key]
  }
  return rest
}

/** 认识的字段结构化之后，把不认识的键挂在 `.extras` 上（缺省不挂）。 */
const withExtras = <T extends object>(
  item: Record<string, unknown>,
  known: readonly string[],
  value: T
): T & { extras?: ArchiveExtras } => {
  const rest = extras(item, known)
  return rest === undefined ? value : { ...value, extras: rest }
}

const tipStyle = oneOf('INFO', 'WARNING', 'CAUTION')
const searchStatus = oneOf('WIP', 'FINISHED', 'FAILED')
const toolMetadata = (item: Record<string, unknown>) => ({
  ...('stage_id' in item ? { stage_id: count(item.stage_id) } : {}),
  ...('group_id' in item ? { group_id: count(item.group_id) } : {}),
})

const searchResult: Read<SearchResult> = (value) => {
  const item = record(value)
  return {
    url: string(item.url),
    title: string(item.title),
    snippet: string(item.snippet),
    published_at: nullable(time)(item.published_at),
    site_name: nullable(string)(item.site_name),
    ...('site_icon' in item ? { site_icon: nullable(string)(item.site_icon) } : {}),
  }
}

const FILE_ENTRY_KEYS = [
  'id',
  'file_name',
  'file_size',
  'token_usage',
  'inserted_at',
  'export_path',
  'is_image',
  'width',
  'height',
] as const

const fileEntry: Read<FileEntry & { extras?: ArchiveExtras }> = (value) => {
  const item = record(value)
  return withExtras(item, FILE_ENTRY_KEYS, {
    id: string(item.id),
    file_name: string(item.file_name),
    file_size: count(item.file_size),
    token_usage: nullable(count)(item.token_usage),
    inserted_at: time(item.inserted_at),
    export_path: nullable(string)(item.export_path),
    is_image: boolean(item.is_image),
    width: nullable(count)(item.width),
    height: nullable(count)(item.height),
  })
}

const readFragment: Read<ArchiveFragment> = (value) => {
  const item = record(value)
  const type = string(item.type)
  switch (type) {
    case 'REQUEST':
      return withExtras(item, ['type', 'content'], { type, content: string(item.content) })
    case 'RESPONSE':
      return withExtras(item, ['type', 'content'], { type, content: string(item.content) })
    case 'TEMPLATE_RESPONSE':
      return withExtras(item, ['type', 'content'], { type, content: string(item.content) })
    case 'THINK':
      return withExtras(item, ['type', 'content', 'elapsed_secs'], {
        type,
        content: string(item.content),
        elapsed_secs: nullable(number)(item.elapsed_secs),
      })
    case 'TIP':
      return withExtras(item, ['type', 'content', 'style'], {
        type,
        content: string(item.content),
        style: tipStyle(item.style),
      })
    case 'CONTENT_RISK':
      return withExtras(item, ['type', 'content', 'style'], {
        type,
        content: string(item.content),
        style: tipStyle(item.style),
      })
    case 'PARTIAL_FILE_READ': {
      const ratio = number(item.ratio)
      return withExtras(item, ['type', 'ratio'], {
        type,
        ratio: ratio >= 0 && ratio <= 100 ? ratio : invalid(),
      })
    }
    case 'TOOL_SEARCH':
      return withExtras(item, ['type', 'queries', 'results', 'status', 'stage_id', 'group_id'], {
        type,
        queries: list(string)(item.queries),
        results: list(searchResult)(item.results),
        ...('status' in item ? { status: searchStatus(item.status) } : {}),
        ...toolMetadata(item),
      })
    case 'TOOL_OPEN':
      return withExtras(
        item,
        [
          'type',
          'status',
          'url',
          'title',
          'snippet',
          'site_name',
          'published_at',
          'stage_id',
          'group_id',
        ],
        {
          type,
          status: searchStatus(item.status),
          url: nullable(string)(item.url),
          title: nullable(string)(item.title),
          ...('snippet' in item ? { snippet: nullable(string)(item.snippet) } : {}),
          ...('site_name' in item ? { site_name: nullable(string)(item.site_name) } : {}),
          published_at: nullable(time)(item.published_at),
          ...toolMetadata(item),
        }
      )
    case 'TOOL_FIND':
      return withExtras(item, ['type', 'status', 'pattern', 'stage_id', 'group_id'], {
        type,
        status: oneOf('WIP', 'FINISHED', 'NO_RESULT', 'FAILED')(item.status),
        ...('pattern' in item ? { pattern: string(item.pattern) } : {}),
        ...toolMetadata(item),
      })
    case 'READ_LINK':
      return withExtras(item, ['type', 'results'], {
        type,
        results: list((result) => {
          const entry = record(result)
          return {
            signature: string(entry.signature),
            ...('url' in entry ? { url: string(entry.url) } : {}),
            ...('title' in entry ? { title: nullable(string)(entry.title) } : {}),
          }
        })(item.results),
      })
    case 'FILE':
      return withExtras(item, ['type', 'files'], { type, files: list(fileEntry)(item.files) })
    case 'TOOL_IMAGE_SEARCH':
      return withExtras(
        item,
        ['type', 'status', 'image_indexes', 'results', 'stage_id', 'group_id'],
        {
          type,
          status: searchStatus(item.status),
          ...('image_indexes' in item ? { image_indexes: list(count)(item.image_indexes) } : {}),
          ...toolMetadata(item),
          results: list((result) => {
            const entry = record(result)
            return {
              title: string(entry.title),
              source_page_url: string(entry.source_page_url),
              snippet: string(entry.snippet),
              site_name: nullable(string)(entry.site_name),
              published_at: nullable(time)(entry.published_at),
            }
          })(item.results),
        }
      )
    default:
      // 整个片段类型不认识：整段原样留着，导入后作为不透明块占位（E10：不因不支持呈现而丢失）。
      return { type: 'unknown', raw: item }
  }
}

/** 单个内容片段不兼容不影响其余消息；容器、元数据和后续消息树校验仍严格执行。 */
const fragment: Read<ArchiveFragment | null> = (value) => {
  try {
    return readFragment(value)
  } catch (error) {
    if (error instanceof BackupError && error.key === 'backupIncomplete') {
      return null
    }
    throw error
  }
}

const MESSAGE_KEYS = [
  'id',
  'parent_id',
  'role',
  'status',
  'thinking_enabled',
  'search_enabled',
  'accumulated_token_usage',
  'inserted_at',
  'fragments',
  'model',
] as const

const message: Read<ArchiveChatMessage> = (value) => {
  const item = record(value)
  return withExtras(item, MESSAGE_KEYS, {
    id: count(item.id),
    parent_id: nullable(count)(item.parent_id),
    role: oneOf('USER', 'ASSISTANT')(item.role),
    status: oneOf(
      'WIP',
      'FINISHED',
      'CONTENT_FILTER',
      'FAILED',
      'INCOMPLETE',
      'CONTEXT_LENGTH_EXCEEDED',
      'TIMEOUT'
    )(item.status),
    thinking_enabled: boolean(item.thinking_enabled),
    search_enabled: boolean(item.search_enabled),
    accumulated_token_usage: count(item.accumulated_token_usage),
    ...('model' in item ? { model: string(item.model) } : {}),
    inserted_at: time(item.inserted_at),
    fragments: list(fragment)(item.fragments).filter(
      (entry): entry is ArchiveFragment => entry !== null
    ),
  })
}

/** 会话 ID 用于拼接条目名，不能含路径分隔符 */
const sessionId: Read<string> = (value) => {
  const id = string(value)
  return id && !/[/\\]/.test(id) && id !== '.' && id !== '..' ? id : invalid()
}

/** 版本号用于校验归档格式兼容性；字段结构由各字段的校验函数保证。 */
export const checkManifest = (value: unknown): void => {
  const version = record(value).export_format_version
  if (typeof version === 'number' && version > EXPORT_FORMAT_VERSION) {
    fail('backupNewerVersion')
  }
  if (version !== EXPORT_FORMAT_VERSION) {
    fail('backupInvalidVersion')
  }
}

export const readSessionIndex: Read<SessionIndexEntry[]> = list((value) => {
  const item = record(value)
  return {
    id: sessionId(item.id),
    title: nullable(string)(item.title),
    pinned: false,
    message_count: count(item.message_count),
    inserted_at: time(item.inserted_at),
    updated_at: time(item.updated_at),
  }
})

const SESSION_KEYS = [
  'id',
  'title',
  'pinned',
  'current_message_id',
  'inserted_at',
  'updated_at',
  'messages',
] as const

export const readSessionFile: Read<ArchiveSessionFile> = (value) => {
  const item = record(value)
  return withExtras(item, SESSION_KEYS, {
    id: sessionId(item.id),
    title: nullable(string)(item.title),
    pinned: false,
    current_message_id: count(item.current_message_id),
    inserted_at: time(item.inserted_at),
    updated_at: time(item.updated_at),
    messages: list(message)(item.messages),
  })
}
