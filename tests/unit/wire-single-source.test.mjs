// [layer: unit | 依赖: 无（纯 Node，零网络） | 耗时: <2s]
//
// 线上契约单一真源守卫：**生产代码里不许再出现 `/api/...` 路径字面量**，也不许有人手写刷新请求体。
//
// 背景：认证与消费端点曾被三份网关各抄一份，漂移出两个线上故障——
//   · 刷新请求体键名 `RefreshToken`（服务端要 `refresh_token`）⇒ 400，登录态过期后无法续期；
//   · `/api/plans` `/api/orders` `/api/card/trail` ⇒ 线上 404。
// 现在路径与键名只允许出现在 packages/contracts/src/{authWire,consumeEndpoints}.ts。
//
//   [1] 扫生产源码：除契约包外，不许有 `'/api/...'` 形式的路径字面量
//   [2] 不许出现 PascalCase 的刷新请求体键 `RefreshToken:`
//   [3] 契约本身：刷新请求体键名是 snake_case，且 RETIRED 路径与活路径不重叠
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOTS = ['src', 'packages/account/src', 'packages/billing/src', 'apps/mobile/src', 'apps/mobile/app']
// 允许保留字面量的少数位置（理由逐条写明）
const ALLOWED = [
  /^packages\/contracts\//, // 唯一真源本身
  /^apps\/mobile\/src\/presentation\/settings\/shareLinkImport\.ts$/, // /api/v0/share/content：分享内容端点，不属认证/消费域，另一个后端
]

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '__tests__', 'dist'].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p.replace(/\\/g, '/'))
  }
  return out
}

const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const files = ROOTS.flatMap((r) => walk(r)).filter((f) => !ALLOWED.some((re) => re.test(f)))

test('[1] 生产代码没有 /api/ 路径字面量（路径只许来自 @jingluo/contracts）', () => {
  const hits = []
  for (const f of files) {
    const lines = codeOnly(fs.readFileSync(f, 'utf8')).split('\n')
    lines.forEach((line, i) => {
      if (/['"`]\/api\//.test(line)) hits.push(`${f}:${i + 1}  ${line.trim().slice(0, 100)}`)
    })
  }
  assert.deepEqual(hits, [], `发现写死的路径字面量，请改从 @jingluo/contracts/{authWire,consumeEndpoints} 取：\n${hits.join('\n')}`)
})

test('[2] 没有人手写 PascalCase 的刷新请求体键', () => {
  const hits = files.filter((f) => /\bRefreshToken\s*:/.test(codeOnly(fs.readFileSync(f, 'utf8'))))
  assert.deepEqual(hits, [], '刷新请求体必须走 buildRefreshTokenRequest（键名 refresh_token）')
})

test('[3] 契约自身：刷新键名 snake_case；退役路径不与活路径重叠', async () => {
  const wire = await loadTsModule('packages/contracts/src/authWire.ts')
  const eps = await loadTsModule('packages/contracts/src/consumeEndpoints.ts')
  assert.deepEqual(Object.keys(wire.buildRefreshTokenRequest('t')), ['refresh_token'])
  assert.equal(wire.buildRefreshTokenRequest('t').refresh_token, 't')
  const live = new Set(Object.values(eps.CONSUME_PATHS))
  for (const dead of Object.values(eps.RETIRED_CONSUME_PATHS)) {
    assert.equal(live.has(dead), false, `退役路径 ${dead} 不许同时出现在活路径里`)
  }
})
