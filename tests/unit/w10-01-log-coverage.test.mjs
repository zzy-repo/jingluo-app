// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W10-01：`check-log-coverage.mjs` 真实仓库全绿与负向自检验证（母单 #301 / 维度 1、2、9）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { ROOT } from '../helpers/dom-env.mjs'

const runCoverage = (args = []) =>
  spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-log-coverage.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  })

test('真仓：check-log-coverage.mjs exit 0（R1 死枚举 / R2 关键链路 / R3 meta 均通过）', () => {
  const result = runCoverage()
  assert.equal(result.status, 0, `门禁必须 exit 0，实际 ${result.status}\n${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /埋点覆盖面门禁通过/, '输出应明确打印通过标记')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /关键链路缺埋点/, 'R2 不许报缺埋点')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /只有 \d+ 个键/, 'R3 不许有 meta 贫瘠')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /基线失效/, 'R3 不许有失效登记')
})

test('负向自检：check-log-coverage.mjs --selftest exit 0', () => {
  const result = runCoverage(['--selftest'])
  assert.equal(result.status, 0, `--selftest 必须 exit 0，实际 ${result.status}\n${result.stdout}${result.stderr}`)
})
