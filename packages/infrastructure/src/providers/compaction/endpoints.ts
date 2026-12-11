/**
 * 端点域解析（C3）：`config/endpoints.json` 的 `contextCompaction` 域 → 契约的 `ContextCompactionEndpoints`。
 *
 * 职责与边界：
 *   · 读 JSON、**失败快**（配置不对宁可当场抛，也不要带着半套默认值上生产）、把 JSON 键 1:1 映射到契约字段：
 *       `baseUrl` → `baseUrl`、`apiV1Prefix` → `apiVersion`、`endpoint` → `compactPath`；
 *   · 默认值一个都不给：端点、超时、退避、水位全部来自那份 JSON（D06 单一真源）。
 *     想改「后台用多久超时」就去改 JSON —— 改代码这件事本身就是第二个真源；
 *   · 不做的事：不知道「哪个环境」，不含任何 URL 字面量，不发请求。
 */
import type { ContextCompactionEndpoints } from '@jingluo/contracts/context'

import { isRecord } from './summaryCodec.js'

const requireString = (value: unknown, field: string, problems: string[]): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(`${field} 必须是非空字符串`)
    return ''
  }
  return value.trim()
}

const requirePositiveInt = (value: unknown, field: string, problems: string[]): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    problems.push(`${field} 必须是正整数`)
    return 0
  }
  return value
}

const requireRatio = (value: unknown, field: string, problems: string[]): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    problems.push(`${field} 必须是 (0, 1] 区间的小数`)
    return 0
  }
  return value
}

const normalizePathPart = (value: string, field: string, problems: string[]): string => {
  if (!value.startsWith('/')) {
    problems.push(`${field} 必须以 / 开头（实际：${value}）`)
  }
  return value.replace(/\/+$/, '')
}

/**
 * 已经是**规整后的契约形状**（`apiVersion` / `compactPath`）而不是原始 JSON（`apiV1Prefix` / `endpoint`）。
 *
 * 为什么要认这个：装配层（`compactionDeps.ts`）会把 `resolveContextCompactionEndpoints()` 的产物
 * 再转手给适配器，适配器自己也要能独立吃原始 JSON。改名之后这两条路不再能靠「同名键」蒙混过关 ——
 * 只认 JSON 键的话，第二次校验必然把 `apiVersion` 当成缺失的 `apiV1Prefix` 而当场抛。
 */
const isResolvedEndpoints = (value: unknown): value is ContextCompactionEndpoints => {
  if (!isRecord(value)) {
    return false
  }
  return (
    typeof value.baseUrl === 'string' &&
    typeof value.apiVersion === 'string' &&
    typeof value.compactPath === 'string'
  )
}

/**
 * 读一份 `contextCompaction` 端点域并校验；**已规整的形状原样返回**（幂等）。
 * JSON 键名（`apiV1Prefix` / `endpoint`）与契约字段名（`apiVersion` / `compactPath`）不同，
 * 报错文案里写的是 **JSON 键**，因为要改的是那份 JSON。
 */
export const resolveContextCompactionEndpoints = (raw: unknown): ContextCompactionEndpoints => {
  if (isResolvedEndpoints(raw)) {
    return raw
  }
  const problems: string[] = []
  if (!isRecord(raw)) {
    throw new Error('config/endpoints.json 的 contextCompaction 域缺失或不是对象')
  }
  const baseUrl = requireString(raw.baseUrl, 'contextCompaction.baseUrl', problems)
  if (baseUrl !== '' && !/^https?:\/\/[^\s/]+$/i.test(baseUrl)) {
    problems.push(`contextCompaction.baseUrl 必须是「协议://主机[:端口]」：${baseUrl}`)
  }
  const apiVersion = normalizePathPart(
    requireString(raw.apiV1Prefix, 'contextCompaction.apiV1Prefix', problems),
    'contextCompaction.apiV1Prefix',
    problems
  )
  const compactPath = normalizePathPart(
    requireString(raw.endpoint, 'contextCompaction.endpoint', problems),
    'contextCompaction.endpoint',
    problems
  )
  const targetMaxTokens = requirePositiveInt(raw.targetMaxTokens, 'contextCompaction.targetMaxTokens', problems)

  const timeouts = isRecord(raw.timeoutMs) ? raw.timeoutMs : {}
  const timeoutMs = {
    background: requirePositiveInt(timeouts.background, 'contextCompaction.timeoutMs.background', problems),
    sync: requirePositiveInt(timeouts.sync, 'contextCompaction.timeoutMs.sync', problems),
  }

  const retryRaw = isRecord(raw.retry) ? raw.retry : {}
  const retry = {
    maxAttempts: requirePositiveInt(retryRaw.maxAttempts, 'contextCompaction.retry.maxAttempts', problems),
    baseDelayMs: requirePositiveInt(retryRaw.baseDelayMs, 'contextCompaction.retry.baseDelayMs', problems),
    maxDelayMs: requirePositiveInt(retryRaw.maxDelayMs, 'contextCompaction.retry.maxDelayMs', problems),
    breakerThreshold: requirePositiveInt(
      retryRaw.breakerThreshold,
      'contextCompaction.retry.breakerThreshold',
      problems
    ),
    breakerCooldownMs: requirePositiveInt(
      retryRaw.breakerCooldownMs,
      'contextCompaction.retry.breakerCooldownMs',
      problems
    ),
  }

  const watermarksRaw = isRecord(raw.watermarks) ? raw.watermarks : {}
  const watermarks = {
    backgroundRatio: requireRatio(
      watermarksRaw.backgroundRatio,
      'contextCompaction.watermarks.backgroundRatio',
      problems
    ),
    syncRatio: requireRatio(watermarksRaw.syncRatio, 'contextCompaction.watermarks.syncRatio', problems),
  }
  if (
    watermarks.backgroundRatio > 0 &&
    watermarks.syncRatio > 0 &&
    watermarks.backgroundRatio > watermarks.syncRatio
  ) {
    problems.push('contextCompaction.watermarks.backgroundRatio 不能高于 syncRatio（后台预警必须先于硬高水位）')
  }

  if (problems.length > 0) {
    throw new Error(`config/endpoints.json 的 contextCompaction 域不合法：\n  - ${problems.join('\n  - ')}`)
  }

  return Object.freeze({
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiVersion,
    compactPath,
    targetMaxTokens,
    timeoutMs: Object.freeze(timeoutMs),
    retry: Object.freeze(retry),
    watermarks: Object.freeze(watermarks),
  })
}

/**
 * 请求 URL 的**唯一**拼接口径：`baseUrl + apiVersion + compactPath`，中间不加分隔符
 * （三段各自自带需要的 `/`，多补一个就会拼出 `//api` 这种被网关当路径处理的东西）。
 */
export const buildCompactionUrl = (endpoints: ContextCompactionEndpoints): string =>
  `${endpoints.baseUrl}${endpoints.apiVersion}${endpoints.compactPath}`
