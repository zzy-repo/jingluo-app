// [layer: unit | 纯 Node，临时目录里复制脚本 + 它读的 10 个文件 | 耗时: <1s]
// issue #163：规则 ⑤（公开 API 地址默认值多处一致）的 metro 那一处，#64 按字面量 `g.__API_ORIGIN__ = "…"` 写正则，
// #65 把 metro.config.js 改成 `loadBuildGlobals({ __API_ORIGIN__: '…' })` 之后正则匹配不到 → 正例就红，
// 「6 处同值副本」守卫等于没生效。现在读 loadBuildGlobals 入参里的字面量：
//   O1 真实树：exit 0，且 4 处一致（rspack.config.ts 已随老 Web 壳在 4fbb5ca0 删除，读数从 6 处降到 4 处）
//   O2 负向对照：改 metro 那一处的值 → exit 1 并点名 metro.config.js；还原 → exit 0
//   O3 负向对照：metro 里这个字面量被删 / 改写法 → exit 1「解析不出」（不许静默少比一处）
//   O4 负向对照：改另一处（babel）也红，证明比对不是只盯 metro
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const INPUTS = [
  'scripts/check-config-parity.mjs',
  'config/endpoints.json',
  'config/appIdentity.json',
  'package.json',
  'packages/app-config/src/schema.ts',
  'packages/app-config/src/runtime.ts',
  'packages/app-config/src/app-config.test.ts',
  'apps/mobile/babel.config.js',
  'apps/mobile/metro.config.js',
  'apps/mobile/src/presentation/models/ModelsScreen.tsx',
]

const withTree = (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cfg-parity-'))
  try {
    for (const rel of INPUTS) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      cpSync(path.join(REPO, rel), path.join(dir, rel))
    }
    const run = () => {
      const r = spawnSync(process.execPath, [path.join(dir, 'scripts/check-config-parity.mjs')], { cwd: dir, encoding: 'utf8' })
      return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
    }
    const edit = (rel, fn2) => {
      const file = path.join(dir, rel)
      const before = readFileSync(file, 'utf8')
      const after = fn2(before)
      assert.notEqual(after, before, `夹具没改动：${rel}`)
      writeFileSync(file, after)
    }
    return fn({ dir, run, edit })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('O1 真实树：规则 ⑤ 正例 exit 0，4 处一致', () => {
  withTree(({ run }) => {
    const { status, out } = run()
    assert.equal(status, 0, out)
    // 真值 4 处：公开 API 默认地址现存 4 份副本（rspack.config.ts 已于 4fbb5ca0 随老壳删除）
    assert.match(out, /在 4 处一致/)
  })
})

test('O2 负向对照：改 metro.config.js 的 __API_ORIGIN__ → exit 1 并点名；还原 → exit 0', () => {
  withTree(({ run, edit }) => {
    edit('apps/mobile/metro.config.js', (text) => text.replace(/(__API_ORIGIN__:\s*')[^']+(')/, '$1https://drift.invalid$2'))
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /公开 API 地址默认值不一致/)
    assert.match(out, /metro\.config\.js[^\n]*= https:\/\/drift\.invalid/)
  })
  withTree(({ run }) => assert.equal(run().status, 0))
})

test('O3 负向对照：metro 里解析不出这个字面量 → exit 1「解析不出」，不许静默少比一处', () => {
  withTree(({ run, edit }) => {
    edit('apps/mobile/metro.config.js', (text) => text.replace(/__API_ORIGIN__:\s*'[^']+'/, '__API_ORIGIN__: process.env.X'))
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /metro\.config\.js 里解析不出/)
  })
})

test('O4 负向对照：改 babel 那一处也红（比对不是只盯 metro）', () => {
  withTree(({ run, edit }) => {
    edit('apps/mobile/babel.config.js', (text) => text.replace(/(__API_ORIGIN__\s*:\s*')[^']+(')/, '$1https://drift.invalid$2'))
    const { status, out } = run()
    assert.equal(status, 1, out)
    assert.match(out, /babel\.config\.js/)
  })
})
