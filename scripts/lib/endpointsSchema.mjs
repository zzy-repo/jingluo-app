/**
 * endpointsSchema.mjs —— `config/endpoints.json` 的**形状与互洽校验**（纯函数，不读盘、不抛）。
 *
 * 拆出来单独一个文件的原因：`scripts/check-endpoints.mjs` 要在配置**不合法**时也能跑起来、
 * 把问题一条条打印出来。而 `scripts/lib/endpoints.mjs` 是「读盘 + 校验 + 不合法就抛」的
 * fail-fast 入口（脚本/测试 import 它就不该带着错地址继续跑）。门禁只能拿到纯校验部分，
 * 所以这里既没有副作用，也不 import 任何读文件的模块。
 *
 * 校验项（对应 Issue #274 的验收）：
 *   1. 三份地址是绝对 http(s) URL；
 *   2. 主机在 `allowedHosts` 里 —— 报「配置里的主机与白名单不一致」；
 *   3. 端口在 `allowedPorts` 里 —— 报「配置里的端口与白名单不一致」（负向 2：只改端口不改白名单必须红）；
 *   4. `legacyHosts`（已下线重写表）与 `allowedHosts` 不重叠；
 *   5. 三个端点在同一台机器上（本单的前提：一台机器、三个端口）。
 *
 * 校验项（对应 Issue #269，见 `validateDownload`）：
 *   6. `download.primaryBase` / `download.fallbackBase` 存在，且只能是「协议://主机[:端口]」；
 *   7. 回退机必须走 https；两个 base 不许相同（回退要有意义）。
 *   分发地址**不进** `URL_FIELDS`：第 5 条要求三个端点同机，而分发机是另一台机器。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))

/** 配置文件的规范位置：仓库根的 `config/endpoints.json` */
export const ENDPOINTS_FILE = path.resolve(LIB_DIR, '..', '..', 'config', 'endpoints.json')

/** 三个地址字段（顺序即报错顺序；「三个端口同一台机器」指的就是它们） */
export const URL_FIELDS = ['chatBaseUrl', 'inviteBaseUrl', 'feedbackUrl']

/**
 * 分发地址字段（Issue #269，顺序即报错顺序）。
 *
 * 为什么不并进 `URL_FIELDS`：第 6 条校验要求「三个端点在同一台机器上」，而分发机是另一台机器
 * （清单 + `/apk/`）。并进去只会让「换分发机」把服务端配置一起改坏。
 */
export const DOWNLOAD_FIELDS = ['primaryBase', 'fallbackBase']

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isHostList = (value) => Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
const isPortList = (value) =>
  Array.isArray(value) && value.length > 0 && value.every((n) => Number.isInteger(n) && n > 0 && n < 65536)

/** 消费与支付端点禁止回退到的已废弃主机 / 端口（见 docs/sub2api-client-contract.md） */
// check-ip-allow：明确禁止 consume / pay 回退到已废弃旧主机 IP
const DEPRECATED_CONSUME_PAY_HOSTS = new Set(['140.210.13.146'])
const DEPRECATED_CONSUME_PAY_PORTS = new Set([60013])

/** 解析成 URL；解不开返回 null（校验里统一报错，调用方不用重复 try/catch） */
export const parseUrl = (value) => {
  if (!isNonEmptyString(value)) return null
  try {
    return new URL(value.trim())
  } catch {
    return null
  }
}

/** URL 的端口：没写时按协议补默认值（http 80 / https 443） */
export const portOf = (url) => (url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80)

/**
 * 校验分发地址 `download.*`（Issue #269），返回问题清单（空数组 = 通过）。
 *
 * 只校验「形态」与「互相不打架」：地址能不能真的下到东西是发布后的验证步骤，不在离线门禁里做。
 * 措辞会和 `check:endpoints` 的输出一起打给人看，所以写清「哪个字段、为什么」。
 */
export const validateDownload = (raw) => {
  const download = raw?.download
  if (typeof download !== 'object' || download === null || Array.isArray(download)) {
    return ['download 缺失：分发地址的唯一来源，必须给出 download.primaryBase / download.fallbackBase']
  }
  const problems = []
  const bases = new Map()
  for (const field of DOWNLOAD_FIELDS) {
    const value = download[field]
    const url = parseUrl(value)
    if (!url) {
      problems.push(`download.${field} 缺失或不是合法的绝对 URL：${JSON.stringify(value)}`)
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      problems.push(`download.${field} 必须是 http/https：${value}`)
      continue
    }
    // base 只能是「协议://主机[:端口]」：带路径/查询串/片段/凭据时，拼 /releases.json 与 /apk/ 都会拼错。
    // 末尾带 `/` 在 URL 层看不出来（pathname 同样是 '/'），按字符串判 —— 和 build.gradle 的
    // DL_BASE_PATTERN 对齐，避免「check:endpoints 绿、assembleRelease 红」。
    if (value.trim().endsWith('/')) {
      problems.push(`download.${field} 末尾不要带 /：${value}（拼 /releases.json 会变成 //releases.json）`)
      continue
    }
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      problems.push(`download.${field} 只能是「协议://主机[:端口]」，不许带路径/查询串/片段/凭据：${value}`)
      continue
    }
    bases.set(field, url)
  }
  const fallback = bases.get('fallbackBase')
  // 回退机承载所有历史版本的最后兜底，必须走 TLS；明文只允许出现在首选机
  if (fallback && fallback.protocol !== 'https:') {
    problems.push(`download.fallbackBase 必须走 https：${download.fallbackBase}（回退机是已发布版本的最后兜底）`)
  }
  const primary = bases.get('primaryBase')
  // 两个 base 相同 = 回退没有意义，还会让「首选失败才回退」白打一次同一台机器
  if (primary && fallback && primary.href === fallback.href) {
    problems.push(`download.primaryBase 与 download.fallbackBase 相同：${primary.href}（回退要有意义）`)
  }
  return problems
}

const urlIdentity = (url) => (url.origin && url.origin !== 'null' ? url.origin : url.href)

const validateServiceBaseUrl = (name, value, legacyHostSet, problems) => {
  const url = parseUrl(value)
  if (!url) {
    problems.push(`${name}.baseUrl 缺失或不是合法的绝对 URL：${JSON.stringify(value)}`)
    return null
  }
  const trimmed = value.trim()
  if (url.protocol !== 'https:') {
    problems.push(`${name}.baseUrl 必须走 https：${value}`)
  }
  if (trimmed.endsWith('/')) {
    problems.push(`${name}.baseUrl 末尾不要带 /：${value}`)
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password || trimmed.includes('?') || trimmed.includes('#')) {
    problems.push(`${name}.baseUrl 只能是「https://主机[:端口]」，不许带路径/查询串/片段/凭据：${value}`)
  }
  const hostname = url.hostname.toLowerCase()
  if (DEPRECATED_CONSUME_PAY_HOSTS.has(hostname)) {
    problems.push(`${name}.baseUrl 禁止使用已废弃主机 ${url.hostname}：${value}`)
  } else if (legacyHostSet.has(hostname)) {
    problems.push(`${name}.baseUrl 命中已下线主机 legacyHosts（${url.hostname}）：${value}`)
  }
  const port = portOf(url)
  if (DEPRECATED_CONSUME_PAY_PORTS.has(port)) {
    problems.push(`${name}.baseUrl 禁止使用已废弃端口 ${port}：${value}`)
  }
  return url
}

const validateTimeoutGroup = (name, timeoutMs, keys, problems) => {
  if (!isPlainObject(timeoutMs)) {
    problems.push(`${name}.timeoutMs 缺失或不是对象：必须配置 ${keys.join(' / ')} 正整数超时（毫秒）`)
    return
  }
  for (const key of keys) {
    const value = timeoutMs[key]
    if (!Number.isInteger(value) || value <= 0) {
      problems.push(`${name}.timeoutMs.${key} 必须是正整数：${JSON.stringify(value)}`)
    }
  }
}

/**
 * 校验 `consume.*` 与 `pay.*` 端点契约（docs/sub2api-client-contract.md），返回问题清单（空数组 = 通过）。
 * 规则：强制 HTTPS、严禁尾斜杠/路径/查询串/片段/凭据、consume/pay 同主机须 HTTPS 且 pay.sharedUpstream===true（含 :443 归一化）、
 * 禁止使用已废弃主机/端口及 legacyHosts、严格匹配 apiV1Prefix/gatewayPrefix、正整数 timeoutMs。
 */
export const validateConsumeAndPay = (raw) => {
  if (!isPlainObject(raw)) return ['配置不是 JSON 对象']
  const problems = []
  const legacyHostSet = new Set(
    Array.isArray(raw.legacyHosts) ? raw.legacyHosts.filter(isNonEmptyString).map((h) => h.trim().toLowerCase()) : [],
  )

  const hasConsume = isPlainObject(raw.consume)
  const hasPay = isPlainObject(raw.pay)
  if (!hasConsume) {
    problems.push('consume 缺失或不是对象：必须配置 consume.baseUrl / apiV1Prefix / gatewayPrefix / timeoutMs')
  }
  if (!hasPay) {
    problems.push('pay 缺失或不是对象：必须配置 pay.baseUrl / timeoutMs')
  }

  const consumeUrl = hasConsume ? validateServiceBaseUrl('consume', raw.consume.baseUrl, legacyHostSet, problems) : null
  const payUrl = hasPay ? validateServiceBaseUrl('pay', raw.pay.baseUrl, legacyHostSet, problems) : null

  // §6.3 第 3 条（已按服务端实证修订）：consume 与 pay 允许同主机——同一 nginx 反代到同一上游是正确拓扑，
  // 但必须同时满足：① 两端都是 HTTPS（http 同主机一律红）；② pay 块里显式声明 `sharedUpstream: true`
  // （「共享上游」声明，防止误把两者写成同一地址而无人确认）。HTTPS / 主机白名单 / 端口白名单规则不放宽。
  if (consumeUrl !== null && payUrl !== null) {
    // 归一化后比较（剥尾斜杠，忽略 :443）
    const normUrl = (u) => (typeof u === 'string' ? u.trim().replace(/\/$/, '').replace(/:443$/, '').toLowerCase() : String(u ?? ''))
    const normalizedConsume = normUrl(typeof raw.consume?.baseUrl === 'string' ? raw.consume.baseUrl : '')
    const normalizedPay = normUrl(typeof raw.pay?.baseUrl === 'string' ? raw.pay.baseUrl : '')
    if (normalizedConsume !== '' && normalizedConsume === normalizedPay) {
      if (consumeUrl.protocol !== 'https:' || payUrl.protocol !== 'https:') {
        problems.push('consume.baseUrl 与 pay.baseUrl 同主机时两者必须都是 https（§6.3 第 3 条）：' + normalizedConsume)
      }
      if (raw.pay.sharedUpstream !== true) {
        problems.push('consume.baseUrl 与 pay.baseUrl 同为 ' + normalizedConsume + '：同主机仅在 pay.sharedUpstream === true（声明「同一反代、同一上游」，§6.3 第 3 条）时允许；未声明按「职责混用」判红。')
      }
    }
  }

  if (hasConsume) {
    if (raw.consume.apiV1Prefix !== '/api/v1') {
      problems.push(`consume.apiV1Prefix 必须等于 '/api/v1'：${JSON.stringify(raw.consume.apiV1Prefix)}`)
    }
    if (raw.consume.gatewayPrefix !== '/v1') {
      problems.push(`consume.gatewayPrefix 必须等于 '/v1'：${JSON.stringify(raw.consume.gatewayPrefix)}`)
    }
    validateTimeoutGroup('consume', raw.consume.timeoutMs, ['read', 'write', 'redeem'], problems)
  }

  if (hasPay) {
    validateTimeoutGroup('pay', raw.pay.timeoutMs, ['read', 'write'], problems)
    if (raw.pay.cardShopUrl !== undefined) {
      if (!isNonEmptyString(raw.pay.cardShopUrl)) {
        problems.push(`pay.cardShopUrl 必须是非空 HTTPS URL：${JSON.stringify(raw.pay.cardShopUrl)}`)
      } else {
        const shopUrl = parseUrl(raw.pay.cardShopUrl.trim())
        if (!shopUrl || shopUrl.protocol !== 'https:' || shopUrl.username || shopUrl.password) {
          problems.push(`pay.cardShopUrl 必须是合法 HTTPS URL 且不得带凭据：${raw.pay.cardShopUrl}`)
        } else if (
          isHostList(raw.pay.checkoutAllowedHosts) &&
          !raw.pay.checkoutAllowedHosts.map((h) => h.trim()).includes(shopUrl.host)
        ) {
          problems.push(
            `pay.cardShopUrl 的主机 ${shopUrl.host} 不在 pay.checkoutAllowedHosts [${raw.pay.checkoutAllowedHosts.join(', ')}] 白名单内`,
          )
        }
      }
    }
  }

  return problems
}

/**
 * 校验一份端点配置，返回问题清单（空数组 = 通过）。
 * 每条问题的措辞会原样出现在门禁输出里，所以写清楚「哪个字段、哪份白名单」。
 */
export const validateEndpoints = (raw) => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['配置不是 JSON 对象']
  const problems = []

  // 1. 三个地址字段必须是绝对 http(s) URL
  const urls = new Map()
  for (const field of URL_FIELDS) {
    const url = parseUrl(raw[field])
    if (!url) {
      problems.push(`${field} 缺失或不是合法的绝对 URL：${JSON.stringify(raw[field])}`)
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      problems.push(`${field} 必须是 http/https：${raw[field]}`)
      continue
    }
    urls.set(field, url)
  }

  // 2. 名单字段的形状
  if (!isHostList(raw.allowedHosts)) problems.push('allowedHosts 必须是非空字符串数组（线上主机白名单）')
  if (!isHostList(raw.legacyHosts)) problems.push('legacyHosts 必须是非空字符串数组（已下线主机重写表）')
  if (!isPortList(raw.allowedPorts)) problems.push('allowedPorts 必须是非空整数数组（端口白名单）')

  // 3. 主机白名单：三个地址的主机都得在名单里
  if (isHostList(raw.allowedHosts)) {
    const allowed = new Set(raw.allowedHosts.map((h) => h.trim()))
    for (const [field, url] of urls) {
      if (!allowed.has(url.hostname)) {
        problems.push(
          `配置里的主机与白名单不一致：${field} 的主机 ${url.hostname} 不在 allowedHosts ` +
            `[${[...allowed].join(', ')}] 里（换机器要同时改地址与 allowedHosts）`
        )
      }
    }
  }

  // 4. 端口白名单：三个地址的端口都得在名单里（负向 2：只改端口不改白名单 → 红）
  if (isPortList(raw.allowedPorts)) {
    const allowed = new Set(raw.allowedPorts)
    for (const [field, url] of urls) {
      const port = portOf(url)
      if (!allowed.has(port)) {
        problems.push(
          `配置里的端口与白名单不一致：${field} 的端口 ${port} 不在 allowedPorts ` +
            `[${[...allowed].join(', ')}] 里（同一台机器开放的端口只在这个名单里登记一次）`
        )
      }
    }
  }

  // 5. 旧域名重写表与线上白名单不许重叠：一边是「要丢掉」，一边是「允许写死」
  if (isHostList(raw.allowedHosts) && isHostList(raw.legacyHosts)) {
    const allowed = new Set(raw.allowedHosts.map((h) => h.trim()))
    for (const host of raw.legacyHosts.map((h) => h.trim())) {
      if (allowed.has(host)) {
        problems.push(`legacyHosts 与 allowedHosts 重叠：${host} 既在「已下线」名单又在「线上白名单」里`)
      }
    }
  }

  // 6. 三个端口必须是同一台机器（本单的前提：一台机器、三个端口）
  if (urls.size === URL_FIELDS.length) {
    const hosts = [...new Set([...urls.values()].map((url) => url.hostname))]
    if (hosts.length > 1) {
      problems.push(
        `三个端点不在同一台机器上：${URL_FIELDS.map((field) => `${field}=${urls.get(field).hostname}`).join(', ')}` +
          '（确实要拆机器就先改 config/endpoints.json 与这条校验，并在这里写明理由）'
      )
    }
  }

  // 7. 分发地址（Issue #269）：形态与互不冲突，规则见 validateDownload
  problems.push(...validateDownload(raw))

  // 8. 消费与支付端点：HTTPS 强制、物理分离、禁止废弃主机/端口、前缀与正整数超时
  problems.push(...validateConsumeAndPay(raw))

  return problems
}
