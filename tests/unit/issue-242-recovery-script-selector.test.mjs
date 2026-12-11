// [layer: unit | 纯 Node 文件系统检查 | 耗时: <1s]
// Issue #242: recovery selectors must resolve to existing tests. A stale selector
// used to leave the crypto coverage unrun after earlier recovery suites passed.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const script = pkg.scripts?.['test:recovery']
const files = readdirSync(path.join(ROOT, 'tests/unit')).filter((file) => file.endsWith('.test.mjs'))

const selectors = [...(script ?? '').matchAll(/--only\s+([^\s&]+)/g)].map((match) => match[1])

test('test:recovery selectors all match real unit tests, including snapshot crypto suites', () => {
  assert.equal(typeof script, 'string', 'package.json must define test:recovery')
  assert.ok(selectors.length > 0, 'test:recovery must select unit test files')
  for (const selector of selectors) {
    assert.ok(
      files.some((file) => file.includes(selector)),
      `test:recovery selector --only ${selector} matches no tests/unit/*.test.mjs file`,
    )
  }
  assert.ok(files.includes('r2crypto-capability.test.mjs'), 'the current backup crypto capability suite must exist')
  assert.ok(files.includes('first-run-backup-restore-table.test.mjs'), 'the current restore table suite must exist')
  assert.ok(selectors.includes('r2crypto-capability'), 'test:recovery must select r2crypto-capability')
  assert.ok(selectors.includes('first-run-backup-restore-table'), 'test:recovery must select first-run-backup-restore-table')
  assert.equal(selectors.includes('w5-snapshot-crypto'), false, 'removed legacy selector must not return')
  assert.equal(selectors.includes('w8-00-crypto-default-regression'), false, 'removed legacy selector must not return')
})
