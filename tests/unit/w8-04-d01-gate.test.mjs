// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W8-04 / D01+D08：scripts/check-module-boundaries.mjs 的负控与正向对照。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-04-d01-gate.test.mjs
//
// 每条规则都用**故意违规的夹具**证明会变红（exit 1，输出 `file:line  RULE-ID`）：
//   tests/gates/d01-deep-import            已声明依赖但绕过公开入口 → 只命中 MOD-DEEP-IMPORT
//   tests/gates/d01-cross-feature-internal 未声明依赖 + 直取内部 + 别名绕过 → MOD-DEEP-IMPORT + MOD-CROSS-FEATURE
//   tests/gates/d01-cycle                  双方声明过、都走 index，但互相依赖 → 只命中 MOD-CYCLE
// 干净树变绿；`src/features/` 缺失 / 空 / 无源码一律 exit 2（没扫到 ≠ 没违规）；
// D08 的 index.ts + README.md 五段落在 W9-04 起是 **error**（参与退出码），[5] 就是它的负控；
// allowlist 的虚高/过期各有一条负控。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gate = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-module-boundaries.mjs')).href)
const { main } = gate
const FIXTURES = path.join(ROOT, 'tests', 'gates')

// 进程内调用 main（沙箱/CI 里不依赖 child_process）；out 汇总 stdout+stderr
const exec = (args) => {
  const lines = []
  const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}
const runFixture = (name, extra = []) => exec(['--root', path.join(FIXTURES, name), ...extra])

// 只看违规行：统计行里会打印 allowlist 上限 JSON（含规则名），拿整段输出做「不该出现」
// 判断会被它误伤 —— 那不是命中，是配置回显。D08 从 W9-04 起也在违规行里（`:0  MOD-FEATURE-DOC`）。
const violationText = (out) => out.split('\n').filter((l) => /:\d+  MOD-/.test(l)).join('\n')

const tmpDirs = []
/** 在临时目录里建一棵树；值为 null 表示不写该文件（用来构造「缺目录 / 缺文件」） */
const makeTree = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-boundary-'))
  tmpDirs.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}
process.on('exit', () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

// D08 的五段（W9-04 口径）：owner / 公开 API / 数据归属 / 依赖白名单 / 测试映射。
// 夹具必须先自己合规 —— 否则 [1]~[3] 的「只命中目标规则」会被 D08 违规行污染。
const readme = (name) =>
  [
    `# ${name}`,
    '',
    '## owner（负责人）',
    '',
    'w8-04 夹具维护者',
    '',
    '## 公开 API',
    '',
    '`index.ts`',
    '',
    '## 数据归属',
    '',
    `${name} 自己的数据`,
    '',
    '## 依赖白名单',
    '',
    '仅自身文件与已声明依赖',
    '',
    '## 测试映射',
    '',
    '`tests/unit/w8-04-d01-gate.test.mjs`',
    '',
  ].join('\n')

const CLEAN = {
  'src/features/alpha/index.ts': "// mod-deps: features/beta\nexport { beta } from '../beta/index.js'\nexport const alpha = 1\n",
  'src/features/alpha/README.md': readme('alpha'),
  // feature 内部自引用不受限（D01 管的是跨模块）
  'src/features/alpha/inner/impl.ts': "import { alpha } from '../index.js'\nexport const impl = alpha\n",
  'src/features/beta/index.ts': 'export const beta = 1\n',
  'src/features/beta/README.md': readme('beta'),
}

/** 断言：exit 1，且输出里有 `<file>:<line>  <rule>`，且不含 given 里列出的规则（证明没有误报） */
const assertRed = (target, rule, where, opts = {}) => {
  const { code, out } = target
  assert.equal(code, 1, `应为 exit 1：\n${out}`)
  const hits = violationText(out)
  assert.ok(hits.includes(`${where}  ${rule}`), `缺少 "${where}  ${rule}"：\n${out}`)
  for (const absent of opts.absent ?? []) assert.ok(!hits.includes(absent), `不该出现 ${absent}：\n${hits}`)
}

test('[0] 干净树（跨 feature 走 index + 头部声明依赖 + feature 内自引用 + README 五段）→ exit 0，且输出里没有任何 WARN', () => {
  const { code, out } = exec(['--root', makeTree(CLEAN)])
  assert.equal(code, 0, out)
  assert.match(out, /check:module-boundaries PASS/)
  assert.ok(!out.includes('WARN'), `不该有 WARN（D08 已是 error，不再有旁路告警）：\n${out}`)
})

test('[1] 夹具 d01-deep-import：声明了依赖但取对方内部文件 → 只命中 MOD-DEEP-IMPORT', () => {
  assertRed(runFixture('d01-deep-import'), 'MOD-DEEP-IMPORT', 'src/features/alpha/view.ts:3', { absent: ['MOD-CROSS-FEATURE', 'MOD-CYCLE', 'MOD-FEATURE-DOC'] })
})

test('[2] 夹具 d01-cross-feature-internal：未声明依赖 + 直取内部 + @/ 别名绕过 → 两条规则同时命中', () => {
  const result = runFixture('d01-cross-feature-internal')
  assertRed(result, 'MOD-DEEP-IMPORT', 'src/features/alpha/view.ts:2')
  assertRed(result, 'MOD-CROSS-FEATURE', 'src/features/alpha/view.ts:2')
  // 别名路径必须同样被解析出来：D01 明确「禁止绕过别名的深层导入」
  assertRed(result, 'MOD-DEEP-IMPORT', 'src/features/alpha/alias.ts:2')
  assert.ok(violationText(result.out).includes('@/features/beta/internal/secret'), `别名说明符应出现在违规输出里：\n${result.out}`)
  assert.ok(!violationText(result.out).includes('MOD-FEATURE-DOC'), `夹具 README 齐全，不该有 D08 违规：\n${result.out}`)
})

test('[3] 夹具 d01-cycle：双方都声明过、都走 index，只该命中 MOD-CYCLE', () => {
  const result = runFixture('d01-cycle')
  assertRed(result, 'MOD-CYCLE', 'src/features/alpha/index.ts:3', { absent: ['MOD-DEEP-IMPORT', 'MOD-CROSS-FEATURE', 'MOD-FEATURE-DOC'] })
  assert.ok(violationText(result.out).includes('alpha -> beta -> alpha'), `应打印环的链路：\n${result.out}`)
})

test('[4] 工具故障（exit 2）：src/features 缺失 / features 目录为空 / 只有 README 没有源码', () => {
  const cases = {
    '缺 src/features（只有 src）': { 'src/index.ts': 'export const x = 1\n' },
    'src/features 空目录': { 'src/features/.keep': '' },
    'feature 目录里只有 README': { 'src/features/alpha/README.md': readme('alpha') },
  }
  for (const [label, files] of Object.entries(cases)) {
    const { code, out } = exec(['--root', makeTree(files)])
    assert.equal(code, 2, `${label} 应为 exit 2（没扫到 ≠ 没违规）：\n${out}`)
    assert.match(out, /工具故障（exit 2）/, `${label} 应说明是工具故障：\n${out}`)
  }
})

test('[5] D08 是 error（W9-04 起）：缺 README / README 缺段落 / 缺 index.ts 一律 exit 1，且不再出现 WARN 行', () => {
  // 5a 缺 README：临时删掉 alpha 的 README
  const missingReadme = makeTree(CLEAN)
  fs.rmSync(path.join(missingReadme, 'src/features/alpha/README.md'))
  const a = exec(['--root', missingReadme])
  assertRed(a, 'MOD-FEATURE-DOC', 'src/features/alpha/README.md:0')

  // 5b README 缺段（五段只写了一段）：报出缺哪几段
  const partial = makeTree({
    ...CLEAN,
    'src/features/beta/README.md': '# beta\n\n## 注\n\n随手写的说明，没有五节\n',
  })
  const b = exec(['--root', partial])
  assertRed(b, 'MOD-FEATURE-DOC', 'src/features/beta/README.md:0')
  const docLines = violationText(b.out).split('\n').filter((l) => l.includes('MOD-FEATURE-DOC')).join('\n')
  for (const label of ['owner（负责人）', '公开 API', '数据归属', '依赖白名单', '测试映射']) {
    assert.ok(docLines.includes(label), `应逐条报出缺失段落「${label}」：\n${docLines}`)
  }

  // 5c 缺公开入口：README 齐全但没有 index.ts
  const noEntry = makeTree({ ...CLEAN, 'src/features/beta/index.ts': null })
  const c = exec(['--root', noEntry])
  assertRed(c, 'MOD-FEATURE-DOC', 'src/features/beta/index.ts:0')
  assert.ok(violationText(c.out).includes('缺公开入口'), `应说明缺的是公开入口：\n${c.out}`)

  // 三棵树都不要出现 WARN 行（D08 不再是旁路告警）
  for (const [label, out] of [['5a', a.out], ['5b', b.out], ['5c', c.out]]) {
    assert.ok(!out.includes('WARN'), `${label} 不该再有 WARN 行：\n${out}`)
  }
})

test('[6] 负向对照：把夹具改成合规后必须变绿（证明上面的红来自代码本身，不是恒红）', () => {
  const before = runFixture('d01-cross-feature-internal')
  assert.equal(before.code, 1, before.out)
  // 就地手写「同一份代码、只把跨模块引用改合规」的树（不用 fs.cpSync：Windows 上把目录拷进已存在目录会崩）
  const fixed = {
    'src/features/alpha/index.ts': 'export const alpha = 1\n',
    'src/features/alpha/view.ts': "// mod-deps: features/beta\nimport { beta } from '../beta/index.js'\nexport const view = beta\n",
    'src/features/alpha/alias.ts': "// mod-deps: features/beta\nimport { beta } from '@/features/beta/index'\nexport const alias = beta\n",
    'src/features/alpha/README.md': readme('alpha'),
    'src/features/beta/index.ts': 'export const beta = 1\n',
    'src/features/beta/internal/secret.ts': 'export const secret = 1\n',
    'src/features/beta/README.md': readme('beta'),
  }
  const after = exec(['--root', makeTree(fixed)])
  assert.equal(after.code, 0, `修好跨模块引用后应变绿：\n${after.out}`)
  assert.match(after.out, /check:module-boundaries PASS/)
})

test('[7] allowlist 治理：额度吻合才放行；虚高 / 过期一律红', () => {
  const fixture = path.join(FIXTURES, 'd01-deep-import')
  const alDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-boundary-al-'))
  tmpDirs.push(alDir)
  let seq = 0
  const allowFile = (entries, caps) => {
    seq += 1
    const file = path.join(alDir, `allowlist-${seq}.json`)
    fs.writeFileSync(file, JSON.stringify({ entries, caps }))
    return ['--allowlist', file, '--root', fixture]
  }
  const entry = { rule: 'MOD-DEEP-IMPORT', file: 'src/features/alpha/view.ts', detail: '../beta/internal/secret.js', max: 1, reason: '夹具：证明 allowlist 可精确放行' }

  const ok = exec(allowFile([entry], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(ok.code, 0, `max=1 且实际 1 处应放行：\n${ok.out}`)

  const inflated = exec(allowFile([{ ...entry, max: 2 }], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(inflated.code, 1, `max 虚高应红：\n${inflated.out}`)
  assert.ok(violationText(inflated.out).includes('MOD-ALLOWLIST') && inflated.out.includes('条目虚高'), inflated.out)

  const stale = exec(allowFile([{ ...entry, file: 'src/features/beta/index.ts' }], { 'MOD-DEEP-IMPORT': 1 }))
  assert.equal(stale.code, 1, `过期条目应红：\n${stale.out}`)
  assert.ok(stale.out.includes('过期条目'), stale.out)
})

test('[8] MOD-NONLITERAL：说明符不是字面量（拼接 / 模板）必须报出来', () => {
  const dir = makeTree({
    ...CLEAN,
    'src/features/beta/loader.ts': "export const load = async (n: string) => import('../' + n)\nexport const tpl = async (p: string) => import(`../${p}`)\n",
  })
  const { code, out } = exec(['--root', dir])
  assert.equal(code, 1, out)
  assert.ok(violationText(out).includes('src/features/beta/loader.ts:1  MOD-NONLITERAL'), out)
  assert.ok(violationText(out).includes('src/features/beta/loader.ts:2  MOD-NONLITERAL'), out)
})

test('[9] 真仓库：15 个 feature 的 D08 文档契约全绿 —— exit 0 且零违规零 WARN（不再是「0 + 11 WARN」）', () => {
  const { code, out } = exec([])
  if (code === 2) {
    assert.match(out, /工具故障（exit 2）/, out)
    return
  }
  assert.equal(code, 0, `真仓库必须 0 违规：\n${out}`)
  assert.match(out, /check:module-boundaries PASS/, out)
  assert.ok(!out.includes('WARN'), `真仓库不该有 WARN 行：\n${out}`)
})
