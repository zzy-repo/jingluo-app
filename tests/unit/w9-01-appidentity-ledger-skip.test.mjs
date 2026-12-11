// [layer: unit | 依赖: 无（纯 Node 文件系统，临时目录里造一份迷你仓库；不读网络 / 不起浏览器） | 耗时: <2s]
//
// W9-01：`scripts/lib/appIdentity.mjs` 的身份字面量扫描必须跳过 `02-交付台账/`。
//
// 为什么：台账区是**过程记录**，`.gitignore` 整目录挡住、按设计不入库。但它以前仍在扫描范围内，
// 结果是台账里抄进一段含包名 / 应用名的交付记录，`scripts/check-identity.mjs` 与
// `tests/unit/app-identity.test.mjs` 立刻变红 —— 而那条红既不能改台账（= 篡改交付证据）、
// 也不该动身份断言，属于「门禁把不该管的东西管了」。
//
// 判据分两层：
//   ① 机制层（临时目录）：同一份内容、同一个文件名，只改**目录名**——
//      `02-交付台账/` 下不许命中，`02-交付台账-复刻/` 下必须命中。
//      这一层是真正的负向对照：证明「扫不到台账」是 skip 生效，而不是扫描器恒假 / 目录没扫到。
//   ② 真实仓库层：`scanIdentityLiterals(REPO_ROOT)` 不返回任何台账区命中，且台账区确实有可扫的
//      文本文件（否则那条断言是空跑）。
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadAppIdentity, REPO_ROOT, scanIdentityLiterals } from '../../scripts/lib/appIdentity.mjs'

const LEDGER_DIR_NAME = '02-交付台账'
/** 与 skip 目录**同前缀但不同名**的对照目录：名字不在 SKIP 集合里，必须照常被抓到 */
const TWIN_DIR_NAME = `${LEDGER_DIR_NAME}-复刻`

/** 迷你仓库：只有 config/appIdentity.json（身份唯一来源）+ 本次要考察的目录 */
const makeFixtureRoot = (identitySource) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'w9-01-appidentity-'))
  mkdirSync(path.join(root, 'config'), { recursive: true })
  writeFileSync(path.join(root, 'config', 'appIdentity.json'), identitySource, 'utf8')
  return root
}


/** 台账区在**仓库根**（worktree 之外）。向上找含 refactor-deliverables/acceptance-report.md 的那层。 */
const ledgerRoot = (() => {
  let dir = REPO_ROOT
  for (let i = 0; i < 6; i += 1) {
    const cand = path.join(dir, '02-交付台账', 'refactor-deliverables')
    if (fs.existsSync(path.join(cand, 'acceptance-report.md'))) return path.join(dir, '02-交付台账')
    dir = path.dirname(dir)
  }
  // 台账区按设计不入库，只在作者开发机上有；以前这里 throw → 整个文件加载失败（连不依赖台账的断言一起红）。
  // 现在是 null：依赖台账实物的用例走声明期 SKIP(env)（报告里逐条可见）；台账在场时行为与以前一致。
  return null
})()
const LEDGER_SKIP = ledgerRoot === null ? 'SKIP(env)：台账区 02-交付台账/ 不在本机（按设计不入库，只在作者开发机上有）' : false

test('身份扫描跳过 02-交付台账/：同内容换目录名，台账里漏不掉、对照目录照样被抓', () => {
  // 身份配置用真仓库那一份：既保证字段齐全，也让「要扫的字面量」与生产完全同源。
  const identitySource = readFileSync(path.join(REPO_ROOT, 'config', 'appIdentity.json'), 'utf8')
  const root = makeFixtureRoot(identitySource)
  try {
    const { applicationId } = loadAppIdentity(root)
    // 台账里的典型正文：一段带包名的交付记录（这就是以前会把门禁打红的那种内容）
    const ledgerNote = `# 交付记录\n\n本包改动涉及 ${applicationId} 的更新渠道清单，逐条见下表。\n`

    const ledgerFile = path.join(root, LEDGER_DIR_NAME, 'refactor-deliverables', 'evidence', 'w9-99-report.md')
    const twinFile = path.join(root, TWIN_DIR_NAME, 'refactor-deliverables', 'evidence', 'w9-99-report.md')
    mkdirSync(path.dirname(ledgerFile), { recursive: true })
    mkdirSync(path.dirname(twinFile), { recursive: true })
    writeFileSync(ledgerFile, ledgerNote, 'utf8')
    writeFileSync(twinFile, ledgerNote, 'utf8')

    const hits = scanIdentityLiterals(root)
    const files = hits.map((hit) => hit.file)
    const ledgerPrefix = `${LEDGER_DIR_NAME}/`
    const twinPrefix = `${TWIN_DIR_NAME}/`

    // 负向对照（本文件的存在理由）：对照目录**必须**命中 —— 证明扫描器真的在跑、内容是能被抓到的。
    assert.ok(
      files.some((file) => file.startsWith(twinPrefix)),
      `负向对照失败：${TWIN_DIR_NAME}/ 下的身份字面量没被抓到，说明扫描器根本没扫到这份内容（那么「台账没命中」也是假绿）：\n${files.join('\n')}`
    )
    // 正题：同一份内容、同一个文件名，只在台账目录下 → 必须一条都不返回。
    assert.deepEqual(
      files.filter((file) => file.startsWith(ledgerPrefix)),
      [],
      `${LEDGER_DIR_NAME}/ 下的文件不该进身份扫描结果（台账是过程记录，不在门禁范围内）：\n${files.join('\n')}`
    )
    // 命中该落在对照目录的那一份上，且真的是一行一条（不是只报文件不报位置）
    const twinHit = hits.find((hit) => hit.file.startsWith(twinPrefix))
    assert.equal(twinHit.needle, applicationId)
    assert.ok(twinHit.line >= 1, '命中必须带行号，否则报错信息指不到地方')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('真实仓库：台账区没有一条身份命中，且该区域确实有可扫文本文件（不是空跑）', { skip: LEDGER_SKIP }, () => {
  // 空跑防护：台账目录必须真的存在、目录里确实有文本扩展名的文件 ——
  // 否则「扫描结果里没有台账文件」只说明那里没东西，跟 skip 无关。
  const ledgerAbs = ledgerRoot
  assert.ok(statSync(ledgerAbs).isDirectory(), `台账目录不存在：${ledgerAbs}（改路径了就要同步 SKIP_DIR_NAMES）`)
  const textFiles = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(?:md|json|ts|js|mjs|txt|yml|yaml)$/u.test(entry.name)) textFiles.push(full)
    }
  }
  walk(ledgerAbs)
  assert.ok(textFiles.length > 0, `台账目录下没有可扫的文本文件，这条断言会变成空跑：${ledgerAbs}`)

  const offenders = scanIdentityLiterals(REPO_ROOT).filter((hit) => hit.file.startsWith(`${LEDGER_DIR_NAME}/`))
  assert.deepEqual(
    offenders.map((hit) => `${hit.file}:${hit.line}`),
    [],
    `台账区又进了身份扫描结果（SKIP_DIR_NAMES 里的 ${LEDGER_DIR_NAME} 被谁删掉了？）`
  )
})
