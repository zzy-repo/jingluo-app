#!/usr/bin/env node
/**
 * check-consume-api.mjs —— 消费与支付接口契约门禁（docs/sub2api-client-contract.md §3.7, §6.5, §7）。
 *
 * 强制校验：
 *   1. CONSUME-CONFIG：校验 `config/endpoints.json` 的 `consume.*` 与 `pay.*` 契约（`validateConsumeAndPay`）。
 *   2. CONSUME-LITERAL-HOST：禁止在受控代码里硬编码旧/禁止域名、IP、端口及配置的 `consume/pay` 主机/origin。
 *   3. CONSUME-FORBIDDEN-PATH：禁止调用契约 §3.7 幻觉/禁止端点（`/api/v1/orders`、`/api/v1/payment/` 等）。
 *   4. CONSUME-KEY-IN-QUERY：禁止在 query string 携带 `key=` / `api_key=`（`.well-known` 除外）。
 *   5. CONSUME-LEGACY-PAY-BRIDGE：禁止 `apps/mobile/` 引用旧支付桥 `services/ours/useCases`。
 *
 * 用法：
 *   node scripts/check-consume-api.mjs [--root <dir>] [--report]
 *
 * 退出码：
 *   0  通过（或 `--report` 模式）
 *   1  发现至少一处违规
 *   2  用法错误或 `config/endpoints.json` 读取/解析失败
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateConsumeAndPay } from './lib/endpointsSchema.mjs'
import { isCommentOnlyLine } from './lib/textLines.mjs'

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SCAN_DIRS = ['packages/account/src', 'packages/billing/src', 'apps/mobile/app', 'apps/mobile/src']

const SKIP_DIRS = new Set([
  'node_modules',
  '__tests__',
  '.git',
  'dist',
  'dist-standard',
  'dist-scroll',
  'dist-internal',
  '.workflow-lite',
  'coverage',
])

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'])
const TEST_FILE_RE = /\.test\.[^.]+$/i
const ALLOW_MARK_RE = /check-consume-api-allow:\s*(?!\*\/)\S/

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// check-endpoints-allow: 消费门禁规则需要内置禁止的旧主机匹配模式
const STATIC_LITERAL_HOST_RULES = [
  { label: 'https?://apia.ecsafe.cn', re: /https?:\/\/apia\.ecsafe\.cn/i },
  { label: 'https?://api.nekoai.com.cn', re: /https?:\/\/api\.nekoai\.com\.cn/i },
  // check-ip-allow: 消费门禁规则需要内置禁止的旧主机 IP
  { label: '140.210.13.146', re: /(?<![\d.])140\.210\.13\.146(?![\d.])/ },
  { label: ':60013', re: /:60013(?![\d])/ },
]

const FORBIDDEN_PATHS = [
  '/api/v1/orders',
  '/api/v1/payment/',
  '/api/v1/device/',
  '/api/v1/balance',
  '/api/v1/invite/redeem',
  '/api/v1/keys/rotate',
  '/api/v1/email/status',
  '/api/v1/user/points',
  '/api/v1/quota',
  '/v1/credits',
  '/api/v1/admin/',
  '/api/v1/legacy/claim',
]

const FORBIDDEN_PATH_RULES = [
  ...FORBIDDEN_PATHS.filter((p) => p !== '/api/v1/payment/').map((forbiddenPath) => ({
    label: forbiddenPath,
    re: new RegExp(
      `${escapeRegExp(forbiddenPath)}${forbiddenPath.endsWith('/') ? '' : '(?![a-zA-Z0-9_-])'}`,
    ),
  })),
  // 允许只读购卡历史 GET /api/v1/payment/orders/my，继续拦截所有其他 /api/v1/payment/* 写单/回调路径
  {
    label: '/api/v1/payment/',
    re: /\/api\/v1\/payment\/(?!orders\/my(?![a-zA-Z0-9_/-]))/,
  },
]

const KEY_IN_QUERY_RE = /[?&](?:api_)?key=/i
const WELL_KNOWN_RE = /\.well-known/i
const LEGACY_PAY_BRIDGE_TOKEN = 'services/ours/useCases'

const parseArgs = (argv) => {
  let rootDir = DEFAULT_ROOT
  let reportOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--report') {
      reportOnly = true
      continue
    }
    if (arg === '--root') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        throw new Error('--root requires a directory argument')
      }
      rootDir = path.resolve(next)
      i += 1
      continue
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length)
      if (!value) {
        throw new Error('--root requires a directory argument')
      }
      rootDir = path.resolve(value)
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return { rootDir, reportOnly }
}

const toPosixRel = (rootDir, fullPath) => path.relative(rootDir, fullPath).split(path.sep).join('/')

const collectCodeFiles = (dir, out) => {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectCodeFiles(full, out)
      continue
    }
    if (!entry.isFile()) continue
    if (TEST_FILE_RE.test(entry.name)) continue
    if (!CODE_EXT.has(path.extname(entry.name).toLowerCase())) continue
    out.push(full)
  }
}

const readLines = (file) => {
  try {
    const text = readFileSync(file, 'utf8')
    if (text.includes('\u0000')) return []
    return text.split(/\r?\n/)
  } catch {
    return []
  }
}

const buildDynamicHostRules = (raw) => {
  const rules = []
  const seen = new Set()

  for (const baseUrl of [raw?.consume?.baseUrl, raw?.pay?.baseUrl]) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') continue
    try {
      const url = new URL(baseUrl.trim())
      if (url.origin && url.origin !== 'null' && !seen.has(`origin:${url.origin.toLowerCase()}`)) {
        seen.add(`origin:${url.origin.toLowerCase()}`)
        rules.push({
          label: url.origin,
          re: new RegExp(escapeRegExp(url.origin), 'i'),
        })
      }
      if (url.hostname && !seen.has(`host:${url.hostname.toLowerCase()}`)) {
        seen.add(`host:${url.hostname.toLowerCase()}`)
        rules.push({
          label: url.hostname,
          re: new RegExp(`(?<![a-zA-Z0-9.-])${escapeRegExp(url.hostname)}(?![a-zA-Z0-9.-])`, 'i'),
        })
      }
    } catch {
      // Invalid URL already reported by validateConsumeAndPay
    }
  }

  return rules
}

const scanLine = (line, relFile, literalHostRules) => {
  const hits = []

  for (const rule of literalHostRules) {
    if (rule.re.test(line)) {
      hits.push({
        ruleId: 'CONSUME-LITERAL-HOST',
        message: `禁止在代码中硬编码消费/支付主机或地址 (${rule.label})，请从 @jingluo/app-config 或运行时注入读取`,
      })
      break
    }
  }

  for (const rule of FORBIDDEN_PATH_RULES) {
    if (rule.re.test(line)) {
      hits.push({
        ruleId: 'CONSUME-FORBIDDEN-PATH',
        message: `命中契约 §3.7 禁止/幻觉端点 (${rule.label})，请对照 docs/sub2api-client-contract.md §3 白名单`,
      })
      break
    }
  }

  if (KEY_IN_QUERY_RE.test(line) && !WELL_KNOWN_RE.test(line)) {
    hits.push({
      ruleId: 'CONSUME-KEY-IN-QUERY',
      message: '禁止在 URL query string 中传递 key/api_key（仅允许认证头，.well-known 除外）',
    })
  }

  if (relFile.startsWith('apps/mobile/') && line.includes(LEGACY_PAY_BRIDGE_TOKEN)) {
    hits.push({
      ruleId: 'CONSUME-LEGACY-PAY-BRIDGE',
      message: `apps/mobile/ 禁止引用旧支付桥 ${LEGACY_PAY_BRIDGE_TOKEN}`,
    })
  }

  return hits
}

const main = () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`参数错误：${error instanceof Error ? error.message : String(error)}`)
    console.error('用法：node scripts/check-consume-api.mjs [--root <dir>] [--report]')
    process.exit(2)
  }

  const { rootDir, reportOnly } = options
  const endpointsPath = path.join(rootDir, 'config', 'endpoints.json')

  let raw
  try {
    raw = JSON.parse(readFileSync(endpointsPath, 'utf8'))
  } catch (error) {
    console.error(`读取 ${toPosixRel(rootDir, endpointsPath)} 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }

  const violations = []
  const configRel = toPosixRel(rootDir, endpointsPath)
  for (const problem of validateConsumeAndPay(raw)) {
    violations.push({
      location: configRel,
      ruleId: 'CONSUME-CONFIG',
      message: problem,
    })
  }

  const literalHostRules = [...STATIC_LITERAL_HOST_RULES, ...buildDynamicHostRules(raw)]

  const files = []
  for (const dir of SCAN_DIRS) {
    collectCodeFiles(path.join(rootDir, dir), files)
  }
  files.sort((a, b) => toPosixRel(rootDir, a).localeCompare(toPosixRel(rootDir, b)))

  for (const file of files) {
    const relFile = toPosixRel(rootDir, file)
    const lines = readLines(file)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const prevLine = i > 0 ? lines[i - 1] : ''
      if (isCommentOnlyLine(line)) continue
      if (ALLOW_MARK_RE.test(line) || ALLOW_MARK_RE.test(prevLine)) continue

      for (const hit of scanLine(line, relFile, literalHostRules)) {
        violations.push({
          location: `${relFile}:${i + 1}`,
          ruleId: hit.ruleId,
          message: hit.message,
        })
      }
    }
  }

  if (violations.length === 0) {
    console.log(
      `消费/支付接口契约门禁通过：检查了 ${configRel} 与 ${files.length} 个代码文件` +
        `（${SCAN_DIRS.join(' / ')}），违规 0 处。`,
    )
    process.exit(0)
  }

  const print = reportOnly ? console.log : console.error
  print(`消费/支付接口契约门禁发现 ${violations.length} 处违规：`)
  for (const v of violations) {
    print(`  ${v.location}: [${v.ruleId}] ${v.message}`)
  }

  if (reportOnly) {
    print('\n（--report 模式：已记录以上命中，退出码 0）')
    process.exit(0)
  }

  process.exit(1)
}

main()
