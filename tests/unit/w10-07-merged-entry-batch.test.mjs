// [layer: unit | 纯 Node（起子进程跑合批入口 / run-layer），无浏览器无网络 | 耗时: ~4s]
// W10-07 任务 2：`merged-entry` 合批路径解析修复（W9-06 报的 D5）。
//
// 现象：`node tests/run-layer.mjs unit --only contract-` 合批时每个文件都报
// 「合并批次里登记了不存在的文件：…」，批进程 exit 2，9 个文件全部走单文件兜底，
// 合批等于从来没跑通过（只是被兜底盖住了，看起来是绿的）。
//
// 真因（不是「--only 把不存在的条目带了进来」）：`tests/helpers/merged-entry.mjs` 判绝对路径用的是
// `file.startsWith('/')`，而 run-layer 传进来的是 `path.join(layerDir, basename)` 拼好的**绝对路径**，
// Windows 上是 `C:\…\tests\unit\x.test.mjs` —— 首字符是盘符不是斜杠，于是被当成相对路径又拼到
// ROOT 后面（`<ROOT>\C:\…`），**每一个**文件都「不存在」。修成 `path.isAbsolute` 同时认 POSIX 与盘符。
//
// 本文件守四件事（每条都有负向对照）：
//   1. 回归：`unit --only contract-` 真的合批跑通 —— 机制不变量：批内每个文件有结局、绿文件不走兜底、兜底精确命中批内红
//      （#105：不再断言「样本批次全绿」，那是 c1~c10 各自文件的事）；
//   2. 绝对路径条目被接受（盘符形态），相对路径条目也仍然被接受（不许修好一个坏掉另一个）；
//   3. 登记了不存在的文件 → 合批**明确报错 + exit 2**，绝不静默跳过；
//   4. `tests/domain-map.json` 里的登记名必须都能映射到真实文件（塞个假名字进去，合批必须当场拒收）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MERGED_ENTRY = path.join(ROOT, 'tests/helpers/merged-entry.mjs')
const PRELOAD = path.join(ROOT, 'tests/helpers/injected.mjs')
const RUN_LAYER = path.join(ROOT, 'tests/run-layer.mjs')
const DOMAIN_MAP = path.join(ROOT, 'tests/domain-map.json')

/**
 * 与 `tests/helpers/runtime.mjs` 的 `runMergedBatch` 同一组参数。
 * 少了 `--import injected.mjs` 那一步，批内用例会 `__ENDPOINTS__ is not defined`（构建期注入值）。
 */
const BATCH_ARGS = ['--experimental-transform-types', '--import', pathToFileURL(PRELOAD).href, MERGED_ENTRY]

/**
 * 子进程环境：摘掉 `NODE_TEST_CONTEXT`。
 *
 * 本文件既可能在 run-layer 里跑，也可能被 `node --test tests/unit/…` 直接跑 —— 后者的 runner 会给
 * 子进程塞 `NODE_TEST_CONTEXT`，子进程里的 `node:test` 就改用 v8 序列化 reporter，把 TAP 收尾行
 * 搅成不可解析的二进制碎片。合批结果本来就靠那些收尾行还原，环境不干净等于自带假红。
 */
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
})()

const runBatch = (files) =>
  spawnSync(process.execPath, [...BATCH_ARGS, ...files], { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 120000 })

const runLayer = (args) =>
  spawnSync(process.execPath, [RUN_LAYER, ...args], { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 240000 })

/* ── 1. 回归：合批真实跑通（不是「兜底跑通」） ──────────────────────────── */

/** 整个文件只跑一次（三个 spawn 加起来约 3s，共享同一份输出）。 */
const CONTRACT_RUN = runLayer(['unit', '--only', 'contract-', '--jobs', '1', '--no-record'])

/**
 * 把一次 run-layer 的输出还原成「合批机制」的事实（#105）：
 *   planned   `>> 合并批次 N 个文件` 的 N
 *   batch     批内每个文件的结局（`<< FILE <path> PASS|FAIL|SKIP|EMPTY`），path → 结局
 *   rerun     兜底重跑的文件集合（`<< PASS|FAIL <path>（单文件重跑…`）
 *   redLine   `⚠ 批次 N 个文件里 K 个红了` 的 {n, k}，没有这行就是 null
 *   finals    每个文件最终的 `<< PASS|FAIL|SKIP <path> (` 行，path → 结局
 */
const parseBatchRun = (stdout) => {
  const planned = Number(/^>> 合并批次 (\d+) 个文件/m.exec(stdout)?.[1] ?? NaN)
  const batch = new Map()
  const batchDuplicates = []
  for (const match of stdout.matchAll(/^<< FILE (\S+) (PASS|FAIL|SKIP|EMPTY) /gm)) {
    if (batch.has(match[1])) batchDuplicates.push(match[1])
    batch.set(match[1], match[2])
  }
  const rerun = new Set([...stdout.matchAll(/^<< (?:PASS|FAIL|SKIP) (\S+)（单文件重跑/gm)].map((match) => match[1]))
  const redMatch = /^⚠ 批次 (\d+) 个文件里 (\d+) 个红了/m.exec(stdout)
  const finals = new Map()
  for (const match of stdout.matchAll(/^<< (PASS|FAIL|SKIP) (\S+) \(/gm)) finals.set(match[2], match[1])
  return {
    planned,
    batch,
    batchDuplicates,
    rerun,
    redLine: redMatch ? { n: Number(redMatch[1]), k: Number(redMatch[2]) } : null,
    finals,
  }
}

test('W10-07 合批机制：批内每个文件都有结局、绿文件不走兜底、兜底精确命中批内红（不要求样本批次全绿）', () => {
  // 这条守的是 run-layer 的**合批 + 兜底机制**，不是 contract-c1~c10 各自是否绿 —— 后者是各文件自己的事。
  // 样本批次里某个 contract 文件真红时，这里照样必须绿（#105：以前焊死「全绿」，别人红它就连带红，归因噪声）。
  const { stdout, stderr, status } = CONTRACT_RUN
  const run = parseBatchRun(stdout)
  const tail = `\n${stdout.slice(-2500)}\n${stderr}`

  // 修复前的三种痕迹一条都不许有（含 stderr：这两句的真出处在那里）
  for (const trace of ['不存在的文件', '批内崩溃']) {
    assert.ok(!stdout.includes(trace) && !stderr.includes(trace), `出现「${trace}」：${tail}`)
  }

  // ① 计划清单里每个文件都有批内结局：个数 == 计划数、无重复（少了=静默跳过，多了=重复计数）
  // 样本水位：`--only contract-` 现在只命中 5 个文件 —— contract-c1 / c2 / c5 / c8 加上
  // infra-platform-contract-entry（名字里含 contract）。老 Web 壳退役删掉了 c3 / c4 / c6 / c7 /
  // c9 / c10 等一批 `contract-*.test.mjs`，原来的 `>= 5`（c1~c10 时代）就批不满了。
  // contract-c5 登记在 run-layer 的 UNIT_SOLO 里走单文件 ⇒ 合批实测 4 个，阈值按这个真实水位写。
  // 低于 4 说明样本又被删小了，那时**应当换一个更大的 `--only` 前缀样本**，不要继续往下调阈值。
  const EXPECTED_BATCH = 4
  assert.ok(
    Number.isInteger(run.planned) && run.planned >= EXPECTED_BATCH,
    `没解析到「合并批次 N 个文件」（或批太小，样本失真，期望 ≥ ${EXPECTED_BATCH} 个）：${tail}`
  )
  assert.deepEqual(run.batchDuplicates, [], '批内同一文件出现了两次结局')
  assert.equal(run.batch.size, run.planned, `计划 ${run.planned} 个文件但批内只有 ${run.batch.size} 个结局：${tail}`)
  const unfinished = [...stdout.matchAll(/^>> FILE (\S+)$/gm)].map((m) => m[1]).filter((file) => !run.batch.has(file))
  assert.deepEqual(unfinished, [], `这些文件开了头没有收尾（批内崩溃？）：${tail}`)

  // ② 兜底重跑集合必须恰好等于批内 FAIL 集合
  const batchRed = new Set([...run.batch].filter(([, outcome]) => outcome === 'FAIL').map(([file]) => file))
  assert.deepEqual([...run.rerun].sort(), [...batchRed].sort(), `兜底重跑集合 != 批内红集合：${tail}`)
  //    绿 / 跳过的文件一个都不许被重跑（重跑绿文件 = 合批没跑通）
  for (const [file, outcome] of run.batch) {
    if (outcome !== 'FAIL') assert.ok(!run.rerun.has(file), `批内 ${outcome} 的 ${file} 被兜底重跑了：${tail}`)
  }

  // ③ 「⚠ 批次 N 个文件里 K 个红了」只在 K>0 时出现，且数字与事实一致
  if (batchRed.size === 0) {
    assert.equal(run.redLine, null, `批内没有红却出现了「⚠ 批次」：${tail}`)
    assert.ok(!stdout.includes('单文件重跑'), `批内没有红却触发了兜底重跑：${tail}`)
  } else {
    assert.deepEqual(run.redLine, { n: run.planned, k: batchRed.size }, `「⚠ 批次」的数字与批内事实不符：${tail}`)
  }

  // ④ 10 个 contract 文件都得有最终结局（c5 在 UNIT_SOLO 里走单文件，同样得跑）
  const contractFiles = readdirSync(path.join(ROOT, 'tests/unit'))
    .filter((name) => /^contract-.*\.test\.mjs$/.test(name))
    .map((name) => `tests/unit/${name}`)
  // 现存只有 c1 / c2 / c5 / c8 四个（老 Web 壳退役删掉了其余的 contract-*.test.mjs），
  // 所以下限从 c1~c10 时代的 10 改成 4；每个现存文件都必须有最终结局这件事本身没放宽。
  assert.ok(contractFiles.length >= 4, `contract 文件应不少于 4 个（现存 c1/c2/c5/c8），实际 ${contractFiles.length}`)
  const missing = contractFiles.filter((file) => !run.finals.has(file))
  assert.deepEqual(missing, [], `这些 contract 文件没有最终结局：${tail}`)

  // ⑤ 退出码只由最终结局决定：有 FAIL 最终行 → 1；否则 → 0
  const anyFinalRed = [...run.finals.values()].includes('FAIL')
  assert.equal(status, anyFinalRed ? 1 : 0, `退出码与最终结局不一致：${tail}`)
  assert.match(stdout, /^Total (\d+): /m, '没有汇总行')
  assert.ok(Number(/^Total (\d+): /m.exec(stdout)[1]) >= run.planned, '汇总数小于计划文件数')
})

/* ── 2. 路径形态：绝对（盘符）与相对都要收 ─────────────────────────────── */

const FIXTURE_DIR = mkdtempSync(path.join(tmpdir(), 'w10-07-merged-'))
const writeFixture = (name, title) => {
  const file = path.join(FIXTURE_DIR, name)
  writeFileSync(
    file,
    [`import test from 'node:test'`, `import assert from 'node:assert/strict'`, ``, `test('${title}', () => {`, `  assert.equal(1, 1)`, `})`, ``].join('\n')
  )
  return file
}

test('W10-07 路径形态：绝对路径（Windows 盘符）条目被接受，相对路径条目也仍然被接受', () => {
  const first = writeFixture('probe-a.test.mjs', 'W10-07 探针 A')
  const second = writeFixture('probe-b.test.mjs', 'W10-07 探针 B')

  // 修复前：`C:\…` 不以 `/` 开头 → 被判「不存在」，整批 exit 2
  const absolute = runBatch([first, second])
  assert.equal(absolute.status, 0, `绝对路径条目必须被接受：\n${absolute.stdout}\n${absolute.stderr}`)
  assert.ok(!absolute.stdout.includes('不存在的文件'), absolute.stderr)
  assert.match(absolute.stdout, /<< FILE [^\n]*probe-a\.test\.mjs PASS/)
  assert.match(absolute.stdout, /<< FILE [^\n]*probe-b\.test\.mjs PASS/)
  assert.equal([...absolute.stdout.matchAll(/^<< FILE .* PASS /gm)].length, 2, '两个文件都要有收尾行')

  // 相对路径（run-layer 以外的老调用方）不许因为这次修复而坏掉
  // 样本换成现存文件：contract-c4-order-state.test.mjs 已被删除（老 Web 壳退役）
  const relative = runBatch(['tests/unit/contract-c2-select-update.test.mjs'])
  assert.equal(relative.status, 0, `相对路径条目必须仍然被接受：\n${relative.stdout}\n${relative.stderr}`)
  assert.match(relative.stdout, /<< FILE tests\/unit\/contract-c2-select-update\.test\.mjs PASS/)
})

/* ── 3. 负向对照：登记了不存在的文件 → 明确报错 + exit 非 0 ─────────────── */

test('W10-07 负向对照：批次里登记了不存在的文件 → 点名报错且 exit 2（不许静默跳过）', () => {
  const gone = path.join(FIXTURE_DIR, 'gone-after-rename.test.mjs')
  assert.ok(!existsSync(gone), '前置：这个文件本来就不存在')

  const result = runBatch([gone])
  assert.equal(result.status, 2, `必须 exit 2（不是 0、也不是 1）：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /合并批次里登记了不存在的文件/)
  assert.match(result.stderr, /gone-after-rename\.test\.mjs/)
  assert.match(result.stderr, /解析为/, '报错要带上解析后的绝对路径，否则跨平台对不上号')
  // 一个文件都没跑：不存在就当场退出，不许「跳过它继续跑别人」再报绿
  assert.ok(!result.stdout.includes('<< FILE'), `不该有任何文件被执行：\n${result.stdout}`)
})

/* ── 4. domain-map 登记名 → 实际文件 ───────────────────────────────────── */

const readDomainMap = () => JSON.parse(readFileSync(DOMAIN_MAP, 'utf8'))

/** 登记册里的**文件名条目**（不含 glob 模式）：这些是「名字 → 文件」的硬映射，必须逐个对得上。 */
const registeredFiles = (map) => {
  const entries = new Set()
  for (const domain of map.domains) {
    assert.ok(domain.id && domain.paths, `domain-map 域结构不符：${JSON.stringify(domain).slice(0, 120)}`)
    for (const list of Object.values(domain.paths)) {
      for (const entry of list) {
        if (!entry.includes('*') && !entry.includes('?')) {
          entries.add(entry)
        }
      }
    }
  }
  return [...entries].sort()
}

test('W10-07 domain-map：登记名都能映射到真实文件；塞一个不存在的名字必须被合批当场拒收', () => {
  const map = readDomainMap()
  const honest = registeredFiles(map)
  // 条目数下限：清掉 62 条指向已删文件的死路径后，登记册还剩 100 条真实条目
  // （清理前 162 条，其中 62 条指向老 Web 壳退役时删掉的文件）。这条守的是「登记册别被整份砍掉」，
  // 阈值跟着清理后的真实水位写，`> 100` 在 100 条时会恒红。
  assert.ok(honest.length >= 100, `登记册条目太少（${honest.length}），这条断言会变成摆设`)
  assert.deepEqual(
    honest.filter((file) => !existsSync(path.join(ROOT, file))),
    [],
    'domain-map 里登记了仓库里不存在的文件（改名/删文件忘了同步登记册）'
  )

  // 负向对照：往登记册里塞一个「改了名」的文件名，合批必须拒绝，而不是悄悄少跑一个
  // contract-c9-email.test.mjs 已删除（老 Web 壳退役），而这条负向对照要求样本**既能**在登记册里找到、
  // **又**真实存在（否则「注入后恰好一条映射不上」这个前提不成立）。
  // tests/unit/w8-11-sqlite-repository-contract.test.mjs 两者都满足（登记在 sqlite/storage 两个域）。
  const registered = 'tests/unit/w8-11-sqlite-repository-contract.test.mjs'
  const stale = 'tests/unit/w8-11-sqlite-repository-contract-legacy.test.mjs'
  assert.ok(honest.includes(registered), `登记册里找不到 ${registered}（domain-map 被改过结构？）`)
  assert.ok(!existsSync(path.join(ROOT, stale)), '前置：这个文件名必须不存在')
  const mutated = readDomainMap()
  for (const domain of mutated.domains) {
    for (const list of Object.values(domain.paths)) {
      const index = list.indexOf(registered)
      if (index >= 0) {
        list[index] = stale
      }
    }
  }
  const mutatedFile = path.join(FIXTURE_DIR, 'domain-map.mutated.json')
  writeFileSync(mutatedFile, JSON.stringify(mutated, null, 2))

  const staleRegistry = registeredFiles(JSON.parse(readFileSync(mutatedFile, 'utf8')))
  const missing = staleRegistry.filter((file) => !existsSync(path.join(ROOT, file)))
  assert.deepEqual(missing, [stale], `注入后应当恰好一条映射不上：${missing.join(', ')}`)

  // 合批拿到的就是这张表展开出来的计划：不存在的名字必须让它 exit 2 并点名
  const result = runBatch([...missing, ...honest.slice(0, 1).map((file) => path.join(ROOT, file))])
  assert.equal(result.status, 2, `登记了不存在的文件必须 exit 2：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /合并批次里登记了不存在的文件/)
  assert.match(result.stderr, /w8-11-sqlite-repository-contract-legacy\.test\.mjs/)
})
