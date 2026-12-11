#!/usr/bin/env node
/**
 * worktree-init.mjs —— 给一个新 worktree 建立「合规的依赖隔离环境」（一条命令）。
 *
 * ## 为什么需要它
 *
 * pnpm 的虚拟 store（`virtualStoreDir`）默认在 `node_modules/.pnpm`。本仓库为了 Windows 长
 * 路径把它挪走（Issue #8 / #9）：CMake 会把包的绝对路径镜像进 `.cxx` 对象目录，包根绝对
 * 路径在一层对象路径里出现两次，`node_modules/.pnpm` 太长直接撑爆。手动挪的代价是：每个新
 * worktree 都要自己再挪一次，且**绝不能挪进别人的 store 里** —— 一旦 A 的 store 落在 B 的
 * store 根目录内部，B 跑一次 `pnpm install` 就会把「不属于自己 lockfile」的 A 侧目录整个
 * 清掉，A 的 `node_modules` 里全部变成断链（2026-11-30 事故：`D:/repos/jingluo` 的
 * `node_modules/clsx -> D:/pn/vstore/clsx@2.1.1/...`，而 `D:/pn` 是 `D:/jingluo-ui` 的 store 根）。
 *
 * 本脚本把这个 worktree 要做的事收成一条命令，并且**幂等**：重复跑不再产生改动。
 *
 * ## 为什么是仓库内相对路径 `.pnpm-store`（旧的绝对路径方案为什么不行）
 *
 * `pnpm-workspace.yaml` **由 git 跟踪**，所有 worktree 共享同一份内容。旧方案把它写成每个
 * worktree 各不相同的绝对路径 `D:/pn-stores/wt-<id>`，于是：**任何人在任何 worktree 改这一
 * 项，就等于静默改掉这台机器上所有 worktree 的 store 指向**，而配置改了、实物（node_modules
 * 里的链接）并不会跟着变。这不是理论风险，是真实事故：`D:/repos/jingluo-env` 把自己的
 * `D:/pn-stores/wt-env` 提交进 main 后，主树的 `virtualStoreDir` 也跟着变成 `wt-env`，而主树
 * 的实物链接指向 `wt-main` —— 配置与实物对不上，下一次 install 就会把别人的 store 当自己的
 * 清掉。
 *
 * 改成相对路径 `.pnpm-store` 之后，每个 worktree 在自己的工作区根下解析出**独立**目录：
 * 配置只有一份、行为 per-worktree，不需要本地覆盖文件，也不依赖谁记得手动改。它同时还是
 * 三种写法里最短的（比 `node_modules/.pnpm` 短 7 字符，比 `D:/pn-stores/wt-<id>` 短 3 字符）。
 *
 * 所以本脚本现在**只写这一个值**，不再有任何绝对路径模式：写盘后它会立刻跑
 * `scripts/check-env-conflicts.mjs`，那里的 ENV-STORE-ABS-PATH 也会把绝对路径判 fail。
 *
 * ## id 推导规则（与 store 路径已解耦；--dry-run 会把推导打印出来）
 *
 *   | worktree basename  | id          | 虚拟 store 目录 |
 *   | ------------------ | ----------- | --------------- |
 *   | `jingluo`（主线）  | `wt-main`   | `.pnpm-store`   |
 *   | `jingluo-<rest>`   | `wt-<rest>` | `.pnpm-store`   |
 *   | 其它               | 不接受（用 `--id` 显式指定） | `.pnpm-store` |
 *
 * 即：取 worktree 绝对路径的 basename，去掉 `jingluo-` 前缀得到 `<rest>`，id = `wt-<rest>`；
 * basename 恰为 `jingluo`（主线）时特判为 `wt-main`。
 *
 * **id 仍然要算，但它不再决定 store 路径**（所有 worktree 的 store 都是同一个字面值
 * `.pnpm-store`）。它还剩下两个用途：(a) 输出里指明这次操作的是哪个 worktree；(b) 嵌套检测
 * 里标识「这是谁的 store」。另外注意：构建数据通道 `$TMP/jingluo-build/<worktree-id>/` 用的是
 * `scripts/build/lib/paths.mjs` 的 `deriveWorktreeId()`
 * （`<toplevel basename slug>-<sha256(--absolute-git-dir)[:8]>`），那是**另一套标识**，
 * 与本脚本的 id 互不影响，两个都别动。
 *
 * ## 做什么
 *
 *   1. 写/更新 `<worktree>/pnpm-workspace.yaml` 的 `virtualStoreDir` → 固定 `.pnpm-store`
 *      （保留其它内容与缩进）。如果现值是绝对路径、或解析到本 worktree 之外，会被改回来，
 *      并在输出里明说「原值越界」。
 *   2. 删 `<worktree>/.npmrc` 里的 pnpm 专有键（virtual-store-dir / -max-length /
 *      node-linker）—— pnpm 12 不读 .npmrc 的这些键，留着只会与 yaml 漂移。
 *   3. 若 `scripts/check-env-conflicts.mjs` 存在则调用一次做检查，否则跳过并注明。
 *      **它的结果决定退出码**：`--apply` 写盘后检查 fail → 退出码 3（不是 0），
 *      以免「脚本跑完了、配置是红的」被当成成功。
 *
 * ## 硬保护（不做任何确认，直接失败）
 *
 * 全部按**解析后的绝对路径、按路径分段**比较，绝不裸 `startsWith`（`D:/pn-stores` 字面上
 * 就以 `D:/pn` 开头，裸比较会把合法路径误判成嵌套在 UI store 里）。改成相对路径后这些情况
 * 正常不会发生，检测仍然留着：防的是有人手工把 yaml 写回绝对路径，或写成 `../xxx` 这类
 * 跳出本树的相对路径。
 *
 *   - 目标路径里出现 `jingluo-ui` → 报错退出（UI 主线绝对不能改）。
 *   - 目标 worktree 或解析出的 store 目录落在 `D:/pn`（UI 的 store 根）内部 → 报错退出
 *     （这正是事故的形态）。
 *   - 解析出的 store 目录落在另一个 worktree 的 virtualStoreDir 内部 → 报错退出。
 *   - 解析出的 store 目录跑出自己 worktree 之外（值是绝对路径 / `../xxx`）→ 报错退出。
 *   - basename 不是 `jingluo` / `jingluo-<rest>` 且没给 `--id` → 报错退出。
 *   - 默认 dry-run，只有 `--apply` 才写盘（`--apply` 另有白名单，见 APPLY_ALLOWED_BASENAME）。
 *
 * ## 用法
 *
 *     node scripts/worktree-init.mjs                  # 默认 dry-run：只打印要做什么，不写盘
 *     node scripts/worktree-init.mjs --json           # 机器可读（默认仍是 dry-run）
 *     node scripts/worktree-init.mjs --apply          # 真写盘（唯一会改文件的形式）
 *     node scripts/worktree-init.mjs --path D:/repos/jingluo-next --apply
 *
 * ## ⚠ 默认不改任何东西（安全默认）
 *
 * 本脚本**默认 dry-run**，只有显式 `--apply` 才落盘。原因：它有能力改写任意 worktree 的
 * `pnpm-workspace.yaml` / `.npmrc`，而「改了配置但没重装」会造成配置与实物不一致，
 * 比不改更危险。同时，**改配置的人必须自己负责随后的重装**；在多个 worktree 并行开发的
 * 机器上，那件事只能由该 worktree 的属主协调，不能由代理顺手做。
 *
 * ## 本脚本**不**做的事（刻意的）
 *
 *   - 不跑 `pnpm install`（重装会动 node_modules，可能打断别人正在跑的 dev server）。
 *   - 不删任何 store 目录（`D:/pn/b`、`D:/p`、`D:/pn/vstore` 等的清理必须人工确认后单独做）。
 *   - 不碰 `D:/jingluo-ui`（硬保护，见上）。
 *
 * ## 退出码
 *
 *     0  成功（含「本来就合规、无改动」与 dry-run），且写盘后的隔离检查通过
 *     1  执行失败（写文件出错等）
 *     2  用法 / 保护性错误（路径不合规、id 推导不出、目标是 UI 主线、store 会嵌套 / 越界）
 *     3  写盘成功，但写盘后自动执行的 scripts/check-env-conflicts.mjs 判 fail
 *        （此时屏幕上已打印该检查的 FAIL 与可执行修复命令）
 */

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SELF_ROOT = path.resolve(HERE, '..')

/**
 * 虚拟 store 目录：**固定写这个字面值**（仓库内相对路径），所有 worktree 都是它。
 *
 * 为什么不用绝对路径（旧方案 `D:/pn-stores/wt-<id>`）：`pnpm-workspace.yaml` 由 git 跟踪，
 * 所有 worktree 共享同一份内容，写死绝对路径 = 任何一次提交都静默改掉全机所有 worktree 的
 * store 指向，而 node_modules 里的实物链接不会跟着变（a95d8dd 事故，见文件头注释）。
 * 相对路径让每个 worktree 在自己的工作区根下解析出独立目录：配置只有一份、行为 per-worktree。
 *
 * 它同时是三种写法里最短的：比 `node_modules/.pnpm` 短 7 字符，比 `D:/pn-stores/wt-<id>`
 * 短 3 字符（CMake 会把包的绝对路径镜像进 .cxx 对象目录，长度翻倍，短路径是硬需求）。
 *
 * ⚠ 这个值会被 `scripts/check-env-conflicts.mjs` 的 ENV-STORE-ABS-PATH 反向验证：写成绝对
 * 路径、或解析到自己 worktree 之外，即判 fail。所以**不要**在这里重新引入「绝对路径模式」。
 */
const RELATIVE_STORE_DIR = '.pnpm-store'

/** UI 主线（绝对不许碰）。命中即退出。 */
const FORBIDDEN_SEGMENT = 'jingluo-ui'

/** UI 的 store 根：任何落在这里的虚拟 store 都是嵌套隐患。 */
const UI_STORE_ROOT = 'D:/pn'

/** .npmrc 里要清掉的 pnpm 专有键（短横线与 camelCase 都收）。 */
const NPMRC_PNPM_KEYS = [
  'virtual-store-dir',
  'virtual-store-dir-max-length',
  'node-linker',
  'virtualStoreDir',
  'virtualStoreDirMaxLength',
  'nodeLinker',
]

/**
 * `--apply` 的白名单：只允许写「新建的隔离区」worktree（basename 以 `jingluo-env` 开头）。
 *
 * 主线 `D:/repos/jingluo`、构建树 `D:/repos/jingluo-build`、UI 主线 `D:/jingluo-ui`
 * 一律**不受理写盘**：它们的迁移由用户在其会话里协调（改配置不重装会让配置与实物
 * 不一致，重装又会打断别人正在跑的 dev server）。dry-run 对它们仍然可用。
 */
const APPLY_ALLOWED_BASENAME = /^jingluo-env/i

class UsageError extends Error {}

/**
 * 退出码：`--apply` 已写盘、但写盘后自动跑的 check-env-conflicts 未通过。
 * 与 1（写文件出错）、2（用法 / 保护性错误）分开，方便 CI 与上层脚本区分。
 */
const EXIT_CHECK_FAILED = 3

// ---------------------------------------------------------------------------
// 路径工具：一律按「路径分段」比较，绝不裸 startsWith（`D:/pn-stores` 字面上就以
// `D:/pn` 开头，裸比较会把合法的 store 根误判成嵌套在 UI store 里）。
// ---------------------------------------------------------------------------

const toPosix = (p) => p.replace(/\\/g, '/')

/** 归一化：正斜杠、无尾斜杠、Windows 盘符保留大小写（只做比较用的小写副本）。 */
function normalize(p) {
  let s = toPosix(path.resolve(p))
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

function segments(p) {
  return normalize(p)
    .toLowerCase()
    .split('/')
    .filter(Boolean)
}

/** child 是否等于 parent 或位于 parent 之内（分段比较，大小写不敏感）。 */
function isInside(child, parent) {
  const c = segments(child)
  const p = segments(parent)
  if (p.length === 0 || c.length < p.length) return false
  for (let i = 0; i < p.length; i += 1) {
    if (c[i] !== p[i]) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// id 推导
// ---------------------------------------------------------------------------

/**
 * 从 worktree 绝对路径推导 id。
 *
 * ⚠ 只影响「输出里的标识」与「嵌套检测里的标识」，**不再影响 store 路径**
 * （store 全机统一是 `.pnpm-store`）。不要因为 store 路径不需要就删掉这段：
 * 日志里要能看出这次操作的是哪个 worktree，嵌套检测也要能指名道姓说「谁的 store」。
 *
 * @returns {{ id: string, rule: string }}
 */
function deriveId(worktreePath) {
  const base = path.basename(normalize(worktreePath))
  let id
  let rule

  if (base === 'jingluo') {
    id = 'wt-main'
    rule = `basename「${base}」= 主线 → 特判 wt-main`
  } else if (base.startsWith('jingluo-') && base.length > 'jingluo-'.length) {
    const rest = base.slice('jingluo-'.length)
    id = `wt-${rest}`
    rule = `basename「${base}」→ 去掉前缀「jingluo-」得「${rest}」→ wt-${rest}`
  } else {
    throw new UsageError(
      `无法从 basename「${base}」推导 id：约定是「jingluo」或「jingluo-<rest>」。` +
        `请用 --path 指向合规目录，或 --id 显式指定。`,
    )
  }

  return { id, rule }
}

// ---------------------------------------------------------------------------
// 迁移另一个 worktree 已有的 virtualStoreDir（用于嵌套检测）
// ---------------------------------------------------------------------------

/** 扫已知 worktree 的 virtualStoreDir，返回 [{ worktree, virtualStoreDir }]（读不到就跳过）。 */
function collectKnownStores(worktrees) {
  const out = []
  for (const wt of worktrees) {
    const file = path.join(wt, 'pnpm-workspace.yaml')
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const m = /^\s*virtualStoreDir\s*:\s*(.+?)\s*$/m.exec(text)
    if (!m) continue
    const value = m[1].replace(/^['"]|['"]$/g, '')
    if (!value || value === 'true' || value === 'false') continue
    out.push({ worktree: wt, virtualStoreDir: normalize(path.resolve(wt, value)) })
  }
  return out
}

/**
 * 已知 worktree 的候选列表（喂给 collectKnownStores 做嵌套检测）。
 *
 * 三个来源取并集：
 *   1. 硬编码的关键目录（manifest 式的兜底，机器上没装 git / 不是 git 仓库时也还在）；
 *   2. `git worktree list --porcelain`（谁真的注册成了 worktree，就以它为准）；
 *   3. 目标 worktree 自己的**各级祖先目录** —— 如果有人把 worktree 建在别人的 store 目录里
 *      （`<别人的worktree>/.pnpm-store/mine`），祖先链是唯一能发现它的途径。
 *
 * 读不到 git 就只用 1+3，检测宁可少扫也不因此崩掉。
 */
function discoverKnownWorktrees(worktreePath) {
  const out = [
    'D:/repos/jingluo',
    'D:/repos/jingluo-build',
    'D:/repos/jingluo-env',
    // UI 主线：它的 virtualStoreDir 就是 D:/pn，必须参与「store 嵌套在谁里面」的比较。
    'D:/jingluo-ui',
  ]

  const res = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: worktreePath,
    encoding: 'utf8',
    timeout: 10000,
  })
  if (!res.error && typeof res.stdout === 'string') {
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = /^worktree\s+(.+)$/.exec(line)
      if (m) out.push(toPosix(m[1].trim()))
    }
  }

  let dir = path.dirname(worktreePath)
  for (let i = 0; i < 32; i += 1) {
    if (!dir || dir === path.dirname(dir)) break
    out.push(toPosix(dir))
    dir = path.dirname(dir)
  }

  return [...new Set(out.map((p) => normalize(p)))]
}

// ---------------------------------------------------------------------------
// pnpm-workspace.yaml：只改 virtualStoreDir 一行
// ---------------------------------------------------------------------------

const STORE_DIR_BLOCK_COMMENT = [
  '# ---------------------------------------------------------------------------',
  '# 依赖隔离（由 scripts/worktree-init.mjs 写入）：虚拟 store 用**仓库内相对路径**，',
  '# 每个 worktree 在自己的工作区根下解析出独立目录，全机共用同一个值。',
  '#',
  '# ⚠ 绝不要改成绝对路径：本文件由 git 跟踪，所有 worktree 共享这份内容，一次提交就会把',
  '#   全机的 store 指向改到同一处，而 node_modules 里的实物链接不会跟着变（a95d8dd 事故）。',
  '# ⚠ 也不要嵌进别人的 store 目录：对方一 install 就会把不属于它 lockfile 的目录清空。',
  '#',
  '# 见 docs/ENV-ISOLATION.md。',
  '# ---------------------------------------------------------------------------',
].join('\n')

/**
 * 写入 virtualStoreDir，保留文件其余内容与原缩进。
 * @returns {{ action: 'unchanged'|'updated'|'appended', before: string|null, after: string }}
 */
function applyVirtualStoreDir(yamlPath, wanted) {
  let text
  try {
    text = fs.readFileSync(yamlPath, 'utf8')
  } catch {
    // 文件不存在：创建一个最小合规文件（不猜 packages 列表，只写 store 与提示）。
    const created = `${STORE_DIR_BLOCK_COMMENT}\nvirtualStoreDir: ${wanted}\n`
    return { action: 'created', before: null, after: wanted, write: created }
  }

  const re = /^([ \t]*)virtualStoreDir[ \t]*:[ \t]*(.*?)[ \t]*$/m
  const m = re.exec(text)
  if (m) {
    const current = m[2].replace(/^['"]|['"]$/g, '')
    if (current === wanted) {
      return { action: 'unchanged', before: current, after: wanted, write: null }
    }
    const replaced = text.replace(re, `${m[1]}virtualStoreDir: ${wanted}`)
    return { action: 'updated', before: current, after: wanted, write: replaced }
  }

  // 没有这个键：追加到末尾（保持原文件不动，只补一段带说明的键）。
  const sep = text.endsWith('\n') ? '' : '\n'
  const appended = `${text}${sep}\n${STORE_DIR_BLOCK_COMMENT}\nvirtualStoreDir: ${wanted}\n`
  return { action: 'appended', before: null, after: wanted, write: appended }
}

// ---------------------------------------------------------------------------
// .npmrc：清掉 pnpm 专有键
// ---------------------------------------------------------------------------

/**
 * @returns {{ action: 'missing'|'unchanged'|'updated'|'deleted', removedKeys: string[],
 *             liveKeysRemaining: number, write: string|null }}
 */
function purgeNpmrcKeys(npmrcPath) {
  let text
  try {
    text = fs.readFileSync(npmrcPath, 'utf8')
  } catch {
    return { action: 'missing', removedKeys: [], liveKeysRemaining: 0, write: null }
  }

  const keyRe = new RegExp(
    `^[ \\t]*(?:${NPMRC_PNPM_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[ \\t]*=`,
    'i',
  )

  const kept = []
  const removedKeys = []
  for (const line of text.split(/\r?\n/)) {
    if (keyRe.test(line)) {
      removedKeys.push(line.split('=')[0].trim())
      continue
    }
    kept.push(line)
  }

  const liveKeysRemaining = kept.filter((l) => l.trim() !== '' && !l.trim().startsWith('#')).length

  if (removedKeys.length === 0) {
    return { action: 'unchanged', removedKeys, liveKeysRemaining, write: null }
  }

  const next = kept.join('\n')
  // 「删空就删文件」：只剩空白才删；只剩注释时保留（那是有价值的排障说明）。
  if (next.trim() === '') {
    return { action: 'deleted', removedKeys, liveKeysRemaining, write: null, unlink: true }
  }
  return { action: 'updated', removedKeys, liveKeysRemaining, write: next }
}

// ---------------------------------------------------------------------------
// 可选：调用同仓库的 check-env-conflicts.mjs
// ---------------------------------------------------------------------------

function runEnvConflictsCheck(worktreePath, virtualStoreDir, dryRun) {
  const script = path.join(worktreePath, 'scripts', 'check-env-conflicts.mjs')
  if (!fs.existsSync(script)) {
    return {
      ran: false,
      reason: `未找到 ${toPosix(path.relative(worktreePath, script))}（本次跳过，未做环境冲突复查）`,
    }
  }
  if (dryRun) {
    return { ran: false, reason: '--dry-run：跳过实际执行', script: toPosix(script) }
  }
  const res = spawnSync(process.execPath, [script], {
    cwd: worktreePath,
    encoding: 'utf8',
    env: { ...process.env, WORKTREE_VIRTUAL_STORE_DIR: virtualStoreDir },
  })
  return {
    ran: true,
    script: toPosix(script),
    exitCode: res.status,
    ok: res.status === 0,
    stdout: (res.stdout || '').trim().slice(0, 2000),
    stderr: (res.stderr || '').trim().slice(0, 2000),
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { path: null, id: null, apply: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--apply') opts.apply = true
    else if (a === '--dry-run') opts.apply = false // 显式 dry-run 与默认同义
    else if (a === '--json') opts.json = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--path') opts.path = argv[++i]
    else if (a === '--id') opts.id = argv[++i]
    else if (a === '--store-root') {
      // 旧参数：绝对路径模式已删除，给一条能自解释的错误，别让人以为自己拼错了。
      throw new UsageError(
        '--store-root 已移除：虚拟 store 现在固定写仓库内相对路径 ' +
          `${RELATIVE_STORE_DIR}（绝对路径会被提交进 git 跟踪的 pnpm-workspace.yaml，` +
          '一次提交就改掉全机所有 worktree 的 store）；见 --help。',
      )
    } else throw new UsageError(`未知参数：${a}（--help 看用法）`)
  }
  return opts
}

function usage() {
  return [
    '用法：node scripts/worktree-init.mjs [--path <worktree>] [--id <id>] [--apply] [--json]',
    '',
    '默认 dry-run，不写任何文件；只有 --apply 才落盘。',
    '虚拟 store 固定为仓库内相对路径 ' + RELATIVE_STORE_DIR + '：所有 worktree 同一个值，没有绝对路径模式。',
    'id 推导：basename 去掉「jingluo-」前缀 → wt-<rest>；basename 恰为「jingluo」→ wt-main',
    '         （id 只用于输出标识与嵌套检测，不再决定 store 路径）',
    '',
    '硬保护（直接失败，退出码 2）：目标含 jingluo-ui / 解析出的 store 落进 D:/pn /',
    '  落进其它 worktree 的 virtualStoreDir / 跑出自己 worktree 之外（绝对路径或 ../xxx）/',
    '  basename 不合约定且没给 --id。--apply 还要求 basename 以「jingluo-env」开头。',
    '',
    '--apply 写盘后会**自动**跑一次 scripts/check-env-conflicts.mjs，并用它的结果决定退出码。',
    '本脚本不跑 pnpm install、不删任何 store 目录、不碰 D:/jingluo-ui。',
    '',
    '退出码：0 成功且检查通过 / 1 执行失败 / 2 用法或保护性错误 / 3 写盘成功但环境隔离检查未通过',
  ].join('\n')
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return 0
  }

  const worktreePath = normalize(opts.path ? path.resolve(opts.path) : SELF_ROOT)
  const lower = worktreePath.toLowerCase()

  // 硬保护 1：UI 主线，永不修改。
  if (lower.split('/').includes(FORBIDDEN_SEGMENT) || lower.includes(FORBIDDEN_SEGMENT)) {
    throw new UsageError(
      `拒绝执行：目标路径「${worktreePath}」含「${FORBIDDEN_SEGMENT}」。` +
        `UI 主线（D:/jingluo-ui，store 根 D:/pn）是本次隔离的另一侧，绝对不能被改动。`,
    )
  }

  // 硬保护 2：目标不许落在 UI 的 store 根 D:/pn 内部（落进去它的 store 就在 D:/pn 里 = 事故形态）。
  // 按**路径分段**比较绝对路径 —— 裸 startsWith 会把 `D:/pn-stores/wt-x` 误判成在 `D:/pn` 里。
  // 故意放在「目录存在性」检查之前：连 `--path D:/pn/<打错的目录>` 也先被这条挡住，
  // 而且不需要那个目录真的存在（不会在 D:/pn 下创建任何东西）。
  if (isInside(worktreePath, UI_STORE_ROOT)) {
    throw new UsageError(
      `拒绝执行：目标 worktree「${worktreePath}」在 UI 的 store 根「${UI_STORE_ROOT}」内部，` +
        `它的虚拟 store 会落进 D:/pn —— UI 一跑 install 就会清掉不属于它 lockfile 的目录，` +
        `我方链接全部变断链。请换到 D:/pn 之外的目录。`,
    )
  }

  if (!fs.existsSync(worktreePath) || !fs.statSync(worktreePath).isDirectory()) {
    throw new UsageError(`目标路径不存在或不是目录：${worktreePath}`)
  }

  // id 仍然照算（输出标识 + 嵌套检测用），但它不再参与 store 路径 —— store 全机只有一个值。
  // 给了 --id 就不推导：那是「目录名不在约定内」的唯一正当出路（硬保护 5 的另一半）。
  const derived = opts.id
    ? {
        id: opts.id,
        rule: `由 --id 显式指定（basename「${path.basename(worktreePath)}」不在 jingluo / jingluo-<rest> 约定内）`,
      }
    : deriveId(worktreePath)
  const id = derived.id

  const virtualStoreDir = RELATIVE_STORE_DIR
  const resolvedStoreDir = normalize(path.resolve(worktreePath, virtualStoreDir))

  // 硬保护 6：--apply 只受理「新建隔离区」（basename 以 jingluo-env 开头）。
  // 主线 / 构建树 / UI 线一律只读；它们的迁移由用户自己协调。
  const base = path.basename(worktreePath)
  if (opts.apply && !APPLY_ALLOWED_BASENAME.test(base)) {
    throw new UsageError(
      `拒绝 --apply：目标「${worktreePath}」（basename「${base}」）不在可写白名单内。\n` +
        `  --apply 只受理新建隔离区（basename 以「jingluo-env」开头）。\n` +
        `  D:/repos/jingluo、D:/repos/jingluo-build、D:/jingluo-ui 的配置改动必须由各自属主\n` +
        `  在协调后执行（改配置却不重装会让配置与实物不一致）。\n` +
        `  只想看要改什么，去掉 --apply 用默认 dry-run。`,
    )
  }

  // 硬保护 3：写出去的 store 必须留在本 worktree 内 —— 相对路径、且不越过本树。
  // 当前恒成立（值就是 '.pnpm-store'）；留着是因为它挡得住「有人把 RELATIVE_STORE_DIR 改成
  // 绝对路径 / `../xxx`」这类回退，而下面两条嵌套检查都建立在这个前提上。
  if (path.isAbsolute(virtualStoreDir) || !isInside(resolvedStoreDir, worktreePath)) {
    throw new UsageError(
      `拒绝执行：virtualStoreDir「${virtualStoreDir}」解析为「${resolvedStoreDir}」，` +
        `跑到 worktree「${worktreePath}」外面去了。必须是本 worktree 内的相对路径` +
        `（约定 ${RELATIVE_STORE_DIR}）：绝对路径 / ../ 会被写进由 git 跟踪的` +
        ` pnpm-workspace.yaml，一次提交就改掉全机所有 worktree 的 store（a95d8dd 事故）。`,
    )
  }

  // 硬保护 4：store 解析出的绝对路径不许落进 UI 的 store 根 D:/pn。
  // 相对路径下只有「worktree 本身就在 D:/pn 里」才可能（硬保护 2 已挡），这里按**解析后的
  // store 路径**再判一次：防的是将来有人改用别的值、或手工改坏 yaml 后又被本脚本沿用。
  if (isInside(resolvedStoreDir, UI_STORE_ROOT)) {
    throw new UsageError(
      `拒绝执行：虚拟 store「${resolvedStoreDir}」落在 UI 的 store 根「${UI_STORE_ROOT}」内部。` +
        `UI 一跑 install 就会清掉不属于它 lockfile 的目录，我方链接全部变断链。`,
    )
  }

  // 硬保护 5：store 不许落在任何其它 worktree 的 virtualStoreDir 内部（事故形态的另一半）。
  // 已知 worktree = git worktree list + 硬编码名单 + 目标自己的祖先链；比较对象是**解析后的
  // 绝对路径**，按路径分段比较，绝不是字符串前缀。
  {
    const conflicts = collectKnownStores(discoverKnownWorktrees(worktreePath))
      .filter((k) => normalize(k.worktree) !== worktreePath)
      .filter((k) => isInside(resolvedStoreDir, k.virtualStoreDir))

    if (conflicts.length > 0) {
      const list = conflicts.map((c) => `${c.worktree} → ${c.virtualStoreDir}`).join('；')
      throw new UsageError(
        `拒绝执行：虚拟 store「${resolvedStoreDir}」嵌套在其它 worktree 的 store 内部（${list}）。` +
          `对方一跑 install 就会清掉不属于它 lockfile 的目录（我方链接全断）。` +
          `把本 worktree 挪到别人的 store 目录之外再重试（store 本身不要再往别处指）。`,
      )
    }
  }

  const yamlPath = path.join(worktreePath, 'pnpm-workspace.yaml')
  const npmrcPath = path.join(worktreePath, '.npmrc')

  const yamlPlan = applyVirtualStoreDir(yamlPath, virtualStoreDir)
  const npmrcPlan = purgeNpmrcKeys(npmrcPath)

  // 原 yaml 里那个值解析到哪里？若是绝对路径、或 `../` 跳出本树，说明有人手工改回去过 ——
  // 不拦（改回 .pnpm-store 正是本脚本的职责），但要在输出里明说，别让人以为只是「格式变了」。
  const previousValue = yamlPlan.before
  const previousResolved =
    previousValue === null ? null : normalize(path.resolve(worktreePath, previousValue))
  const previousWasOutside = previousResolved !== null && !isInside(previousResolved, worktreePath)

  const changes = []
  changes.push({
    file: toPosix(yamlPath),
    what: 'virtualStoreDir',
    action: yamlPlan.action,
    before: yamlPlan.before,
    after: yamlPlan.after,
  })
  changes.push({
    file: toPosix(npmrcPath),
    what: 'pnpm 专有键',
    action: npmrcPlan.action,
    removedKeys: npmrcPlan.removedKeys,
    liveKeysRemaining: npmrcPlan.liveKeysRemaining,
  })

  const anyChange = yamlPlan.action !== 'unchanged' || npmrcPlan.action !== 'unchanged'

  let conflicCheck
  if (opts.apply) {
    if (yamlPlan.write !== null) fs.writeFileSync(yamlPath, yamlPlan.write, 'utf8')
    if (npmrcPlan.unlink) fs.rmSync(npmrcPath, { force: true })
    else if (npmrcPlan.write !== null) fs.writeFileSync(npmrcPath, npmrcPlan.write, 'utf8')
    conflicCheck = runEnvConflictsCheck(worktreePath, resolvedStoreDir, false)
  } else {
    conflicCheck = runEnvConflictsCheck(worktreePath, resolvedStoreDir, true)
  }

  const result = {
    ok: true,
    applied: opts.apply,
    dryRun: !opts.apply,
    worktree: worktreePath,
    id,
    rule: derived.rule,
    virtualStoreDir,
    resolvedStoreDir,
    previousValue,
    previousWasOutside,
    changes,
    envConflictsCheck: conflicCheck,
    idempotent: !anyChange,
    changed: anyChange && opts.apply,
    // 写盘后用 check-env-conflicts 的结果决定退出码（见下方 EXIT_CHECK_FAILED）。
    checkFailed: Boolean(conflicCheck.ran && conflicCheck.ok === false),
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    // JSON 模式同样由检查结果决定退出码：调用方（CI / 上层脚本）不该拿到绿的退出码。
    return result.checkFailed ? EXIT_CHECK_FAILED : 0
  }

  const lines = []
  lines.push(`worktree   : ${worktreePath}`)
  lines.push(`id 推导    : ${derived.rule}`)
  lines.push(`虚拟 store : ${virtualStoreDir}（解析为 ${resolvedStoreDir}）`)
  lines.push('')
  for (const c of changes) {
    const detail =
      c.what === 'pnpm 专有键'
        ? `removed=${c.removedKeys.length ? c.removedKeys.join(',') : '(无)'} 剩余有效键=${c.liveKeysRemaining}`
        : `${c.before === null ? '(缺省)' : c.before} → ${c.after}`
    lines.push(`[${c.action}] ${c.file}  ${detail}`)
  }
  if (result.previousWasOutside) {
    lines.push('')
    lines.push(
      `⚠ 原值「${result.previousValue}」解析为「${previousResolved}」，跑出了本 worktree ——` +
        ` 那是 a95d8dd 之前（或有人手工改回）的绝对路径写法，本次已改回 ${RELATIVE_STORE_DIR}；` +
        ' 改完配置要由该 worktree 属主重装，实物链接才会与配置对齐。',
    )
  }
  lines.push('')
  lines.push(
    result.envConflictsCheck.ran
      ? `env 冲突复查：exit=${result.envConflictsCheck.exitCode} ${result.envConflictsCheck.ok ? '通过' : '未通过'}`
      : `env 冲突复查：跳过（${result.envConflictsCheck.reason}）`,
  )
  // 复查的实际输出要给人看见（尤其是 FAIL 段后面那串可执行修复命令）。
  if (result.envConflictsCheck.ran && result.envConflictsCheck.stdout) {
    lines.push('')
    lines.push('---- check-env-conflicts 输出 ----')
    lines.push(result.envConflictsCheck.stdout)
    lines.push('---- 输出结束 ----')
  }
  lines.push(
    opts.apply
      ? result.changed
        ? '已写入。下一步：**由该 worktree 属主**在该目录跑 pnpm install --frozen-lockfile'
        : '本来就是合规的，没有改动（幂等）。'
      : '（dry-run：未写任何文件；确认无误后加 --apply 才会落盘）',
  )
  if (result.checkFailed) {
    lines.push('')
    lines.push('!! 写盘已完成，但环境隔离检查未通过 —— 退出码 ' + EXIT_CHECK_FAILED + '。修复命令见上面复查输出的 FAIL 段。')
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  return result.checkFailed ? EXIT_CHECK_FAILED : 0
}

try {
  process.exitCode = main()
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`worktree-init: ${err.message}\n`)
    process.exitCode = 2
  } else {
    process.stderr.write(`worktree-init: 执行失败：${err && err.stack ? err.stack : err}\n`)
    process.exitCode = 1
  }
}
