// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W7-6 / G-PERF：`scripts/perf-bench.mjs`（17 §11.2 `test:perf`）的**合同**用例。
//
// 这里断言的是「工具还能用」，**不是**性能达标：
//   - 脚本能跑通（退出码 0），stdout 是可解析的 JSON；
//   - JSON 结构合规：五条路径齐全、每项标 evidenceLevel: 'L0-node'、notCovered / notRun 齐全、
//     conclusion.status 明确是 NOT_RUN（本脚本**不得**把 G-PERF 变绿）；
//   - 每条路径样本数 ≥ 20、分位数自洽（min ≤ P50 ≤ P95 ≤ max）、每条路径都有非零耗时；
//   - `--only` 真的过滤（只跑一条，而不是跑完全量再筛输出）。
//
// **故意不断言任何绝对耗时阈值**：同一份代码在 CI 与开发机上差好几倍，
// 写死「P50 ≤ 50ms」只会换来一个跟实现无关的假红。阈值判定属 G-PERF 真机项，现在全部 NOT_RUN。
//
//   node tests/unit/w7-perf-bench.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT = path.join(ROOT, 'scripts/perf-bench.mjs')

/** 五条路径的 id（顺序即脚本里的执行顺序）。缺一条就说明有人删掉了基准。 */
const PATH_IDS = ['archive-package', 'sse-decode', 'context-window-trim']
/** 必须显式声明「没覆盖」的三项真机口径（16 §10 的门槛只能真机量）。 */
const REQUIRED_NOT_COVERED = ['真机 UI 帧率', '真机 IO', '低端机 PBKDF2']
/** 样本量下限：< 20 的样本报 P95 没有意义（17 §11.3 要求「原始指标」）。 */
const MIN_SAMPLES = 20

const runBench = (args) => {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

const parseReport = (run) => {
  assert.equal(run.error, undefined, `脚本无法启动：${run.error?.message ?? ''}`)
  assert.equal(run.status, 0, `脚本应以 0 退出，实际 ${run.status}\nstderr:\n${run.stderr.slice(-4000)}`)
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch (error) {
    assert.fail(`stdout 不是合法 JSON（${error.message}）：\n${run.stdout.slice(0, 2000)}`)
  }
  return report
}

/** 全量跑一次，后面的用例共用（脚本约 3–5s，含热机）。 */
const fullRun = parseReport(runBench(['--json', '--samples', String(MIN_SAMPLES)]))

test('脚本入口存在', () => {
  assert.ok(existsSync(SCRIPT), `缺少 scripts/perf-bench.mjs（17 §11.2 test:perf）`)
})

test('JSON 顶层结构合规：L0 定级 + 真机项 NOT_RUN', () => {
  assert.equal(fullRun.tool, 'perf-bench')
  assert.ok(Number.isInteger(fullRun.schemaVersion), 'schemaVersion 必须是整数')
  assert.equal(fullRun.evidenceLevel, 'L0-node', '每条结果都必须是 L0-node（不得冒充真机证据）')

  for (const item of REQUIRED_NOT_COVERED) {
    assert.ok(
      fullRun.notCovered.includes(item),
      `notCovered 必须显式列出「${item}」，实际 ${JSON.stringify(fullRun.notCovered)}`
    )
  }

  assert.ok(Array.isArray(fullRun.notRun) && fullRun.notRun.length >= REQUIRED_NOT_COVERED.length)
  for (const entry of fullRun.notRun) {
    assert.equal(entry.status, 'NOT_RUN', `真机项「${entry.item}」必须是 NOT_RUN`)
    assert.equal(typeof entry.reason, 'string')
    assert.ok(entry.reason.length > 0, `真机项「${entry.item}」必须写清为什么没跑`)
    assert.equal(entry.p50, undefined, `真机项「${entry.item}」不许给任何数字`)
  }

  // 这个脚本**不能**把 G-PERF 变绿：结论必须是 NOT_RUN。
  assert.equal(fullRun.conclusion.gate, 'G-PERF')
  assert.equal(fullRun.conclusion.status, 'NOT_RUN')

  // 复测条件：没有 Node 版本 / 平台 / 样本数就没法复验（16 §10 要求记录复测条件）。
  assert.match(fullRun.environment.node, /^v\d+\./)
  assert.equal(typeof fullRun.environment.platform, 'string')
  assert.equal(fullRun.options.samples, MIN_SAMPLES)
  assert.ok(fullRun.options.warmupRuns >= 1, '必须热机（不许测 JIT 冷启动）')
})

test('五条路径齐全，样本数与分位数自洽', () => {
  const ids = fullRun.paths.map((item) => item.id)
  assert.deepEqual(ids, PATH_IDS, `路径必须是这五条，实际 ${JSON.stringify(ids)}`)

  for (const item of fullRun.paths) {
    assert.equal(item.evidenceLevel, 'L0-node', `${item.id} 的 evidenceLevel 必须是 L0-node`)
    assert.ok(Array.isArray(item.notCovered) && item.notCovered.length > 0, `${item.id} 必须声明 notCovered`)
    assert.ok(
      Array.isArray(item.implementation) && item.implementation.length > 0,
      `${item.id} 必须说明测的是哪个真实模块（不许是自造的等价物）`
    )

    const stats = item.stats
    assert.equal(stats.samples, MIN_SAMPLES, `${item.id} 样本数应为 ${MIN_SAMPLES}`)
    for (const key of ['p50', 'p95', 'max', 'min', 'mean', 'stddev']) {
      assert.equal(typeof stats[key], 'number', `${item.id}.${key} 必须是数字`)
      assert.ok(Number.isFinite(stats[key]), `${item.id}.${key} 必须是有限值`)
    }

    // 每条路径都必须真的花了时间：全 0 说明被测函数根本没跑（或者被短路了）。
    assert.ok(stats.mean > 0, `${item.id} 的平均耗时应大于 0，实际 ${stats.mean}`)
    assert.ok(stats.p50 > 0, `${item.id} 的 P50 应大于 0，实际 ${stats.p50}`)

    // 分位数自洽：min ≤ P50 ≤ P95 ≤ max，stddev ≥ 0。
    assert.ok(stats.min <= stats.p50, `${item.id}: min(${stats.min}) 不能大于 P50(${stats.p50})`)
    assert.ok(stats.p50 <= stats.p95, `${item.id}: P50(${stats.p50}) 不能大于 P95(${stats.p95})`)
    assert.ok(stats.p95 <= stats.max, `${item.id}: P95(${stats.p95}) 不能大于 max(${stats.max})`)
    assert.ok(stats.stddev >= 0, `${item.id}: stddev 不能为负`)

    // 原始样本也要保留（17 §11.3 要「原始指标」，不能只给汇总量）。
    assert.equal(stats.raw.length, MIN_SAMPLES, `${item.id} 必须保留全部原始样本`)
    assert.deepEqual(stats.raw, [...stats.raw].sort((a, b) => a - b), `${item.id} 的 raw 必须是升序`)

    // 内存增量：结构要在（未强制 GC 的估算，允许为负）。
    assert.equal(typeof item.heap.heapUsedDeltaBytes, 'number')
    assert.equal(typeof item.heap.method, 'string')
  }
})

test('--only 真的只跑指定路径', () => {
  const only = parseReport(runBench(['--json', '--only', 'sse-decode', '--samples', String(MIN_SAMPLES)]))
  assert.deepEqual(only.paths.map((item) => item.id), ['sse-decode'])
  assert.equal(only.paths[0].stats.samples, MIN_SAMPLES)
  assert.ok(only.paths[0].stats.mean > 0)
  assert.equal(only.conclusion.status, 'NOT_RUN', '--only 也不许把 G-PERF 变绿')
})

test('--samples 低于 20 直接拒绝（不给 P95 留假的余地）', () => {
  const bad = runBench(['--json', '--samples', '5'])
  assert.notEqual(bad.status, 0, '--samples 5 必须非零退出')
  assert.match(bad.stderr, /samples/u, `应给出参数错误说明，实际 stderr：${bad.stderr.slice(-500)}`)
})
