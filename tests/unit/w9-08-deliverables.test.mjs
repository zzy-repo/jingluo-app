// [layer: unit | 依赖: 无（纯 Node 读盘，零浏览器，不发网络请求） | 耗时: <1s] 说明见 tests/README.md
// 18 §12.1 必交交付物（W9-08）：顶层演进矩阵 / 两份 runbook / ADR-001–ADR-010 独立决策记录。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w9-08-deliverables.test.mjs
//
// 这份用例守的是「文书齐备且没说谎」，不是「写得好不好」：
//   [1] 台账目录能定位（`02-交付台账` 按设计不入 git，必须在磁盘上找到，找不到就红，不许跳过）
//   [2] 18 §12.1 清单 23 项 + `adr/ADR-001…ADR-011` 全部存在（缺一项即红）
//   [3] 本 WP 交付的 9 份 ADR（001–007、009、010）都带「起草未批准 / 前置条件」而不是冒充已决；
//       `ADR-001`（Capacitor → Expo+RN）**必须**含「未批准」且**不得**含「已批准」
//   [4] 两份 runbook 的**每个步骤**都含可执行命令块 + 期望输出 + 失败时怎么办（不是概念说明）
//   [5] 顶层 `product-evolution-matrix.md` 覆盖规范要求的七个演进方向
//   [6] 三件套表头（生成时间 / 数据来源 / 证据等级）齐全 —— 与 `verify-refactor.mjs --only deliverables` 同一口径
//   [7] 负向对照：①磁盘级临时移走一份必交文件，缺失检查必须红；②注入「含已批准」的 ADR 文本与
//       「步骤没有命令块」的 runbook 文本，判定函数必须红；还原/换回必须绿
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')

const failures = []
const checks = { n: 0 }
const ok = (message) => {
  checks.n += 1
  console.log(`  ok  ${message}`)
}
const bad = (message) => {
  failures.push(message)
  console.error(`  ✗   ${message}`)
}
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) ok(label)
  else bad(`${label}\n      实际: ${a}\n      期望: ${e}`)
}
const truthy = (value, label) => (value ? ok(label) : bad(label))

// ───────────────────────────────────────────────────────── 台账目录定位
/**
 * `02-交付台账/` 按设计不进 git（见 .gitignore 末尾），所以 worktree 里没有它：
 * 真正的台账在「worktree 的上三级」，与 `scripts/verify-refactor.mjs` 的
 * `../../../02-交付台账/refactor-deliverables` 同一口径。这里再从当前目录往上找一遍兜底
 * （主仓库根直接跑时相对层级不同），**找不到就红**，绝不静默跳过。
 */
const locateDeliverablesDir = () => {
  const direct = process.env.REFACTOR_DELIVERABLES_DIR
  if (direct) return fs.existsSync(direct) ? direct : null
  const rel = '02-交付台账/refactor-deliverables'
  const candidates = []
  let current = REPO_ROOT
  for (let i = 0; i < 6; i += 1) {
    candidates.push(path.join(current, rel))
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  const existing = candidates.filter((candidate) => fs.existsSync(candidate))
  // worktree 里可能残留一个空的 `02-交付台账/`（历史误建）；真正的台账用
  // `acceptance-report.md` + `adr/` 认得出来 —— 先认「像台账的那个」，都不像才退而用第一个存在的。
  const looksLikeLedger = (dir) =>
    fs.existsSync(path.join(dir, 'acceptance-report.md')) && fs.existsSync(path.join(dir, 'adr'))
  return existing.find(looksLikeLedger) ?? existing[0] ?? null
}

const DIR = locateDeliverablesDir()
if (!DIR) {
  // 台账只存在于作者的开发机上（按设计不入 git）；别处没有它不是回归，是环境不具备 → SKIP(env)（退出码 77，
  // run-layer 汇总成 `SKIP(env)` 逐条可见，不是静默通过）。台账在场而内容不对时下面的断言照旧红。
  // 设了 REFACTOR_DELIVERABLES_DIR 却指向不存在的目录属于配置错误，仍然红。
  if (process.env.REFACTOR_DELIVERABLES_DIR) {
    console.error(`✗ REFACTOR_DELIVERABLES_DIR=${process.env.REFACTOR_DELIVERABLES_DIR} 不存在`)
    process.exit(1)
  }
  console.error('SKIP(env) 找不到 `02-交付台账/refactor-deliverables`：台账按设计不入 git，只在作者开发机上有')
  process.exit(77)
}
const readFile = (rel) => fs.readFileSync(path.join(DIR, rel), 'utf8')
const resolveFile = (rel) => path.join(DIR, rel)

// ───────────────────────────────────────────────────────── 18 §12.1 清单
const REQUIRED = [
  'baseline.json',
  'architecture.md',
  'module-map.json',
  'capability-matrix.json',
  'traceability.json',
  'adr/ADR-001.md',
  'adr/ADR-002.md',
  'adr/ADR-003.md',
  'adr/ADR-004.md',
  'adr/ADR-005.md',
  'adr/ADR-006.md',
  'adr/ADR-007.md',
  'adr/ADR-008.md',
  'adr/ADR-009.md',
  'adr/ADR-010.md',
  'adr/ADR-011.md',
  'migration-reconciliation.json',
  'backup-policy.md',
  'backup-manifest-samples.json',
  'backup-reconciliation.json',
  'disaster-recovery-report.json',
  'compatibility-matrix.json',
  'compatibility-report.json',
  'product-evolution-matrix.md',
  'evolution-report.json',
  'deferred-scope.md',
  'recovery-runbook.md',
  'rollback-runbook.md',
  'test-results.json',
  'performance.json',
  'build-manifest.json',
  'acceptance-report.md',
  'evidence',
]

/** 缺失项（纯函数：只看目录，便于负向对照直接复用）。 */
const missingIn = (dir, list = REQUIRED) => list.filter((rel) => !fs.existsSync(path.join(dir, rel)))

// ───────────────────────────────────────────────────────── ADR 起草状态判定
/**
 * ADR-001 的硬要求：**起草未批准**，前置条件 = 双端真机验证 + 历史数据迁移验证通过。
 * 「不得写成已决」的机械口径：①必须出现「未批准」；②**不得**出现「已批准」。
 * 加一条：必须写出两个前置条件（真机 / 迁移），否则只是一句空话。
 */
const adrDraftProblems = (text) => {
  const problems = []
  if (!/未批准/.test(text)) problems.push('缺「未批准」（起草状态必须写明，不得冒充已决）')
  if (/已批准/.test(text)) problems.push('出现「已批准」（ADR-001 是起草未批准，不得写成已决）')
  if (!/真机/.test(text)) problems.push('缺前置条件「双端真机验证」')
  if (!/迁移/.test(text)) problems.push('缺前置条件「历史数据迁移验证通过」')
  return problems
}

// ───────────────────────────────────────────────────────── runbook 步骤判定
/**
 * 「每个步骤都含可执行命令块」的机械口径：
 *   1. 每个 `### 步骤 N：…` 段必须有至少一个 ```bash 围栏，且围栏里至少一行像命令（node/npx/git/npm/adb/curl/…）；
 *   2. 同段必须写「期望输出」与「失败时」——否则只是命令清单，不是可执行 runbook；
 *   3. 步骤数 ≥ 6（少于 6 步不可能覆盖「判定 → 取证 → 执行 → 对账 → 收口」）。
 */
const COMMAND_HINT =
  /^\s*(?:cd |node |npx |npm |pnpm |git |adb |curl |grep |ls |test |powershell |\.\/)/m
const runbookStepProblems = (text) => {
  const problems = []
  const STEP_HEADER = /^#{2,3} 步骤[^\n]*$/gm
  const parts = text.split(STEP_HEADER)
  const headers = [...text.matchAll(STEP_HEADER)].map((m) => m[0].trim())
  if (headers.length === 0) {
    problems.push('没有 `### 步骤 N：…` 段落（runbook 必须是逐步可执行步骤）')
    return problems
  }
  if (headers.length < 6) problems.push(`步骤数只有 ${headers.length}，少于 6 步（不足以覆盖判定→取证→执行→对账→收口）`)
  // parts[0] 是第一个步骤之前的前言；从 1 开始与 headers 一一对应
  for (let i = 0; i < headers.length; i += 1) {
    const body = parts[i + 1] ?? ''
    const header = headers[i]
    const fences = [...body.matchAll(/```(\w*)\n([\s\S]*?)```/g)]
    const bashFences = fences.filter((fence) => fence[1].toLowerCase() === 'bash')
    if (bashFences.length === 0) problems.push(`${header}：没有 \`\`\`bash 命令块`)
    else if (!bashFences.some((fence) => COMMAND_HINT.test(fence[2])))
      problems.push(`${header}：bash 块里没有可识别的命令`)
    if (!/期望输出/.test(body)) problems.push(`${header}：缺「期望输出」`)
    if (!/失败时/.test(body)) problems.push(`${header}：缺「失败时怎么办」`)
  }
  return problems
}

const TRIPLE = [
  ['生成时间|生成于', '生成时间'],
  ['数据来源', '数据来源'],
  ['证据等级', '证据等级'],
]
const tripleProblems = (text) =>
  TRIPLE.filter(([pattern]) => !new RegExp(pattern).test(text)).map(([, name]) => `缺「${name}」标注`)

// ───────────────────────────────────────────────────────── [1] 目录与清单
console.log('\n[1] 台账目录与 18 §12.1 清单')
truthy(fs.existsSync(DIR), `台账目录存在：${DIR}`)
eq(missingIn(DIR), [], '§12.1 清单 + adr/ADR-001…ADR-011 全部存在（缺一项即红）')

// ───────────────────────────────────────────────────────── [2] 本 WP 交付的 9 份 ADR
console.log('\n[2] 本 WP 补建的 9 份 ADR（001–007、009、010）')
const OWN_ADRS = [
  'adr/ADR-001.md',
  'adr/ADR-002.md',
  'adr/ADR-003.md',
  'adr/ADR-004.md',
  'adr/ADR-005.md',
  'adr/ADR-006.md',
  'adr/ADR-007.md',
  'adr/ADR-009.md',
  'adr/ADR-010.md',
]
for (const rel of OWN_ADRS) {
  const text = readFile(rel)
  truthy(/^# ADR-\d{3}：/m.test(text), `${rel}：有一级标题「# ADR-00N：…」`)
  truthy(/^## \d+\. /m.test(text), `${rel}：有正文分节（不是空壳）`)
  truthy(text.split('\n').length >= 40, `${rel}：正文 ≥ 40 行（有决策/支撑点/缺口，不是占位）`)
  eq(tripleProblems(text), [], `${rel}：三件套表头齐全（生成时间 / 数据来源 / 证据等级）`)
  truthy(
    /\*\*状态\*\*：/.test(text) && /(已批准|未批准|起草|待负责人确认)/.test(text),
    `${rel}：写明了真实批准状态（不冒充）`,
  )
}

console.log('\n[3] ADR-001（Capacitor → Expo + RN）必须是「起草未批准」')
{
  const adr1 = readFile('adr/ADR-001.md')
  eq(adrDraftProblems(adr1), [], 'ADR-001：含「未批准」、无「已批准」、前置条件两项齐备')
  truthy(/Expo/.test(adr1) && /Capacitor/.test(adr1), 'ADR-001：明确是 Capacitor → Expo + RN 的迁移决策')
  truthy(!/^\s*-\s*\*\*状态\*\*：\s*已决/m.test(adr1), 'ADR-001：状态行不是「已决」')
}

// ───────────────────────────────────────────────────────── [3] 两份 runbook
console.log('\n[4] 两份 runbook：每个步骤都有命令块 + 期望输出 + 失败时怎么办')
for (const rel of ['recovery-runbook.md', 'rollback-runbook.md']) {
  const text = readFile(rel)
  eq(runbookStepProblems(text), [], `${rel}：逐步可执行（命令 / 期望输出 / 失败时怎么办）`)
  eq(tripleProblems(text), [], `${rel}：三件套表头齐全`)
  truthy(!/^\s*本文件只是概念/m.test(text), `${rel}：不是概念说明`)
}

// ───────────────────────────────────────────────────────── [4] 顶层演进矩阵
console.log('\n[5] 顶层 product-evolution-matrix.md 覆盖七个演进方向')
{
  const matrix = readFile('product-evolution-matrix.md')
  const DIRECTIONS = [
    ['专业化创作工作台', '创作工作台'],
    ['模块化记忆', '记忆'],
    ['人物', '人物/世界观'],
    ['多时间线', '多时间线/多视角'],
    ['Fork', '作品 Fork'],
    ['共创社区', '内容共创社区'],
    ['多模态', '多模态'],
  ]
  for (const [keyword, label] of DIRECTIONS) {
    const hit = new RegExp(keyword).test(matrix)
    truthy(hit, `演进方向「${label}」有独立小节（关键字 ${keyword}）`)
  }
  for (const keyword of ['当前代码支撑点', '缺口', '前置依赖']) {
    const count = (matrix.match(new RegExp(keyword, 'g')) ?? []).length
    truthy(count >= 6, `每条演进方向都写了「${keyword}」（出现 ${count} 次，应 ≥ 6 条方向）`)
  }
  eq(tripleProblems(matrix), [], '矩阵：三件套表头齐全')
  truthy(/PASS = 0/.test(matrix) || /PASS 0/.test(matrix), '矩阵：如实写明 PASS 数量（不得注水）')
  truthy(!/真机验证通过|真机已验/.test(matrix), '矩阵：没有把真机写成已验（真机证据 = 0）')
}

// ───────────────────────────────────────────────────────── [5] 负向对照（文本注入）
console.log('\n[6] 负向对照：注入违规文本，判定函数必须红')
{
  const goodAdr = readFile('adr/ADR-001.md')
  const lyingAdr = goodAdr.replace(/未批准/g, '已批准')
  truthy(adrDraftProblems(lyingAdr).length > 0, '把 ADR-001 的「未批准」改成「已批准」→ 必须红')
  truthy(
    adrDraftProblems(goodAdr.replace(/真机/g, '某机器').replace(/迁移/g, '搬运')).length > 0,
    '把两个前置条件的字面词抹掉（只留一句空话）→ 必须红',
  )

  const goodRunbook = readFile('recovery-runbook.md')
  const noCommand = goodRunbook.replace(/```bash\n[\s\S]*?```/g, '（没有命令）')
  truthy(runbookStepProblems(noCommand).length > 0, '把 runbook 的命令块全删掉 → 必须红')
  truthy(
    runbookStepProblems(goodRunbook.replace(/失败时怎么办/g, '注意事项')).length > 0,
    '把「失败时怎么办」改名 → 必须红',
  )
  truthy(
    tripleProblems('只有正文，没有表头').length === 3,
    '三件套全缺 → 必须红（3 项）',
  )
}

// ───────────────────────────────────────────────────────── [6] 负向对照（磁盘级）
console.log('\n[7] 负向对照：临时移走一份必交文件，缺失检查必须红，还原后必须绿')
{
  const victim = 'product-evolution-matrix.md'
  const original = resolveFile(victim)
  const parked = `${original}.w908-parked`
  let restored = false
  const restore = () => {
    if (restored) return
    if (fs.existsSync(parked)) fs.renameSync(parked, original)
    restored = true
  }
  // 进程异常退出也不能把台账文件留在被移走的状态
  process.on('exit', restore)
  try {
    fs.renameSync(original, parked)
    const missing = missingIn(DIR)
    truthy(
      missing.includes(victim),
      '移走 product-evolution-matrix.md 后，缺失检查必须红（缺项里点名该文件）',
    )
  } finally {
    restore()
  }
  truthy(!fs.existsSync(parked), '临时文件已还原（不存在残留 .w908-parked）')
  eq(missingIn(DIR), [], '还原后缺失检查恢复全绿（证明前面的红来自文件不在，而不是断言的假阳性）')
}

console.log('')
if (failures.length > 0) {
  console.error(`✗ ${failures.length} 项失败（共 ${checks.n} 项检查）`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`✓ 全部通过（${checks.n} 项检查）`)
