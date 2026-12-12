/**
 * 会话级聊天背景（#184 A 半）：style / opacity / blur 按会话 id 存进设置表。
 *
 * 口径沿用 `chat.sessionPrompt.<id>`（`chatRequestPreferences.ts` 的 `sessionPromptSpec`）：
 * 走 `features.settings`（SQLite `settings` 表 / Web 持久层），**不改 `Session` 契约**、不动迁移与归档格式。
 * 键 `chat.sessionBackground.<id>`，值 JSON `{style, opacity, blur}`；「默认」= **没有这把键**
 * （基准 `ChatBackgroundPage.tsx` 的 `save`：`style === 'default'` → `saveSessionBackground(id, undefined)`，
 * 即删覆盖而不是存一条「默认」）。
 *
 * 解析宽容、永不抛（基准 `sessionBackground.ts:parseSessionBackground`）：脏值按字段 clamp / 回落；
 * 整个值不是对象 → 视为没有覆盖。图片（`custom` 的字节）不在本半单范围，等 v1 文件引擎合入后接（B 半）：
 * `custom` 的字节另存（`SessionBackgroundImageBackend`，键 `chat-session-bg.<id>`），设置值里只有 style。
 *
 * 删除会话时必须一并清键（`clearSessionBackground`），否则会话没了、键还在 —— 孤儿设置键。
 */
import {
  jsonCodec,
  restoreDefault as restoreDefaultSetting,
  type SettingSpec,
  type SettingsDeps,
} from '../../../../../src/features/settings/index.js'

export type SessionBackgroundStyle = 'default' | 'mountain' | 'sunset' | 'forest' | 'aurora' | 'custom'

export type SessionBackgroundValue = {
  readonly style: SessionBackgroundStyle
  /** 背景淡化 0..100（%）；基准 `DEFAULT_BACKGROUND_OPACITY = 20` */
  readonly opacity: number
  /** 背景模糊 0..20（px）；基准 `DEFAULT_BACKGROUND_BLUR = 0` */
  readonly blur: number
}

export const BACKGROUND_DEFAULT_OPACITY = 20
export const BACKGROUND_DEFAULT_BLUR = 0
const OPACITY_MAX = 100
const BLUR_MAX = 20
const STYLES: readonly SessionBackgroundStyle[] = ['default', 'mountain', 'sunset', 'forest', 'aurora', 'custom']

/** 键名前缀（测试与清理都按它认「这是不是背景键」） */
export const SESSION_BACKGROUND_KEY_PREFIX = 'chat.sessionBackground.'

/** 基准 `clampNumber`：只接受有限数字，其余（含 `''` / `null` / 数字串）一律当没设置过 */
const clampNumber = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value !== 'number' || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, value))

/**
 * 宽容解析（基准 `parseSessionBackground`）。
 * - 非对象 / null / undefined → `null`（没有覆盖）
 * - 对象但 style 不认识 → `style: 'default'`
 * - opacity / blur 脏 → 各自 clamp / 默认
 */
export const parseSessionBackground = (value: unknown): SessionBackgroundValue | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  return {
    style: STYLES.includes(record.style as SessionBackgroundStyle) ? (record.style as SessionBackgroundStyle) : 'default',
    opacity: clampNumber(record.opacity, 0, OPACITY_MAX, BACKGROUND_DEFAULT_OPACITY),
    blur: clampNumber(record.blur, 0, BLUR_MAX, BACKGROUND_DEFAULT_BLUR),
  }
}

/** 值是否等价于「没有覆盖」（只有 `default` 才算；`default` 的 opacity/blur 在基准里不起作用） */
export const isDefaultBackground = (value: SessionBackgroundValue | null): boolean =>
  value === null || value.style === 'default'

export const sessionBackgroundSpec = (sessionId: string): SettingSpec<SessionBackgroundValue | null> => ({
  key: `${SESSION_BACKGROUND_KEY_PREFIX}${sessionId}`,
  defaultValue: null,
  // 值在读侧统一过 `parseSessionBackground`；codec 只负责 JSON 往返
  codec: jsonCodec<SessionBackgroundValue | null>(),
  owner: 'settings',
})

/**
 * 自定义图片的存放后端（#184 B 半）。键 = `chat-session-bg.<会话id>`，每会话至多一张。
 * 默认后端 = Web 的 IndexedDB `appAssets`（与全局默认背景同库）；没有 IndexedDB 的宿主（原生）**没有后端**：
 * 原生缺图片压缩库（`expo-image-manipulator` 未装），写入如实抛错，读回 `null`，不编假图。
 * 测试 / 别的宿主用 `setSessionBackgroundImageBackend` 换后端。
 */
export interface SessionBackgroundImageBackend {
  put(key: string, blob: Blob): Promise<void>
  /** 读回可给 `<Image>` 的 uri；没有 = null */
  uriOf(key: string): Promise<string | null>
  delete(key: string): Promise<void>
}

export const sessionBackgroundImageKey = (sessionId: string): string => `chat-session-bg.${sessionId}`

const webBackend = (): SessionBackgroundImageBackend => {
  const urls = new Map<string, string>()
  const revoke = (key: string): void => {
    const old = urls.get(key)
    if (old !== undefined) {
      URL.revokeObjectURL(old)
      urls.delete(key)
    }
  }
  const db = () => import('../../../../../src/services/chat/db.js')
  return {
    put: async (key, blob) => {
      await (await db()).saveAppAsset(key, blob)
      revoke(key)
    },
    uriOf: async (key) => {
      const asset = await (await db()).loadAppAsset(key)
      if (asset === undefined || !(asset.blob instanceof Blob) || asset.blob.size === 0) {
        return null
      }
      revoke(key)
      const url = URL.createObjectURL(asset.blob)
      urls.set(key, url)
      return url
    },
    delete: async (key) => {
      await (await db()).deleteAppAsset(key)
      revoke(key)
    },
  }
}

let imageBackend: SessionBackgroundImageBackend | null | undefined
const backend = (): SessionBackgroundImageBackend | null => {
  if (imageBackend === undefined) {
    imageBackend = typeof indexedDB === 'undefined' ? null : webBackend()
  }
  return imageBackend
}
/** 换后端（测试 / 宿主装配）；传 `undefined` 恢复按宿主自动选择 */
export const setSessionBackgroundImageBackend = (next: SessionBackgroundImageBackend | null | undefined): void => {
  imageBackend = next
}

export const writeSessionBackgroundImage = async (sessionId: string, blob: Blob): Promise<void> => {
  const target = backend()
  if (target === null) {
    throw new Error('当前宿主没有会话背景图的存储后端')
  }
  await target.put(sessionBackgroundImageKey(sessionId), blob)
}
/** 缺图 / 读失败 / 无后端一律 `null`（降级，不抛） */
export const readSessionBackgroundImageUri = async (sessionId: string): Promise<string | null> => {
  try {
    return (await backend()?.uriOf(sessionBackgroundImageKey(sessionId))) ?? null
  } catch {
    return null
  }
}
export const removeSessionBackgroundImage = async (sessionId: string): Promise<void> => {
  await backend()?.delete(sessionBackgroundImageKey(sessionId))
}

/**
 * 删除会话 / 恢复默认后的清理：删键（恢复默认 = `store.erase`）**和**图片文件。
 * 两样各自独立（一样失败不挡另一样），失败的汇总抛出。幂等：不存在也不报错。
 */
export const clearSessionBackground = async (settings: SettingsDeps, sessionId: string): Promise<void> => {
  const results = await Promise.allSettled([
    restoreDefaultSetting(settings, sessionBackgroundSpec(sessionId)),
    removeSessionBackgroundImage(sessionId),
  ])
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed !== undefined) {
    throw new Error(`会话背景清理失败：${String(failed.reason)}`)
  }
}

/**
 * 聊天区背景的取值链（基准 `92b87a24:src/app/App.tsx` 的 `backgroundPlanOf(resolveSessionBackground(...))`，
 * 纯函数见 `src/services/chat/sessionBackground.ts:resolveSessionBackground`）：
 *   会话级覆盖（预设）> 设置页「默认背景」图 > 什么都不加。
 *
 *   - `preset`：会话选了远山 / 渐变 / 森林 → 画渐变，遮罩 alpha = `1 - opacity/100`，带模糊；
 *   - `global`：设置页默认背景图（`useChatBackground().url`）→ 画图，沿用固定遮罩（亮 0.75 白 / 暗 0.6 黑），不受会话级淡化/模糊影响；
 *   - `custom` 有图 → 画该图，遮罩 / 模糊同预设；`custom` 但没图（缺文件 / 读失败）→ 回落全局默认（基准：图已被删时回落，而不是留空白）；
 *   - `none`：什么都不加。
 */
export type ResolvedChatBackdrop =
  | { readonly kind: 'none' }
  | { readonly kind: 'global'; readonly url: string }
  | { readonly kind: 'custom'; readonly url: string; readonly opacity: number; readonly blur: number }
  | {
      readonly kind: 'preset'
      readonly style: 'mountain' | 'sunset' | 'forest' | 'aurora'
      readonly opacity: number
      readonly blur: number
    }

export const resolveChatBackdrop = (
  session: SessionBackgroundValue | null,
  globalUrl: string | null | undefined,
  imageUrl: string | null | undefined = null
): ResolvedChatBackdrop => {
  const globalBackdrop: ResolvedChatBackdrop =
    typeof globalUrl === 'string' && globalUrl !== '' ? { kind: 'global', url: globalUrl } : { kind: 'none' }
  if (session === null || session.style === 'default') {
    return globalBackdrop
  }
  if (session.style === 'custom') {
    return typeof imageUrl === 'string' && imageUrl !== ''
      ? { kind: 'custom', url: imageUrl, opacity: session.opacity, blur: session.blur }
      : globalBackdrop
  }
  return { kind: 'preset', style: session.style, opacity: session.opacity, blur: session.blur }
}
