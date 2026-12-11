/**
 * 引擎版本的两件事：**家族名**（进端口 id）与**按格式取值**（进 `parserVersion`）。
 *
 * 为什么需要「按格式取」：公共契约里宿主只有一个 `engineVersion: string`（`ports/nativeAttachmentHost.ts`），
 * 但真实现状是**不同格式由不同引擎产出** —— xlsx 走 calamine、txt/md 走 builtin-text、老版本统一是 xberg。
 * 用一个标量硬贴所有格式，就会把 calamine 的版本贴到 txt 上，`sha256@parserVersion` 因此张冠李戴。
 *
 * 所以这里定一个**纯字符串编码**（不动公共类型、不加字段）：
 *
 *   · 标量（向后兼容，老 Xberg 就是这种）：`'xberg-1.5.5'` —— 所有已声明格式共用它；
 *   · 映射：`'xlsx=calamine-0.39.0;txt=builtin-text-1;md=builtin-text-1'` —— 逐格式精确取值。
 *
 * 四条纪律：
 *   0. 映射的 key 必须是**真格式名**且**不许重复**：重复即歧义（后者悄悄覆盖前者 = 静默丢信息），
 *      不认识的 key（例如拼错的 `xlsx2=…`）同样是装配错误 —— 否则某个格式会「看起来配了版本」；
 *   1. 映射里**缺**某个已声明格式的版本 = 装配错误（声明即承诺），不许猜、不许退回标量；
 *   2. 值是 `ERR:...`（原生侧「未编入」的回报）或空串 = 同样当「没有版本」处理，绝不拼进 `parserVersion`；
 *   3. 家族名从版本号里推：去掉尾部的语义化版本段（`calamine-0.39.0` → `calamine`、
 *      `builtin-text-1` → `builtin-text`、`xberg-1.5.5` → `xberg`），推不出合法标识符就退成 `native`。
 *
 * 纯函数：不读文件、不发请求、不认识 Responses。
 */
import { ALL_NATIVE_FORMATS } from './formatMap.js'
import type { NativeAttachmentFormat } from '../ports/nativeAttachmentHost.js'

const LEGAL_FORMATS: ReadonlySet<string> = new Set(ALL_NATIVE_FORMATS)

/** 版本号尾部：`-1`、`-0.39.0`、`-1.2.3-rc.1` 这种。 */
const VERSION_TAIL = /-\d+(?:\.\d+)*(?:[-+].*)?$/

/** `ERR:` 前缀 = 原生侧「这个格式没编进去」，不是版本。 */
const NATIVE_ERROR_PREFIX = 'ERR:'

const LEGAL_FAMILY = /^[A-Za-z][A-Za-z0-9._-]*$/

/**
 * 从引擎版本串推出**引擎家族**（端口 id 的前半段）。
 *
 *   'xberg-1.5.5'      → 'xberg'        （与历史 id `xberg-pdf` 逐字节一致）
 *   'calamine-0.39.0'  → 'calamine'
 *   'builtin-text-1'   → 'builtin-text'
 *   'anydoc-0.1.9'     → 'anydoc'
 *   '' / 'ERR:...'     → 'native'       （推不出就退成中性名，绝不猜成某个具体引擎）
 */
export const engineFamilyOf = (engineVersion: string): string => {
  const trimmed = engineVersion.trim()
  if (trimmed === '' || trimmed.startsWith(NATIVE_ERROR_PREFIX)) return 'native'
  const stripped = trimmed.replace(VERSION_TAIL, '')
  const family = stripped === '' ? 'native' : stripped
  return LEGAL_FAMILY.test(family) ? family : 'native'
}

/** 解析后的按格式版本表；`undefined` = 这条 engineVersion 是标量（全部格式共用）。 */
export type EngineVersionTable = ReadonlyMap<NativeAttachmentFormat, string> | undefined

const PAIR_SEPARATOR = ';'
const PAIR_ASSIGN = '='
const tableCache = new Map<string, EngineVersionTable>()

/** 解析 `格式=版本;格式=版本`；没有 `=` 就返回 `undefined`（= 标量）。 */
export const parseEngineVersionTable = (engineVersion: string): EngineVersionTable => {
  if (!engineVersion.includes(PAIR_ASSIGN)) return undefined
  const cached = tableCache.get(engineVersion)
  if (cached !== undefined) return cached

  const table = new Map<NativeAttachmentFormat, string>()
  for (const rawPair of engineVersion.split(PAIR_SEPARATOR)) {
    const pair = rawPair.trim()
    if (pair === '') continue
    const at = pair.indexOf(PAIR_ASSIGN)
    if (at <= 0) {
      throw new Error(
        `attachment-sdk: engineVersion 表里有解析不了的项「${pair}」（应为「格式=版本」，项之间用「${PAIR_SEPARATOR}」分隔）：${engineVersion}`,
      )
    }
    const format = pair.slice(0, at).trim()
    const version = pair.slice(at + 1).trim()
    if (format === '' || version === '') {
      throw new Error(`attachment-sdk: engineVersion 表里的项「${pair}」缺格式或缺版本：${engineVersion}`)
    }
    if (!LEGAL_FORMATS.has(format)) {
      throw new Error(
        `attachment-sdk: engineVersion 表里的格式名「${format}」不认识（可用：${ALL_NATIVE_FORMATS.join(' / ')}）：${engineVersion}`,
      )
    }
    const previous = table.get(format as NativeAttachmentFormat)
    if (previous !== undefined) {
      // 重复 key 一律拒：谁覆盖谁都是静默丢信息，而这种错在装配期完全看不出来
      throw new Error(
        `attachment-sdk: engineVersion 表里「${format}」出现了两次（「${previous}」与「${version}」）—— 重复即歧义，只保留一个：${engineVersion}`,
      )
    }
    table.set(format as NativeAttachmentFormat, version)
  }
  tableCache.set(engineVersion, table)
  return table
}

/** 取某格式的引擎版本；没有（含 `ERR:` / 空串 / 映射里缺项）就返回 `undefined`，由调用方决定炸还是跳过。 */
export const engineVersionOf = (
  engineVersion: string,
  format: NativeAttachmentFormat,
): string | undefined => {
  const table = parseEngineVersionTable(engineVersion)
  const resolved = table === undefined ? engineVersion.trim() : table.get(format)
  if (resolved === undefined) return undefined
  const trimmed = resolved.trim()
  if (trimmed === '' || trimmed.startsWith(NATIVE_ERROR_PREFIX)) return undefined
  return trimmed
}

/**
 * 与 `engineVersionOf` 同义，但**缺版本就炸**。
 * 用在「宿主已经声明了这个格式」的地方：声明了却给不出真版本，是装配矛盾，
 * 猜一个版本写进缓存键 = 让老缓存盖住新行为，比直接失败糟得多。
 */
export const requireEngineVersionOf = (
  engineVersion: string,
  format: NativeAttachmentFormat,
): string => {
  const resolved = engineVersionOf(engineVersion, format)
  if (resolved === undefined) {
    throw new Error(
      `attachment-sdk: 宿主声明了 ${format}，但 engineVersion 里没有它的可用版本（${engineVersion}）。` +
        '「格式=版本」表里必须逐格式给版本（标量形式则所有格式共用）；ERR: 前缀与空串都视为没有版本，不许拼进 parserVersion。',
    )
  }
  return resolved
}
