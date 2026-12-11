// [layer: unit | 依赖: 无（纯 Node：只 spawn `scripts/check-doc-refs.mjs`） | 耗时: <3s]
//
// W10-02：文档引用门禁（GitHub issue #290）清零之后的两道锁。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w10-02-doc-refs-zero.test.mjs
//
// [1] **真仓现在是干净的**：`check-doc-refs.mjs` exit 0，且输出里既没有 `FAIL n` 也没有
//     `WARN n` 分组。W10-02 之前这里是 34 FAIL + 2 WARN（裸 `reply.ts:NN` 在
//     `chat/reply.ts` 与 `chat/pure/reply.ts` 之间无法定位；`store.ts:462…1163` 在 W8-05
//     把 store.ts 瘦身到 253 行之后全部越界；`host.md` 两条引到结构行 `}`）。
//     把「0 FAIL」写进用例，是因为这条门禁**只跑一次很容易被下一次重构再弄漂**——
//     行号一旦漂移，红的是这条用例，不是三天后的读者。
// [2] **负向对照（铁律 9）**：往 `docs/BUILD.md` 塞一条 `reply.ts:99999`
//     → 必须 exit 1 且报出这一条；还原后必须回到 exit 0。没有 [2]，[1] 无法区分
//     「我真的扫了」和「脚本什么都没检查就 exit 0」。
//
// 为什么不直接调用脚本里的函数：门禁的判定口径全在 `main()` 里（含豁免目录、行号/空行/
// 结构行四关）。改写成 import 一个函数等于把被测对象换成我自己写的一份，测不到真门禁。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const SCRIPT = path.join(ROOT, 'scripts/check-doc-refs.mjs')
// 注入目标必须是**未被豁免**的活文档：check-doc-refs.mjs 的 EXEMPT_PREFIXES 里
// `docs/capability-matrix.md` 整份豁免（老 Web 壳退役时把当时状态的快照文档一律放行），
// 往它里面塞坏引用只会被计入「豁免」、永远不参与判定 —— 那样 [2]/[4] 的负向对照就恒绿了。
const DOC_REL = 'docs/BUILD.md'
const DOC = path.join(ROOT, DOC_REL)

/** 注入的坏引用：裸名 + 越界行号（两个同名 reply.ts → 解析阶段就 FAIL） */
const BAD_REF = 'reply.ts:99999'

/** 跑真门禁，返回退出码与 stdout（stderr 里是 undici 的实验性警告，不参与判定） */
const runGate = () => {
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(result.error, undefined, `门禁没能启动：${String(result.error)}`)
  return { status: result.status, stdout: result.stdout ?? '' }
}

/** 输出里出现 `FAIL n` / `WARN n` 分组即视为不合格（nginx 风格：只看行首，详情行不算） */
const groups = (stdout) => ({
  fail: /^FAIL \d+/m.test(stdout),
  warn: /^WARN \d+/m.test(stdout),
})

test('W10-02 [1] 真仓 check-doc-refs 全绿：exit 0 且没有 FAIL / WARN 分组', () => {
  const { status, stdout } = runGate()
  const { fail, warn } = groups(stdout)
  assert.equal(fail, false, `仍有 FAIL 分组：\n${stdout}`)
  assert.equal(warn, false, `仍有 WARN 分组：\n${stdout}`)
  assert.equal(status, 0, `门禁 exit ${String(status)}：\n${stdout}`)
  // 正证：确实扫了文档、确实判定了带行号的引用（否则上面两个 false 只说明它没干活）
  assert.match(stdout, /扫描 \d+ 个文档/, '输出里没有扫描摘要，门禁可能没真跑起来')
  assert.match(stdout, /带行号引用 [1-9]\d* 处/, '带行号引用数为 0，判定口径可能被改坏了')
  assert.match(stdout, /合格/, '输出里没有「合格」结论')
})

test('W10-02 [2] 负向对照：塞一条 reply.ts:99999 必红，还原后必绿', () => {
  const original = readFileSync(DOC, 'utf8')
  try {
    writeFileSync(DOC, `${original}\n- 负向对照（W10-02）：\`${BAD_REF}\`\n`)

    const injected = runGate()
    assert.equal(groups(injected.stdout).fail, true, `注入坏引用后没有 FAIL 分组：\n${injected.stdout}`)
    assert.equal(injected.status, 1, `注入坏引用后 exit 应为 1，实际 ${String(injected.status)}`)
    assert.ok(injected.stdout.includes(BAD_REF), `FAIL 详情里没有点名 ${BAD_REF}：\n${injected.stdout}`)
    assert.match(injected.stdout, /不合格/, '注入坏引用后没有给出不合格结论')
  } finally {
    writeFileSync(DOC, original)
  }

  // 还原必须真的回到绿：这条断言同时保护「上面那次 writeFileSync 没把文档写坏」
  assert.equal(readFileSync(DOC, 'utf8'), original, '还原后的文档与原文不一致')
  const restored = runGate()
  const { fail, warn } = groups(restored.stdout)
  assert.equal(fail, false, `还原后仍有 FAIL 分组：\n${restored.stdout}`)
  assert.equal(warn, false, `还原后仍有 WARN 分组：\n${restored.stdout}`)
  assert.equal(restored.status, 0, `还原后 exit ${String(restored.status)}：\n${restored.stdout}`)
})

// ---------------------------------------------------------------------------
// [3]/[4] 假红修复（#533 文档门禁复跑）的反向对照
//
// 病根：`scripts/build/` 是**构建脚本源码**，但旧实现按目录**名**跳过 `build`（把它们当成
// `dist/` 一类产物），于是 `docs/BUILD.md` / `docs/ENV-ISOLATION.md` 里 4 处指向
// `scripts/build/env-init.mjs`、`scripts/build/lib/paths.mjs`、`scripts/build/compile.mjs`
// 的引用全被判「文件不存在」——文件明明在库里。
//
// 修法是把 `scripts/build` 加进建索引时**按完整相对路径**放行的名单，不是「凡叫 build 都放行」。
// 所以 [4] 必须证伪：同一个目录下的**不存在**文件、以及**越界行号**仍要被拦下；
// 缺了 [4]，[3] 无法区分「索引真的补上了」和「整个 scripts/build 被无条件忽略了」。
const BUILD_SOURCE_REF = 'scripts/build/lib/paths.mjs'
const BUILD_MISSING_REF = 'scripts/build/__doc_refs_no_such_probe__.mjs'
const BUILD_OOR_REF = 'scripts/build/lib/paths.mjs:99999'

/** 往真实文档末尾注入一行引用，跑门禁，然后**必定**还原原文 */
const withInjectedRef = (ref, run) => {
  const original = readFileSync(DOC, 'utf8')
  try {
    writeFileSync(DOC, `${original}\n- 门禁对照（W10-02 #533）：\`${ref}\`\n`)
    return run()
  } finally {
    writeFileSync(DOC, original)
  }
}

test('W10-02 [3] 正例：scripts/build 下的真实源码不再是「文件不存在」', () => {
  const result = withInjectedRef(BUILD_SOURCE_REF, runGate)
  assert.equal(groups(result.stdout).fail, false, `真实源码被误判为不存在：\n${result.stdout}`)
  assert.equal(result.status, 0, `注入真实源码路径后 exit ${String(result.status)}：\n${result.stdout}`)
  // 还原后再确认一次：注入没把文档写坏，也没留下假红
  const restored = runGate()
  assert.equal(restored.status, 0, `还原后 exit ${String(restored.status)}：\n${restored.stdout}`)
})

test('W10-02 [4] 反例：scripts/build 下的不存在文件 / 越界行号仍然必红', () => {
  const missing = withInjectedRef(BUILD_MISSING_REF, runGate)
  assert.equal(groups(missing.stdout).fail, true, `不存在的文件没有被拦下：\n${missing.stdout}`)
  assert.equal(missing.status, 1, `不存在的文件 exit 应为 1，实际 ${String(missing.status)}`)
  assert.ok(missing.stdout.includes(BUILD_MISSING_REF), `FAIL 详情里没有点名 ${BUILD_MISSING_REF}：\n${missing.stdout}`)
  assert.match(missing.stdout, /文件不存在/, '没有给出「文件不存在」的判定理由')

  const outOfRange = withInjectedRef(BUILD_OOR_REF, runGate)
  assert.equal(groups(outOfRange.stdout).fail, true, `越界行号没有被拦下：\n${outOfRange.stdout}`)
  assert.equal(outOfRange.status, 1, `越界行号 exit 应为 1，实际 ${String(outOfRange.status)}`)
  assert.ok(outOfRange.stdout.includes(BUILD_OOR_REF), `FAIL 详情里没有点名 ${BUILD_OOR_REF}：\n${outOfRange.stdout}`)
  assert.match(outOfRange.stdout, /行号越界/, '没有给出「行号越界」的判定理由')

  const restored = runGate()
  assert.equal(groups(restored.stdout).fail, false, `还原后仍有 FAIL 分组：\n${restored.stdout}`)
  assert.equal(restored.status, 0, `还原后 exit ${String(restored.status)}：\n${restored.stdout}`)
})
