/**
 * 「vc50 直接覆盖升级」验收数据的**规格测试**（不需要设备、不需要 APK）。
 *
 * 这里守的是四件事，每一件都对应一次真实的误判：
 *   1. **固定数据的真值不许漂**：附件 sha256 是从固定字节现算的，测试再算一遍并与写死的常量比对。
 *      写 `abc123…` 这种占位符，判据就变成装饰 —— 这条用例让「占位符」当场红。
 *   2. **「备份之后新增」必须能被单独判**（DB-7）：它不在 / 正文被改 / 量不到，三种情形都必须
 *      与「通过」分开；其中最要命的是「只恢复了旧备份」——那时备份前的数据全都对，只有 DB-7 会红。
 *   3. **「备份恢复通过」不许冒充「完整迁移通过」**（`classifyCompleteness`）：两行结论各有各的前提。
 *   4. **同 id 冲突必须保留两份**（DB-8）：按 id 覆盖之后条数会变少，纯条数判据永远能把它解释成
 *      「本来就少一个」，所以必须指名道姓要求两段不同正文各活一份、且不在同一个 session_id 下。
 *
 * 断言只走导出的纯函数与常量，因此任何机器上都能跑。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ATTACHMENT_BYTE_LENGTH,
  ATTACHMENT_FILE_NAME,
  ATTACHMENT_SHA256,
  ATTACHMENT_TEXT_LINES,
  EPOCH,
  FIXTURES,
  FIXTURE_IDS,
  MESSAGE_POST_BACKUP,
  MESSAGE_PRE_BACKUP,
  attachmentBytes,
  computeAttachmentSha256,
  expectedValueTable,
  fixtureExpectations,
  verifyFixtureIntegrity,
} from '../../scripts/drill-upgrade-fixtures.mjs'
import {
  ALL_CASES,
  CHECKS,
  COMPLETENESS,
  classifyCompleteness,
  evaluate,
  originToWebviewToken,
} from '../../scripts/drill-android-upgrade.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const DRILL_SCRIPT = readFileSync(path.join(ROOT, 'scripts', 'drill-android-upgrade.mjs'), 'utf8')
const FIXTURE_SCRIPT = readFileSync(path.join(ROOT, 'scripts', 'drill-upgrade-fixtures.mjs'), 'utf8')

const dbWith = ({ sessions = [], messages = [], fileObjects = [] } = {}) => ({ available: true, sessions, messages, fileObjects, path: 'memory' })
const checkById = (checks, id) => checks.find((check) => check.id === id || String(check.id).startsWith(`${id}:`))

// ───────────────────────────── 1. 固定数据的真值 ─────────────────────────────

test('附件 sha256 是**真算出来的**：现算结果与写死的常量一致（占位符会当场红）', () => {
  const recomputed = computeAttachmentSha256()
  assert.equal(recomputed, ATTACHMENT_SHA256)
  assert.match(ATTACHMENT_SHA256, /^[0-9a-f]{64}$/, 'sha256 必须是 64 位小写 hex')
  assert.equal(attachmentBytes().length, ATTACHMENT_BYTE_LENGTH)
  assert.equal(attachmentBytes().toString('utf8').split('\n').length - 1, ATTACHMENT_TEXT_LINES.length, '行数必须与固定文本一致（末尾一个换行）')
})

test('fixture 整体自检通过：正文、字节数、两条消息的区分度都在', () => {
  const integrity = verifyFixtureIntegrity()
  assert.deepEqual(integrity.problems, [])
  assert.equal(integrity.ok, true)
})

test('「备份之前」与「备份之后」是两条不同原文，且都带可复现的固定尾巴', () => {
  assert.notEqual(MESSAGE_PRE_BACKUP, MESSAGE_POST_BACKUP)
  assert.ok(MESSAGE_POST_BACKUP.startsWith('F 线验收｜备份之后新增'), '备份后那条必须自报 epoch，便于人眼核对')
  assert.ok(MESSAGE_PRE_BACKUP.startsWith('F 线验收｜备份之前已有'))
  assert.match(MESSAGE_POST_BACKUP, /msg-[0-9a-f]{8}$/, '固定尾巴用来防「随手改一个字」')
})

test('vc50 fixture 的期望值表把 DB-7 / BK-1 / BK-2 都写明了，且附件真值原样出现', () => {
  const rows = expectedValueTable('vc50-post-backup')
  const criteria = rows.map((row) => row.判据).join(' ')
  assert.match(criteria, /DB-7/)
  assert.match(criteria, /BK-1/)
  assert.match(criteria, /BK-2/)
  const attachmentRow = rows.find((row) => row.项目.includes('附件 sha256'))
  assert.equal(attachmentRow.期望值, ATTACHMENT_SHA256)
  assert.ok(rows.some((row) => row.项目.includes('会话条数') && row.期望值 === String(FIXTURES['vc50-post-backup'].sessions)))
})

// ───────────────────────────── 2. DB-7：完整迁移 vs 只恢复备份 ─────────────────────────────

test('DB-7：备份之后新增的消息与附件都在 → pass；只恢复旧备份 → fail（这是唯一区分点）', () => {
  const expectations = {
    messages: [{ text: MESSAGE_PRE_BACKUP, times: 1 }],
    postBackup: { messages: [{ text: MESSAGE_POST_BACKUP, times: 1 }], attachments: [ATTACHMENT_SHA256] },
  }
  const withPost = dbWith({
    sessions: [{ id: 's1', title: 'S1' }],
    messages: [
      { sessionId: 's1', content: MESSAGE_PRE_BACKUP },
      { sessionId: 's1', content: MESSAGE_POST_BACKUP },
    ],
    fileObjects: [{ attachmentId: 'a1', sha256: ATTACHMENT_SHA256, storagePath: 'files/objects/s/ab/…' }],
  })
  const full = evaluate(expectations, { db: withPost, objects: { [ATTACHMENT_SHA256]: { actualSha256: ATTACHMENT_SHA256 } } })
  assert.equal(checkById(full, 'DB-7').status, 'pass')

  // 只恢复了旧备份：备份前的那条在，备份后的那条与附件都不在
  const backupOnly = evaluate(expectations, { db: dbWith({ sessions: [{ id: 's1', title: 'S1' }], messages: [{ sessionId: 's1', content: MESSAGE_PRE_BACKUP }] }) })
  assert.equal(checkById(backupOnly, 'DB-7').status, 'fail')
  assert.equal(checkById(backupOnly, 'DB-3').status, 'pass', '备份前那条仍然通过 —— 这就是「只数条数/只看备份前」会误判的原因')
})

test('DB-7：备份后那条正文被改一个字也必须 fail（不看 LIKE、不看条数）', () => {
  const expectations = { postBackup: { messages: [{ text: MESSAGE_POST_BACKUP, times: 1 }] } }
  const tampered = dbWith({ messages: [{ sessionId: 's1', content: `${MESSAGE_POST_BACKUP}（被改过）` }] })
  assert.equal(checkById(evaluate(expectations, { db: tampered }), 'DB-7').status, 'fail')
})

test('DB-7：备份后新增的附件「库里有行、盘上没原件」→ fail', () => {
  const expectations = { postBackup: { attachments: [ATTACHMENT_SHA256] } }
  const db = dbWith({ fileObjects: [{ attachmentId: 'a1', sha256: ATTACHMENT_SHA256 }] })
  assert.equal(checkById(evaluate(expectations, { db }), 'DB-7').status, 'fail')
})

test('DB-7：主库读不到 → not-measured（不是 pass，也不是 fail）', () => {
  const checks = evaluate({ postBackup: { messages: [{ text: MESSAGE_POST_BACKUP, times: 1 }] } }, { db: { available: false, reason: 'run-as: package not debuggable' } })
  assert.equal(checkById(checks, 'DB-7').status, 'not-measured')
})

// ───────────────────────────── 3. 完整性结论分两行 ─────────────────────────────

test('完整性：DB-7 全 pass 才是 full-migration；DB-7 fail 但备份前都好 → backup-restore-only', () => {
  const pre = [{ id: 'DB-2', status: 'pass' }, { id: 'DB-3', status: 'pass' }, { id: 'BK-1', status: 'pass' }, { id: 'BK-2', status: 'pass' }]
  const full = classifyCompleteness([...pre, { id: 'DB-7:msg-post', status: 'pass' }])
  assert.equal(full.completeness, COMPLETENESS.FULL)

  const backupOnly = classifyCompleteness([...pre, { id: 'DB-7:msg-post', status: 'fail' }])
  assert.equal(backupOnly.completeness, COMPLETENESS.BACKUP_ONLY)
  assert.match(backupOnly.detail, /备份恢复通过/)
})

test('完整性：DB-7 量不到 / 根本没跑 / 备份前也崩了 → 一律 inconclusive（不许升级成任何「通过」）', () => {
  assert.equal(classifyCompleteness([{ id: 'DB-2', status: 'pass' }, { id: 'DB-7', status: 'not-measured' }]).completeness, COMPLETENESS.INCONCLUSIVE)
  assert.equal(classifyCompleteness([{ id: 'DB-2', status: 'pass' }]).completeness, COMPLETENESS.INCONCLUSIVE)
  assert.equal(classifyCompleteness([]).completeness, COMPLETENESS.INCONCLUSIVE)
  // 备份之后新增的缺，同时备份前也有失败 → 连「备份恢复通过」都说不出口
  assert.equal(classifyCompleteness([{ id: 'DB-2', status: 'fail' }, { id: 'DB-7', status: 'fail' }]).completeness, COMPLETENESS.INCONCLUSIVE)
  // 备份前有一条量不到 → 也不能给 backup-restore-only
  assert.equal(classifyCompleteness([{ id: 'DB-2', status: 'pass' }, { id: 'BK-1', status: 'not-measured' }, { id: 'DB-7', status: 'fail' }]).completeness, COMPLETENESS.INCONCLUSIVE)
})

test('完整性的三个词与放行清单的两行一一对应（备份恢复 through ≠ 完整迁移 through）', () => {
  assert.deepEqual(Object.values(COMPLETENESS), ['full-migration', 'backup-restore-only', 'inconclusive'])
})

// ───────────────────────────── 4. BK-1 / BK-2：备份时点 ─────────────────────────────

test('BK-1：备份 mtimeMs 早于「备份之后新增」消息的 created_at → pass；晚于 → fail', () => {
  const background = { dir: 'files/backups', postBackupMessage: MESSAGE_POST_BACKUP, minGapMs: 1000 }
  const db = dbWith({ messages: [{ sessionId: 's1', content: MESSAGE_POST_BACKUP, createdAt: 10_000 }] })
  const early = evaluate({ backup: background }, { db, backup: { available: true, mtimeMs: 5_000, manifestSha256: 'a'.repeat(64), zipSha256: 'a'.repeat(64) } })
  assert.equal(checkById(early, 'BK-1').status, 'pass')
  const late = evaluate({ backup: background }, { db, backup: { available: true, mtimeMs: 10_000, manifestSha256: 'a'.repeat(64), zipSha256: 'a'.repeat(64) } })
  assert.equal(checkById(late, 'BK-1').status, 'fail')
})

test('BK-1：读不到 created_at / 读不到备份 → not-measured（不许拿「大概」补齐）', () => {
  const background = { dir: 'files/backups', postBackupMessage: MESSAGE_POST_BACKUP, minGapMs: 0 }
  const noCreatedAt = evaluate({ backup: background }, { db: dbWith({ messages: [{ sessionId: 's1', content: MESSAGE_POST_BACKUP }] }), backup: { available: true, mtimeMs: 1, manifestSha256: 'a'.repeat(64), zipSha256: 'a'.repeat(64) } })
  assert.equal(checkById(noCreatedAt, 'BK-1').status, 'not-measured')
  const noBackup = evaluate({ backup: background }, { db: dbWith({ messages: [{ sessionId: 's1', content: MESSAGE_POST_BACKUP, createdAt: 10 }] }), backup: { available: false, reason: 'files/backups 下单没有 b-<ms>.zip' } })
  assert.equal(checkById(noBackup, 'BK-1').status, 'not-measured')
  assert.equal(checkById(noBackup, 'BK-2').status, 'not-measured')
})

test('BK-2：清单 sha256 与盘上 zip 重算值一致 → pass；清单读不出 sha256 → not-measured', () => {
  const background = { dir: 'files/backups' }
  const db = dbWith({ messages: [{ sessionId: 's1', content: MESSAGE_POST_BACKUP, createdAt: 1 }] })
  const same = evaluate({ backup: { ...background, postBackupMessage: MESSAGE_POST_BACKUP } }, { db, backup: { available: true, mtimeMs: 0, manifestSha256: 'b'.repeat(64), zipSha256: 'b'.repeat(64) } })
  assert.equal(checkById(same, 'BK-2').status, 'pass')
  const missing = evaluate({ backup: { ...background, postBackupMessage: MESSAGE_POST_BACKUP } }, { db, backup: { available: true, mtimeMs: 0, manifestSha256: null, zipSha256: 'b'.repeat(64), manifestReason: '清单不是 JSON 明文' } })
  assert.equal(checkById(missing, 'BK-2').status, 'not-measured')
})

// ───────────────────────────── 5. DB-8：同 id 冲突保留两份 ─────────────────────────────

test('DB-8：两份内容在不同 session_id 下 → pass；落到同一个会话 → fail', () => {
  const expectations = { idConflict: { sessions: 2, keepBoth: ['甲份', '乙份'] } }
  const kept = dbWith({
    sessions: [{ id: 's-dup-01', title: 'X' }, { id: 's-dup-01~2', title: 'X' }],
    messages: [{ sessionId: 's-dup-01', content: '甲份' }, { sessionId: 's-dup-01~2', content: '乙份' }],
  })
  assert.equal(checkById(evaluate(expectations, { db: kept }), 'DB-8').status, 'pass')

  const merged = dbWith({ sessions: [{ id: 's-dup-01', title: 'X' }], messages: [{ sessionId: 's-dup-01', content: '甲份' }, { sessionId: 's-dup-01', content: '乙份' }] })
  assert.equal(checkById(evaluate(expectations, { db: merged }), 'DB-8').status, 'fail')
})

test('DB-8：被按 id 覆盖（只剩一份内容）→ fail，即使会话数「看起来没问题」', () => {
  const expectations = { idConflict: { sessions: 2, keepBoth: ['甲份', '乙份'] } }
  const overwritten = dbWith({ sessions: [{ id: 's-dup-01', title: 'X' }, { id: 's2', title: 'Y' }], messages: [{ sessionId: 's-dup-01', content: '甲份' }] })
  const checks = evaluate(expectations, { db: overwritten })
  assert.equal(checkById(checks, 'DB-8').status, 'fail')
})

// ───────────────────────────── 6. origin 是配置项，不是字面量 ─────────────────────────────

test('origin → WebView 目录 token：端口缺省记 0，显式端口原样保留', () => {
  assert.equal(originToWebviewToken('https://localhost'), 'https_localhost_0')
  assert.equal(originToWebviewToken('https://localhost/'), 'https_localhost_0')
  assert.equal(originToWebviewToken('http://127.0.0.1:5173'), 'http_127.0.0.1_5173')
  assert.equal(originToWebviewToken(''), null)
  assert.equal(originToWebviewToken('不是地址'), null)
})

test('脚本里不写死旧壳 origin：地址只从 --expect-origin / 环境变量 / 配置来', () => {
  for (const [name, text] of [['drill-android-upgrade.mjs', DRILL_SCRIPT], ['drill-upgrade-fixtures.mjs', FIXTURE_SCRIPT]]) {
    assert.equal(/https?:\/\//.test(text), false, `${name} 里出现了 http(s) 地址字面量`)
    assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(text), false, `${name} 里出现了 IPv4 字面量`)
    assert.equal(text.includes('com.example.deepseekchat'), false, `${name} 里写死了包名（应读 config/appIdentity.json）`)
  }
  // origin 的三个来源必须都在代码里（有配置入口，才谈得上「参数化」）
  assert.match(DRILL_SCRIPT, /--expect-origin/)
  assert.match(DRILL_SCRIPT, /JINGLUO_LEGACY_ORIGIN/)
  assert.ok(DRILL_SCRIPT.includes('originConfigKey'))
})

// ───────────────────────────── 7. 用例规格自洽 ─────────────────────────────

test('每条用例引用的判据都已登记；vc50 用例必须带 DB-7 与备份时点两条判据', () => {
  const known = new Set(CHECKS.map((check) => check.id))
  for (const spec of ALL_CASES) {
    for (const id of spec.criteria) assert.ok(known.has(id), `${spec.id} 引用了未登记的判据 ${id}`)
    assert.ok(spec.phases.length > 0, `${spec.id} 没有阶段`)
  }
  const vc50 = ALL_CASES.find((spec) => spec.id === 'older-direct')
  for (const id of ['DB-7', 'BK-1', 'BK-2', 'OR-1']) assert.ok(vc50.criteria.includes(id), `vc50 用例缺判据 ${id}`)
  assert.ok(vc50.phases.some((phase) => phase.phase === 'backup'), 'vc50 用例必须有「等备份落盘」这个阶段（否则 DB-7 没意义）')
  const seedPhases = vc50.phases.filter((phase) => phase.phase === 'seed')
  assert.ok(seedPhases.some((phase) => phase.epoch === EPOCH.PRE_BACKUP))
  assert.ok(seedPhases.some((phase) => phase.epoch === EPOCH.POST_BACKUP))
})

test('同 id 冲突用例（id-conflict）在 ALL_CASES 里，且带 DB-8', () => {
  const spec = ALL_CASES.find((item) => item.id === 'id-conflict')
  assert.ok(spec, 'id-conflict 用例缺失')
  assert.ok(spec.criteria.includes('DB-8'))
})

test('fixture 里的期望值能直接喂给判据引擎，且每条 fixture 都有预期值表', () => {
  for (const id of FIXTURE_IDS) {
    const expectations = fixtureExpectations(id)
    assert.ok(expectations && expectations.sessions > 0, `${id} 没给出会话数期望`)
    assert.ok(expectedValueTable(id).length >= 3, `${id} 的预期值表太短`)
  }
  const vc50 = fixtureExpectations('vc50-post-backup', { origin: 'https://localhost' })
  assert.equal(vc50.postBackup.messages[0].text, MESSAGE_POST_BACKUP)
  assert.deepEqual(vc50.postBackup.attachments, [ATTACHMENT_SHA256])
  assert.equal(vc50.backup.postBackupMessage, MESSAGE_POST_BACKUP)
  assert.equal(vc50.origin.expectedOrigin, 'https://localhost')
  // 判据引擎能接受这份 expectations（不炸、且产出 DB-7 判据）
  const checks = evaluate(vc50, { db: { available: false, reason: '未执行（本轮不跑真机）' } })
  assert.ok(checks.some((check) => String(check.id).startsWith('DB-7')))
  assert.ok(checks.some((check) => check.id === 'OR-1'))
})

test('附件 fixture 是纯文本（避免图片转码让 sha256 失真）', () => {
  const bytes = attachmentBytes()
  assert.equal(path.extname(ATTACHMENT_FILE_NAME), '.txt')
  // 不含 PNG / JPEG / GIF 魔数
  assert.notEqual(bytes.subarray(1, 4).toString('ascii'), 'PNG')
  assert.notEqual(bytes.subarray(0, 2).toString('hex'), 'ffd8')
  assert.notEqual(bytes.subarray(0, 3).toString('ascii'), 'GIF')
})
