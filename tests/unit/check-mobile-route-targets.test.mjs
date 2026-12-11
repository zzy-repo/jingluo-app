// [layer: unit | 纯 Node，临时目录 | 耗时: <1s]
// #53 复验：check:mobile-routes 以前只认 `router.push/replace/...('/x')`；apps/mobile/app/index.tsx 用本地包装
// `go('/settings')` 导航，字面量藏在包装后面 → 笔误 `go('/setting')` 本地与 CI 都零报错。现在 `go('/x')` 也被扫。
//   R1 正例：go('/settings') 落在路由树上 → exit 0
//   R2 负向对照：go('/setting') → exit 1 并点名文件:行；还原 → exit 0
//   R3 不误吃：`foo.go('/nope')` / `ago('/nope')` 不是导航 → exit 0（证明 R2 的红来自 go 本身，不是恒红）
//   R4 router.push 的既有覆盖仍在（负向对照）
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const withTree = (indexSource, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-routes-'))
  try {
    mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    cpSync(path.join(REPO, 'scripts/check-mobile-route-targets.mjs'), path.join(dir, 'scripts/check-mobile-route-targets.mjs'))
    mkdirSync(path.join(dir, 'apps/mobile/app/(main)'), { recursive: true })
    mkdirSync(path.join(dir, 'apps/mobile/src'), { recursive: true })
    writeFileSync(path.join(dir, 'apps/mobile/app/(main)/settings.tsx'), 'export default () => null\n')
    writeFileSync(path.join(dir, 'apps/mobile/app/index.tsx'), indexSource)
    const run = () => {
      const r = spawnSync(process.execPath, [path.join(dir, 'scripts/check-mobile-route-targets.mjs')], { cwd: dir, encoding: 'utf8' })
      return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
    }
    return fn(run)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('R1 正例：go(\'/settings\') 落在路由树上 → exit 0，且被计入检查', () => {
  withTree("const go = (h) => h\nexport const a = () => go('/settings')\n", (run) => {
    const { status, out } = run()
    assert.equal(status, 0, out)
    assert.match(out, /1 条字面量导航目标/)
  })
})

test('R2 负向对照：go(\'/setting\') → exit 1 并点名文件:行；改回 → exit 0', () => {
  withTree("const go = (h) => h\nexport const a = () => go('/setting')\n", (run) => {
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /apps\/mobile\/app\/index\.tsx:2\s+→\s+\/setting/)
  })
  withTree("const go = (h) => h\nexport const a = () => go('/settings')\n", (run) => assert.equal(run().status, 0))
})

test('R3 不误吃：foo.go(...) / ago(...) 不是导航目标', () => {
  withTree("export const a = (foo, ago) => [foo.go('/nope'), ago('/nope')]\n", (run) => {
    const { status, out } = run()
    assert.equal(status, 0, out)
  })
})

test('R4 负向对照：router.push 的既有覆盖仍然在', () => {
  withTree("export const a = (router) => router.push('/logn')\n", (run) => {
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /\/logn/)
  })
})
