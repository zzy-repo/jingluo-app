/**
 * `scripts/drill-android-upgrade.mjs` 的**判据引擎规格测试**（不碰设备、不碰 APK）。
 *
 * 这里守的不是「脚本能跑」，而是**它不会说谎**：
 *   1. 四条用例与判据清单存在且自洽（判据 id 不重复、用例引用的 id 都存在）；
 *   2. 「条数对了」不等于「数据保住了」——正文/次数/分支/原件字节任何一项不符都必须 FAIL；
 *   3. 「量不到」必须与「通过」分开（`not-measured` → exit 3，不是 exit 0）；
 *   4. 错误目录的旧库探测结论必须是 `unknown`，且**永远不许**据此写「全新安装」标记；
 *   5. 重启前后行数不等（重复导入）必须 FAIL；
 *   6. 脚本自身不含写死的服务器地址 / IP / 本机绝对路径 / 包名。
 *
 * 断言全部走导出的纯函数（`buildPlan` / `classifyLegacyProbe` / `evaluate` / `aggregate`），
 * 因此可以在任何机器上跑，不需要 adb、不需要装 App。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CASES, CHECKS, EXIT, INTERRUPT_POINTS, aggregate, buildPlan, classifyLegacyProbe, evaluate, parseArgs } from '../../scripts/drill-android-upgrade.mjs'

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'drill-android-upgrade.mjs')
const SCRIPT_TEXT = readFileSync(SCRIPT_PATH, 'utf8')

/** 同一类判据可能出现多条（例如两条消息各有一次核对），id 上带 `:` 后缀区分；按前缀取第一条。 */
const byId = (checks, id) => checks.find((check) => check.id === id || check.id.startsWith(`${id}:`))

const dbWith = ({ sessions = [], messages = [], fileObjects = [] } = {}) => ({ available: true, sessions, messages, fileObjects, path: 'memory' })

test('计划里有四条用例，且每条用例的判据 id 都在登记表里', () => {
  const plan = buildPlan()
  assert.deepEqual(
    plan.cases.map((item) => item.id),
    ['older-direct', 'via-203', 'interrupt', 'fresh-negative'],
  )
  const known = new Set(CHECKS.map((check) => check.id))
  for (const item of plan.cases) {
    assert.ok(item.criteria.length > 0, `${item.id} 没有任何判据`)
    for (const id of item.criteria) assert.ok(known.has(id), `${item.id} 引用了未登记的判据 ${id}`)
    assert.ok(item.phases.length > 0, `${item.id} 没有任何阶段`)
  }
  assert.equal(INTERRUPT_POINTS.length, 4, '迁移中断应有四个强杀/故障点')
})

test('用例 1 必须同时覆盖「数量 / 正文 / 分支 / 附件原件 / 重启」五类判据', () => {
  const direct = CASES.find((item) => item.id === 'older-direct')
  for (const id of ['DB-2', 'DB-3', 'DB-4', 'DB-5', 'RS-1', 'RS-2']) {
    assert.ok(direct.criteria.includes(id), `用例 older-direct 缺判据 ${id}`)
  }
})

test('判据登记表没有重复 id，且 obs 判据永远不参与通过判定', () => {
  const ids = CHECKS.map((check) => check.id)
  assert.equal(new Set(ids).size, ids.length, '判据 id 有重复')
  // 只有 OBS 失败时，结论不能是 pass，也不能是 fail —— 只能是「量不到」（没有硬判据被执行）
  const verdict = aggregate([{ id: 'UI-1', status: 'fail', kind: 'obs' }])
  assert.equal(verdict.verdict, 'not-measured')
  assert.equal(verdict.exitCode, EXIT.NOT_MEASURED)
})

test('会话条数对、但消息正文不对 → FAIL（只数条数不算通过）', () => {
  const checks = evaluate(
    { sessions: 1, messages: [{ text: '原始消息原文', times: 1 }] },
    { db: dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: '原始消息原文（被改过）' }] }) },
  )
  assert.equal(checks.find((check) => byId(checks, 'DB-2') === check).status, 'pass')
  assert.equal(byId(checks, 'DB-3').status, 'fail')
  assert.equal(aggregate(checks).exitCode, EXIT.FAIL)
})

test('正文对、但出现次数翻倍（重复导入）→ FAIL，且报出实际次数', () => {
  const checks = evaluate(
    { messages: [{ text: '同一条', times: 1 }] },
    { db: dbWith({ messages: [{ sessionId: 's1', content: '同一条' }, { sessionId: 's1', content: '同一条' }] }) },
  )
  const message = byId(checks, 'DB-3')
  assert.equal(message.status, 'fail')
  assert.match(String(message.actual), /2/)
})

test('附件：库里有行但盘上没有原件 → FAIL（只看库行不算保住）', () => {
  const sha = 'a'.repeat(64)
  const checks = evaluate({ attachments: [sha] }, { db: dbWith({ fileObjects: [{ attachmentId: 'x', sha256: sha }] }) })
  assert.equal(byId(checks, 'DB-5').status, 'fail')
})

test('附件：原件字节重算不一致 → FAIL；一致 → PASS', () => {
  const sha = 'b'.repeat(64)
  const row = { attachmentId: 'x', sha256: sha, storagePath: 'files/objects/s/bb/bbbb' }
  const good = evaluate({ attachments: [sha] }, { db: dbWith({ fileObjects: [row] }), objects: { [sha]: { actualSha256: sha, note: 'ok' } } })
  assert.equal(good.find((check) => check.id === 'DB-5').status, 'pass')
  const bad = evaluate({ attachments: [sha] }, { db: dbWith({ fileObjects: [row] }), objects: { [sha]: { actualSha256: 'c'.repeat(64), note: 'hash-mismatch' } } })
  assert.equal(bad.find((check) => check.id === 'DB-5').status, 'fail')
})

test('分支会话的分支列必须指向父会话；指向别人就算失败', () => {
  const db = dbWith({
    sessions: [
      { id: 'p1', title: 'S1', branchOfSessionId: null },
      { id: 'c1', title: 'S1-B', branchOfSessionId: 'p1' },
    ],
  })
  assert.equal(evaluate({ branches: [{ child: 'S1-B', parent: 'S1' }] }, { db }).find((check) => check.id === 'DB-4').status, 'pass')
  const wrong = dbWith({
    sessions: [
      { id: 'p1', title: 'S1', branchOfSessionId: null },
      { id: 'c1', title: 'S1-B', branchOfSessionId: 'other' },
    ],
  })
  assert.equal(evaluate({ branches: [{ child: 'S1-B', parent: 'S1' }] }, { db: wrong }).find((check) => check.id === 'DB-4').status, 'fail')
})

test('主库读不到时，所有数据层判据都是 not-measured（绝不当成通过）', () => {
  const checks = evaluate(
    { sessions: 3, messages: [{ text: 'x', times: 1 }], attachments: ['d'.repeat(64)] },
    { db: { available: false, reason: 'run-as: package not debuggable' } },
  )
  for (const id of ['DB-1', 'DB-2', 'DB-3', 'DB-5']) {
    assert.equal(byId(checks, id).status, 'not-measured', `${id} 不该是别的状态`)
  }
  assert.equal(aggregate(checks).exitCode, EXIT.NOT_MEASURED)
})

test('重启前后行数不相等 → RS-2 FAIL；完全相等 → RS-2 PASS', () => {
  const before = dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: 'X' }] })
  const grown = dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: 'X' }, { sessionId: 's1', content: 'X' }] })
  const fail2 = evaluate({ sessions: 1, messages: [{ text: 'X', times: 1 }] }, { db: before, beforeRestart: before, afterRestart: grown })
  assert.equal(fail2.find((check) => check.id === 'RS-2').status, 'fail')
  const same = evaluate({ sessions: 1 }, { db: before, beforeRestart: before, afterRestart: before })
  assert.equal(same.find((check) => check.id === 'RS-2').status, 'pass')
})

test('旧库目录探测：只有「正确目录 + 列目录成功 + 无旧库 + 无主库」才是 fresh', () => {
  const base = { targetDir: '/data/app_webview/Default/IndexedDB', expectedDir: '/data/app_webview/Default/IndexedDB', listed: true }
  const fresh = classifyLegacyProbe({ ...base, idbPresent: false, mainDbPresent: false })
  assert.equal(fresh.state, 'fresh')
  assert.equal(fresh.mayWriteFreshInstall, true)

  // 错误目录：即便「里面什么都没有」，也只许是 unknown
  const wrongDir = classifyLegacyProbe({ ...base, targetDir: '/data/app_webview/Default/IndexedDB.bak', idbPresent: false, mainDbPresent: false })
  assert.equal(wrongDir.state, 'unknown')
  assert.equal(wrongDir.mayWriteFreshInstall, false)

  // 列不出目录内容：不能当成「没有旧数据」
  const notListed = classifyLegacyProbe({ ...base, listed: false, idbPresent: false, mainDbPresent: false })
  assert.equal(notListed.state, 'unknown')

  // 读取报错（超时 / 权限 / 不存在）：unknown
  assert.equal(classifyLegacyProbe({ ...base, error: 'timeout' }).state, 'unknown')

  // 旧库在但读不开：unknown（不是 fresh，也不是 legacy-present）
  const unreadable = classifyLegacyProbe({ ...base, idbPresent: true, idbReadable: false })
  assert.equal(unreadable.state, 'unknown')
  assert.equal(unreadable.mayWriteFreshInstall, false)

  // 旧库在且可读：legacy-present
  assert.equal(classifyLegacyProbe({ ...base, idbPresent: true, idbReadable: true }).state, 'legacy-present')

  // 主库已经存在（说明不是新装）：不是 fresh
  const mainDb = classifyLegacyProbe({ ...base, idbPresent: false, mainDbPresent: true })
  assert.equal(mainDb.state, 'main-db-present')
  assert.equal(mainDb.mayWriteFreshInstall, false)

  // 有没有旧库这一点根本没读到：不许猜
  const unknownPresence = classifyLegacyProbe({ ...base })
  assert.equal(unknownPresence.state, 'unknown')
  assert.equal(unknownPresence.mayWriteFreshInstall, false)

  // 「允许写全新安装标记」的结论，只可能出现在 fresh 上
  const allowedStates = []
  for (const input of [fresh, wrongDir, notListed, unreadable, mainDb, unknownPresence]) {
    if (input.mayWriteFreshInstall) allowedStates.push(input.state)
  }
  assert.deepEqual(allowedStates, ['fresh'])
})

test('结论聚合：fail 优先于 not-measured；没有硬判据时是 not-measured 而不是 pass', () => {
  const mixed = aggregate([
    { id: 'DB-2', status: 'fail' },
    { id: 'DB-3', status: 'not-measured' },
  ])
  assert.equal(mixed.verdict, 'fail')
  assert.equal(mixed.exitCode, EXIT.FAIL)

  const onlyUnmeasured = aggregate([{ id: 'DB-1', status: 'not-measured' }])
  assert.equal(onlyUnmeasured.exitCode, EXIT.NOT_MEASURED)

  assert.equal(aggregate([]).exitCode, EXIT.NOT_MEASURED)
  assert.equal(aggregate([{ id: 'DB-1', status: 'pass' }]).exitCode, EXIT.OK)
})

test('退出码符合仓库约定：0 通过 / 1 失败 / 2 用法 / 3 未量到', () => {
  assert.deepEqual({ ...EXIT }, { OK: 0, FAIL: 1, USAGE: 2, NOT_MEASURED: 3 })
})

test('参数解析：重复型选项收数组，未知选项报错，缺值报错', () => {
  const parsed = parseArgs(['verify', '--expect-message', '甲', '--expect-message', '乙', '--expect-sessions', '3', '--restart'])
  assert.deepEqual(parsed.errors, [])
  assert.equal(parsed.command, 'verify')
  assert.deepEqual(parsed.options['expect-message'], ['甲', '乙'])
  assert.equal(parsed.options['expect-sessions'], '3')
  assert.equal(parsed.options.restart, true)

  assert.deepEqual(parseArgs(['verify', '--nope']).errors.length, 1)
  assert.deepEqual(parseArgs(['verify', '--expect-sessions']).errors.length, 1)
})

test('脚本里不写死服务器地址 / IP / 本机绝对路径 / 被测包名', () => {
  // 不含 http(s) 绝对地址
  assert.equal(/https?:\/\//.test(SCRIPT_TEXT), false, '脚本里出现了 http(s) 地址')
  // 不含 IPv4 字面量
  assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(SCRIPT_TEXT), false, '脚本里出现了 IPv4 字面量')
  // 不含本机盘符绝对路径（`D:\...` / `D:/...`）与常见 home 路径
  assert.equal(/[A-Za-z]:[\\/][A-Za-z0-9_.-]{2,}[\\/]/.test(SCRIPT_TEXT), false, '脚本里出现了盘符绝对路径')
  assert.equal(/\/home\/[a-z]|\/Users\/[A-Za-z]/.test(SCRIPT_TEXT), false, '脚本里出现了 home 绝对路径')
  // 包名（identity 真源）只能在 config 里，不许写进脚本
  assert.equal(SCRIPT_TEXT.includes('com.example.deepseekchat'), false, '包名被写死了，应该读 config/appIdentity.json')
})

test('卸载/清数据只能出现在显式危险开关后面', () => {
  // 脚本必须声明这个开关，并且真正执行 uninstall 的函数里带守卫
  assert.ok(SCRIPT_TEXT.includes('--i-know-this-clears-app-data'), '缺少明确同意开关')
  assert.ok(/i-know-this-clears-app-data'\]/.test(SCRIPT_TEXT), '守卫没有读这个开关')
  // 覆盖安装必须用 -r（不卸载）
  assert.ok(SCRIPT_TEXT.includes("'install', '-r'"), '覆盖安装没有使用 install -r')
})
