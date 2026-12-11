// [layer: unit | 纯 Node，临时目录 | 耗时: <1s]
// issue #165：check:identity 把另一道门禁 scripts/check-config-single-source.mjs（它的 CFG-PKG 规则必须写出包名
// 才查得出包名）当违规，门禁之间互相误报。放行只许落在这一个文件上，不许变成对 scripts/ 的泛放行：
//   I1 本仓库真实树：scanIdentityLiterals 0 命中
//   I2 放行 check-config-single-source.mjs；但同目录别的脚本写包名仍然命中（不是泛放行）
//   I3 负向对照：src/ 新写一处包名字面量 → 命中；还原 → 0
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { scanIdentityLiterals } from '../../scripts/lib/appIdentity.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PKG = 'com.example.deepseekchat'

const withRoot = (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'identity-selfscan-'))
  try {
    mkdirSync(path.join(root, 'config'), { recursive: true })
    cpSync(path.join(REPO_ROOT, 'config/appIdentity.json'), path.join(root, 'config/appIdentity.json'))
    return fn(root, (rel, text) => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      writeFileSync(path.join(root, rel), text)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('I1 本仓库真实树：身份字面量 0 命中', () => {
  assert.deepEqual(scanIdentityLiterals(REPO_ROOT).map((hit) => `${hit.file}:${hit.line}`), [])
})

test('I2 放行 check-config-single-source.mjs，但不是泛放行 scripts/', () => {
  withRoot((root, put) => {
    put('scripts/check-config-single-source.mjs', `const PACKAGE_IDS = ['${PKG}']\n`)
    assert.deepEqual(scanIdentityLiterals(root), [])
    put('scripts/some-other-gate.mjs', `const PKG = '${PKG}'\n`)
    assert.deepEqual(scanIdentityLiterals(root).map((hit) => hit.file), ['scripts/some-other-gate.mjs'])
  })
})

test('I3 负向对照：src/ 新写包名字面量 → 命中；删掉 → 0', () => {
  withRoot((root, put) => {
    put('src/x.ts', `export const id = '${PKG}'\n`)
    assert.deepEqual(scanIdentityLiterals(root).map((hit) => hit.file), ['src/x.ts'])
    put('src/x.ts', 'export const id = 1\n')
    assert.deepEqual(scanIdentityLiterals(root), [])
  })
})
