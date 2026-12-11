#!/usr/bin/env node
/**
 * check-visual-baseline-approval.mjs —— 视觉基线审批门禁。
 *
 * 为什么要有它：`tests/visual/baselines/**` 是「正确状态的快照」。它能挡住退化，但**也能被用来
 * 掩盖退化** —— 只要跑一次 `--update-baseline`，任何红都能变绿。`visual-regression.mjs` 里的三道
 * 闸门（比对模式不写盘 / 必须 `--i-have-reviewed` / CI 拒绝重录）管的是**运行时**，管不住
 * 「人在本机重录完，悄悄塞进一个叫 `fix: 调整间距` 的提交里」。这条门禁补的就是这一环：
 *
 *   若一次提交**同时**改了 `tests/visual/baselines/**` 与生产代码（`src/ apps/ packages/`），
 *   则 commit message 必须含 `update visual baseline`，否则 exit 1。
 *
 * 为什么要逼这条 token：基线变更不是实现变更，它是「我重新定义了什么叫对」。混进业务提交里，
 * reviewer 看到的是「改了 3 行样式」，看不到「顺手把一张 390×760 的期望图换掉了」。
 * 带上 token 之后，`git log --grep "update visual baseline"` 能一次列出**历史上所有**基线变更
 * ——这就是审计面。反过来，基线单独一个提交（message 带 token、不含生产代码）是**合法**的：
 * 那种提交只可能是「实现了修复 + 单独固化新基线」或「新用例入库」。
 *
 * 用法：
 *   node scripts/check-visual-baseline-approval.mjs --range=origin/main..HEAD
 *   node scripts/check-visual-baseline-approval.mjs --range=HEAD~1..HEAD --strict
 *   node scripts/check-visual-baseline-approval.mjs --staged --message "fix: 调整分组间距"
 *   node scripts/check-visual-baseline-approval.mjs --files=a.png,src/x.ts --message "..."
 *
 * `--staged` / `--files` 是给 pre-commit 与自测用的（提交还没生成，没有 commit message 可读，
 * 所以 message 必须显式给）；`--range` 是给 CI / 事后核对用的。
 *
 * 退出码：0 合规 / 1 违规 / 2 用法或环境错误
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 基线目录：允许任何用例子目录，但只认这一棵树 */
const BASELINE_RE = /^tests\/visual\/baselines\//
/** 生产代码：改了这些才算「实现变更」；docs / tests / scripts 不算 */
const PRODUCTION_RE = /^(src|apps|packages)\//
/** 唯一的放行 token（大小写不敏感，允许出现在 message 任意位置） */
const TOKEN_RE = /update\s+visual\s+baseline/i
const TOKEN_TEXT = 'update visual baseline'

const USAGE = [
  '用法：node scripts/check-visual-baseline-approval.mjs [选项]',
  '',
  '  --range=<A..B>        检查这段提交区间的改动与 commit message（CI / 事后核对用）',
  '  --staged              检查已暂存的改动（pre-commit 用，需配 --message / --message-file）',
  '  --files=<a,b,c>       直接给文件清单（自测 / 演练用）',
  '  --message=<text>      本次提交信息（--staged / --files 模式必给）',
  '  --message-file=<path> 从文件读提交信息',
  '  --strict              基线与生产代码**不同时**改也要求 token（默认只卡同时改）',
  '  --help                本帮助',
  '',
  `放行 token：commit message 含 "${TOKEN_TEXT}"`,
  '退出码：0 合规 / 1 违规 / 2 用法或环境错误',
].join('\n')

function usage(message) {
  if (message) console.error(`${message}\n`)
  console.error(USAGE)
  process.exit(2)
}

function run(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.error) usage(`无法执行 git：${res.error.message}`)
  if (res.status !== 0) return ''
  return res.stdout.trim()
}

function parseArgs(argv) {
  const opts = { range: '', staged: false, files: '', message: '', messageFile: '', strict: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--staged') opts.staged = true
    else if (arg === '--strict') opts.strict = true
    // `--x=v` 与 `--x v` 两种写法都收：手敲时更自然，脚本里 `=v` 更安全
    else if (arg === '--range' || arg === '--files' || arg === '--message' || arg === '--message-file') {
      const key = arg.slice(2)
      const value = argv[++i]
      if (!value || value.startsWith('--')) usage(`${arg} 需要一个值`)
      if (key === 'range') opts.range = value
      else if (key === 'files') opts.files = value
      else if (key === 'message') opts.message = value
      else opts.messageFile = value
    }
    else if (arg.startsWith('--range=')) opts.range = arg.slice('--range='.length)
    else if (arg.startsWith('--files=')) opts.files = arg.slice('--files='.length)
    else if (arg.startsWith('--message=')) opts.message = arg.slice('--message='.length)
    else if (arg.startsWith('--message-file=')) opts.messageFile = arg.slice('--message-file='.length)
    else usage(`未知参数：${arg}`)
  }
  return opts
}

function changedFiles(opts) {
  if (opts.files) return opts.files.split(',').map((s) => s.trim()).filter(Boolean)
  if (opts.staged) {
    // 已暂存（含新增/改名/删除）
    return run(['diff', '--cached', '--name-only', '--diff-filter=ACMRDT']).split('\n').filter(Boolean)
  }
  if (opts.range) {
    // 区间内所有改动：取区间两端做 name-only diff（不依赖中间提交是否 merge）
    const [a, b] = opts.range.split('..')
    if (!a || !b) usage('--range 需要形如 A..B')
    return run(['diff', '--name-only', `${a}...${b}`]).split('\n').filter(Boolean)
  }
  return []
}

function commitMessage(opts) {
  if (opts.message) return opts.message
  if (opts.messageFile) {
    const res = spawnSync('cat', [opts.messageFile], { cwd: ROOT, encoding: 'utf8', shell: false })
    return res.status === 0 ? res.stdout : ''
  }
  if (opts.range) {
    const [a, b] = opts.range.split('..')
    return run(['log', '--format=%B', `${a}..${b}`])
  }
  return ''
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(USAGE)
    return 0
  }

  if (!opts.files && !opts.staged && !opts.range) {
    // CI 里的默认口径：对上游主干比对；本机没有这个 ref 就明确报错，不静默放行
    if (process.env.CI && run(['rev-parse', '--verify', '--quiet', 'origin/main'])) opts.range = 'origin/main..HEAD'
    else usage('必须给 --range / --staged / --files 之一（没有默认值，避免「什么都没查」也算绿）')
  }

  const files = changedFiles(opts)
  if (!files.length) {
    console.log('[visual-baseline] 没有改动，跳过')
    return 0
  }

  const baselines = files.filter((f) => BASELINE_RE.test(f))
  const production = files.filter((f) => PRODUCTION_RE.test(f))
  const message = commitMessage(opts)
  const hasToken = TOKEN_RE.test(message)

  console.log(`[visual-baseline] 改动 ${files.length} 个：基线 ${baselines.length} / 生产代码 ${production.length}`)
  if (baselines.length) console.log(`[visual-baseline] 基线：${baselines.join(', ')}`)
  if (production.length) console.log(`[visual-baseline] 生产代码：${production.slice(0, 8).join(', ')}${production.length > 8 ? ` …(+${production.length - 8})` : ''}`)

  const mustHaveToken = (baselines.length > 0 && production.length > 0) || (opts.strict && baselines.length > 0)
  if (!mustHaveToken) {
    if (baselines.length) console.log(`[visual-baseline] 只改了基线、没动生产代码 —— 允许（但仍建议 message 带 "${TOKEN_TEXT}" 便于审计）`)
    return 0
  }

  if (!message.trim()) {
    console.error('[visual-baseline] 违规：改了视觉基线却拿不到 commit message 来核对。')
    console.error('[visual-baseline]   pre-commit 场景请加 --message / --message-file；CI 场景请用 --range。')
    return 2
  }

  if (!hasToken) {
    console.error('[visual-baseline] 违规：这次提交同时改了 `tests/visual/baselines/**` 与生产代码，但 commit message 不含')
    console.error(`[visual-baseline]       "${TOKEN_TEXT}"。`)
    console.error('[visual-baseline]   为什么卡：基线变更等于「重新定义什么叫对」，混在业务提交里 reviewer 看不见。')
    console.error('[visual-baseline]   怎么办（二选一）：')
    console.error('[visual-baseline]     a) 把基线变更拆成单独提交，message 写 `chore(visual): update visual baseline — <用例> <新旧值>`；')
    console.error(`[visual-baseline]     b) 本提交 message 里显式加上 "${TOKEN_TEXT}"，并在 PR 描述里贴旧图 / 新图与数值对照。`)
    return 1
  }

  console.log(`[visual-baseline] 通过：message 含 "${TOKEN_TEXT}"`)
  return 0
}

process.exitCode = main()
