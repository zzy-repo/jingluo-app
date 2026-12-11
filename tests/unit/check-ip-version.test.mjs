// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// `pnpm run check:ip` 的判定规则自测（scripts/check-hardcoded-ip.mjs + scripts/lib/hardcodedIpAudit.mjs）。
//
// 背景：四段点分十进制的**版本号**（模拟器 35.1.2.0、Chrome 120.0.6099.230）和 IPv4 语法上完全一样，
// 段范围校验也救不了，所以门禁加了一条「版本语境豁免」。这条豁免最容易走宽成漏报，所以这里两头都钉：
//   1. 版本号不该报（注释 / 字符串 / 文档风格三种位置）；
//   2. 真写死的公网地址必须照报 —— 包括写在注释里的，以及「版本号 + 真地址」混写在一行的。
//
// #274 收窄了「线上地址白名单」的豁免范围：白名单主机（config/endpoints.json 的 allowedHosts）
// 只在**注释行**里放过；代码行里再写一次地址照样报（地址只能来自配置），见最后一个用例。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 文档保留段会在白名单判定之前被豁免，因此用非豁免 IPv4 作为纯文本输入。
const allowedIp = ['11', '22', '33', '44'].join('.')
const otherIp = ['12', '23', '34', '45'].join('.')
const baseUrl = `https://${allowedIp}`
let scanText
let isVersionContext
let fixtureRoot

before(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'check-ip-version-'))
  const lib = join(fixtureRoot, 'scripts', 'lib')
  mkdirSync(lib, { recursive: true })
  mkdirSync(join(fixtureRoot, 'config'))
  // 原样加载门禁和配置读取器，让相对路径指向这份固定夹具。
  for (const name of ['hardcodedIpAudit.mjs', 'endpoints.mjs', 'endpointsSchema.mjs', 'textLines.mjs']) {
    copyFileSync(new URL(`../../scripts/lib/${name}`, import.meta.url), join(lib, name))
  }
  writeFileSync(join(fixtureRoot, 'config', 'endpoints.json'), JSON.stringify({
    chatBaseUrl: baseUrl,
    inviteBaseUrl: baseUrl,
    feedbackUrl: `${baseUrl}/feedback`,
    allowedHosts: [allowedIp],
    allowedPorts: [443],
    legacyHosts: ['legacy.example.invalid'],
    download: {
      primaryBase: 'https://primary.example.invalid',
      fallbackBase: 'https://fallback.example.invalid',
    },
    consume: {
      baseUrl: 'https://consume.example.invalid',
      apiV1Prefix: '/api/v1',
      gatewayPrefix: '/v1',
      timeoutMs: { read: 1000, write: 1000, redeem: 1000 },
    },
    pay: {
      baseUrl: 'https://pay.example.invalid',
      timeoutMs: { read: 1000, write: 1000 },
    },
  }))
  const audit = await import(pathToFileURL(join(lib, 'hardcodedIpAudit.mjs')).href)
  scanText = audit.scanText
  isVersionContext = audit.isVersionContext
})

after(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
})

const ips = (text) => scanText(text).map((hit) => `${hit.line}:${hit.ip}`)

test('check:ip 版本号不算写死 IP：模拟器版本号写在注释里', () => {
  // 这一行就是当初把门禁打红的原文（scripts/compat/lib/device.mjs 第 7 行）
  const line =
    '//   - 模拟器固定用 SDK 里现有的 35.1.2.0（不要升级，`emulator-37.2.13.bak` 是留给别人的备份）；'
  assert.deepEqual(ips(line), [])
})

test('check:ip 版本号不算写死 IP：字符串字面量与模板串', () => {
  assert.deepEqual(ips("export const EMULATOR_VERSION = '35.1.2.0'"), [])
  assert.deepEqual(ips('const CHROME_VERSION = "120.0.6099.230"'), [])
  assert.deepEqual(ips('const label = `WebView version ${WEBVIEW_VERSION ?? "35.1.2.0"}`'), [])
})

test('check:ip 版本号不算写死 IP：README 风格的注释与 AVD 名', () => {
  assert.deepEqual(ips('<!-- 模拟器版本 35.1.2.0，取证矩阵见下 -->'), [])
  // AVD 名（compat-api26 …）不是四段点分十进制，本来就不该进候选
  assert.deepEqual(ips('SERIAL=emulator-5554 AVD=compat-api26/28/29/30/31'), [])
})

test('check:ip 版本语境有主机/地址语义词时作废：注释里的真 IP 照报', () => {
  assert.deepEqual(ips('// 生产环境 62.106.70.167'), ['1:62.106.70.167'])
  assert.deepEqual(ips('// 服务器版本 1.2.3.4'), ['1:1.2.3.4'])
  assert.deepEqual(ips('// host: 62.106.70.167'), ['1:62.106.70.167'])
  assert.deepEqual(
    scanText(`// webview 版本迁移：${otherIp} -> ${allowedIp}`),
    [{ line: 1, ip: otherIp, reason: 'hardcoded' }],
  )
  // check-endpoints-allow：规则自测必须喂地址字面量，才能证明「写进去会红」
  assert.deepEqual(ips('// 旧机 8.8.8.8 已下线，webview 版本另说'), ['1:8.8.8.8'])
  // 代价（明知并接受）：「迁移 + 版本号」混写的行，版本号也会被一并报出来，用 check-ip-allow 拆开
  assert.deepEqual(ips('// 迁移：模拟器版本 35.1.2.0'), ['1:35.1.2.0'])
})

test('check:ip 代码里写死的地址照报（版本语境豁免不能放过它）', () => {
  assert.deepEqual(ips("const HOST = '1.2.3.4'"), ['1:1.2.3.4'])
  assert.deepEqual(ips("const API = '62.106.70.167'"), ['1:62.106.70.167'])
  assert.deepEqual(ips('fetch("http://62.106.70.167/v1/chat")'), ['1:62.106.70.167'])
  assert.deepEqual(ips("export const BASE_URL = '8.8.8.8'"), ['1:8.8.8.8'])
})

test('check:ip 一行里列两个版本号不误报（版本区间 / 差分）', () => {
  assert.deepEqual(ips('// build 35.1.2.0 → 37.2.13.0 的差分只看渲染'), [])
  assert.deepEqual(ips('// 模拟器版本 35.1.2.0 / 37.2.13.0 两档'), [])
})

test('check:ip 白名单主机：注释行放过、代码行照报（#274 收窄），保留段豁免不变', () => {
  assert.deepEqual(ips(`// 对话上游在 ${allowedIp}:443`), [])
  assert.deepEqual(ips(` * 邀请服务 ${baseUrl}`), [])

  const codeHit = [{ line: 1, ip: allowedIp, reason: 'allowed-host-in-code' }]
  assert.deepEqual(scanText(`const host = '${allowedIp}'`), codeHit)
  assert.deepEqual(scanText(`export const INVITE_API_BASE = '${baseUrl}'`), codeHit)
  assert.deepEqual(scanText(`const host = '${allowedIp}' // 线上主机`), codeHit)

  // 保留段 / 回环与之前一致
  assert.deepEqual(ips("const HOST = '127.0.0.1'"), [])
  assert.deepEqual(ips("const HOST = '192.168.1.10'"), [])
  assert.deepEqual(ips("const HOST = '169.254.1.1'"), [])
  assert.deepEqual(ips("const HOST = '100.64.0.1'"), [])
  assert.deepEqual(ips("const HOST = '203.0.113.9'"), []) // RFC 5737 TEST-NET-3：保留测试段
  assert.deepEqual(ips("const HOST = '198.51.100.7'"), []) // RFC 5737 TEST-NET-2
})

test('check:ip 行内 check-ip-allow 豁免仍然生效（本行与上一行）', () => {
  assert.deepEqual(ips("const OLD = '62.106.70.167' // check-ip-allow：已下线主机名单"), [])
  assert.deepEqual(ips('// check-ip-allow：下面是下线主机名单\n  "62.106.70.167",'), [])
})

test('check:ip 行号从 1 起、按出现顺序', () => {
  const text = ['export const A = 1', "const x = '8.8.8.8'", '', "const y = '9.9.9.9'"].join('\n')
  assert.deepEqual(ips(text), ['2:8.8.8.8', '4:9.9.9.9'])
})

test('check:ip 二进制（含 NUL）与空文本不产生命中', () => {
  assert.deepEqual(ips("const x = '8.8.8.8'\u0000"), [])
  assert.deepEqual(ips(''), [])
})

test('check:ip 版本语境判定：版本词有、主机词无', () => {
  assert.equal(isVersionContext('// 模拟器版本 35.1.2.0'), true)
  assert.equal(isVersionContext('const EMULATOR_VERSION = "35.1.2.0"'), true)
  assert.equal(isVersionContext('// 生产环境 62.106.70.167'), false)
  assert.equal(isVersionContext('// version 62.106.70.167 (server)'), false)
  // 上一行是版本行、本行只有一个候选时也算版本语境
  assert.equal(isVersionContext('  35.1.2.0', '// 模拟器版本：'), true)
})
