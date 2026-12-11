// [layer: unit | 纯 Node（起子进程跑合批入口），无浏览器无网络 | 耗时: ~1s]
// #67 哨兵：合并批次**必须**把断言级失败报成 FAIL。
//
// 为什么要有这条哨兵：run-layer 的合并批次（tests/helpers/merged-entry.mjs）不是用 `node --test`
// 跑文件，而是把同一批文件 import 进一个进程再自己数用例。中间任何一层「按兑现算通过」的写法
// 都会把断言失败吞成 `ok`，而批次整体仍 exit 0 ⇒ 全量跑出来的红/绿差集**系统性偏低**
// （#67 实测：一份 25 项「新增回归」清单里 13 项基线本来就是红的）。
//
// 本文件把「注入必红断言 → 必须被报出」做成固定哨兵，覆盖三层已被实测证明会漏的形状：
//   1. 用例体内 `assert.equal(2, 1)`（#67 的最小复现，历史 commit bd4ed28^ 上实测报 `ok`/PASS）；
//   2. `test.before()` 钩子抛错（记在 node:test 的**文件级根节点**上，用例自己的 passed 不变；
//      历史实现把整文件报成 PASS，实测 Node 22.23）；
//   3. 级联：前一个文件 before 钩子抛错后，**后一个文件**的 `t.plan()` 不符也被吞成 PASS。
// 每条都同时断言「控制组是绿的」，防止「哨兵只会红」这种假修法。
//
// 只判合批入口的收尾行（`<< FILE … PASS|FAIL`），不依赖用例名或错误文案 —— 那些是别人可以改的。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MERGED_ENTRY = path.join(ROOT, 'tests/helpers/merged-entry.mjs')
const PRELOAD = path.join(ROOT, 'tests/helpers/injected.mjs')

/**
 * 与 `tests/helpers/runtime.mjs` 的 `runMergedBatch` 同一组参数。
 * `NODE_TEST_CONTEXT` 必须摘掉：在 run-layer 里跑时它会继承下来，子进程的 node:test 会切到
 * v8 序列化 reporter，收尾行就不再是 TAP（w10-07 已踩过同一个坑）。
 */
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
})()

const runBatch = (files) =>
  spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--import', pathToFileURL(PRELOAD).href, MERGED_ENTRY, ...files],
    { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 120000 },
  )

/** `<< FILE <name> PASS|SKIP|FAIL|EMPTY tests=N pass=N fail=N skip=N ms=N` 收尾行 → 逐文件结局 */
const outcomes = (stdout) => {
  const found = new Map()
  for (const line of stdout.split('\n')) {
    const matched = /^<< FILE (\S+) (PASS|SKIP|FAIL|EMPTY) tests=(\d+) pass=(\d+) fail=(\d+) skip=(\d+) ms=(\d+)/.exec(
      line.trim(),
    )
    if (!matched) continue
    found.set(path.basename(matched[1]), {
      outcome: matched[2],
      tests: Number(matched[3]),
      pass: Number(matched[4]),
      fail: Number(matched[5]),
    })
  }
  return found
}

const probe = (name, source) => ({ name: `${name}.test.mjs`, source })

/** 一个临时目录里放探针文件；跑完即删，不往仓库里落任何东西 */
const withProbes = (probes, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-merged-sentinel-'))
  try {
    const files = probes.map((item) => {
      const file = path.join(dir, item.name)
      writeFileSync(file, item.source)
      return file
    })
    return fn(files, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const CONTROL = `import test from 'node:test'
import assert from 'node:assert/strict'
test('控制组：通过', () => { assert.equal(1, 1) })
`

test('#67 哨兵 A：用例体内 assert 必红 → 合批必须报 FAIL（不许记成 ok/PASS）', () => {
  withProbes(
    [
      probe('control', CONTROL),
      probe(
        'assert-fail',
        `import test from 'node:test'
import assert from 'node:assert/strict'
test('探针：必红断言', () => { assert.equal(2, 1, '这条必须红') })
`,
      ),
    ],
    (files) => {
      const { stdout, status } = runBatch(files)
      const found = outcomes(stdout)
      assert.equal(found.get('control.test.mjs')?.outcome, 'PASS', `控制组必须是绿的（否则哨兵无意义）：\n${stdout}`)
      const red = found.get('assert-fail.test.mjs')
      assert.equal(red?.outcome, 'FAIL', `必红断言必须被合批报为 FAIL，实际 ${red?.outcome ?? '没有收尾行'}：\n${stdout}`)
      assert.ok(red.fail >= 1, `FAIL 文件的 fail 计数必须 ≥1（实际 ${red.fail}）：\n${stdout}`)
      assert.equal(status, 1, `批内有真红时退出码必须是 1（实际 ${status}）：\n${stdout}`)
    },
  )
})

test('#67 哨兵 B：test.before 钩子抛错 → 合批必须报 FAIL（根节点失败不能漏成 PASS）', () => {
  withProbes(
    [
      probe('control', CONTROL),
      probe(
        'hook-fail',
        `import test from 'node:test'
test.before(() => { throw new Error('before 钩子必须红') })
test('主体通过但 before 抛错', () => {})
`,
      ),
    ],
    (files) => {
      const { stdout, status } = runBatch(files)
      const found = outcomes(stdout)
      assert.equal(found.get('control.test.mjs')?.outcome, 'PASS', `控制组必须是绿的：\n${stdout}`)
      const red = found.get('hook-fail.test.mjs')
      assert.equal(red?.outcome, 'FAIL', `钩子失败必须被合批报为 FAIL，实际 ${red?.outcome ?? '没有收尾行'}：\n${stdout}`)
      assert.ok(red.fail >= 1, `钩子失败必须计入 fail 计数（实际 ${red.fail}）：\n${stdout}`)
      assert.equal(status, 1, `批内有真红时退出码必须是 1（实际 ${status}）：\n${stdout}`)
    },
  )
})

test('#67 哨兵 C：前一个文件的钩子红了，后一个文件的 t.plan 不符也不许被吞成 PASS', () => {
  withProbes(
    [
      probe(
        'hook-fail',
        `import test from 'node:test'
test.before(() => { throw new Error('before 钩子必须红') })
test('主体通过但 before 抛错', () => {})
`,
      ),
      probe(
        'plan-fail',
        `import test from 'node:test'
import assert from 'node:assert/strict'
test('plan 数量不符', (t) => { t.plan(2); assert.equal(1, 1) })
`,
      ),
      probe('control', CONTROL),
    ],
    (files) => {
      const { stdout, status } = runBatch(files)
      const found = outcomes(stdout)
      assert.equal(found.get('hook-fail.test.mjs')?.outcome, 'FAIL', `钩子失败必须报 FAIL：\n${stdout}`)
      assert.equal(
        found.get('plan-fail.test.mjs')?.outcome,
        'FAIL',
        `t.plan 不符必须报 FAIL（级联吞红是 #67 的第二种形状），实际 ${found.get('plan-fail.test.mjs')?.outcome ?? '没有收尾行'}：\n${stdout}`,
      )
      assert.equal(found.get('control.test.mjs')?.outcome, 'PASS', `控制组必须是绿的：\n${stdout}`)
      assert.equal(status, 1, `批内有真红时退出码必须是 1（实际 ${status}）：\n${stdout}`)
    },
  )
})

test('#67 哨兵 D（负向对照）：全绿批次必须 exit 0，哨兵不许「只会红」', () => {
  withProbes([probe('control', CONTROL)], (files) => {
    const { stdout, status } = runBatch(files)
    assert.equal(outcomes(stdout).get('control.test.mjs')?.outcome, 'PASS', `控制组必须是绿的：\n${stdout}`)
    assert.equal(status, 0, `全绿批次的退出码必须是 0（实际 ${status}）：\n${stdout}`)
  })
})
