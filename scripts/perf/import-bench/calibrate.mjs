/**
 * 量具标定：探针本身一条语句要花多少时间。
 *
 * 报告里要说「写入段 SQL 时间」，就得先知道这个数里有多少是**量具**的成本。
 * 做法：同一份 workload（2 万条 INSERT）分别走裸 driver 与探针包裹的 driver，差值为每条语句的开销。
 *
 *   node scripts/perf/import-bench/calibrate.mjs
 *
 * 本机（2026-12-09，Node v22.23.2 / Windows）两次实测：raw 0.99→1.09µs/条、probed 1.38→1.78µs/条，
 * 即开销 **0.39~0.69µs/条**（机器负载相关）。结论：2 万条语句的用例里，「SQL 时间」含 8~14ms
 * 的测量开销 —— 比值可比，绝对值不可当 SQLite 真实耗时。
 */
import { createTarget } from './stages.mjs'
import { loadBenchModules } from './stages.mjs'
import { nowMs } from './instrument.mjs'

const modules = await loadBenchModules()
const { driver, raw } = await createTarget({ modules, driverKind: 'memory', now: () => 1_700_000_000_000 })

const ROWS = 20000

const run = async (port, label, table) => {
  await port.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v BLOB)`)
  const started = nowMs()
  await port.transaction(async (tx) => {
    const statement = await tx.prepare(`INSERT INTO ${table} (id, v) VALUES (?, ?)`)
    for (let index = 0; index < ROWS; index += 1) {
      await statement.run([index, new Uint8Array(8)])
    }
  })
  const ms = nowMs() - started
  console.log(`${label}: ${ROWS} 条 ${ms.toFixed(1)}ms → ${((ms / ROWS) * 1000).toFixed(2)}µs/条`)
  return ms
}

const direct = await run(raw, '未探针 raw', 'calib_raw')
const probed = await run(driver, '探针包裹 driver', 'calib_probed')
console.log(`每条语句的探针开销 ≈ ${(((probed - direct) / ROWS) * 1000).toFixed(3)}µs（${(probed - direct).toFixed(1)}ms / ${ROWS} 条）`)