// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-5 · 会话纯函数切片守卫：pureSessions.ts 可独立运行，不依赖 store / i18n / db / idb。
// 1) 静态守卫：只允许 utils/format 与 types（type-only）两条依赖，且扫描器有负向自证；
// 2) 行为保持：与 bad889fa 时 sessionGroups.ts 的原实现（内嵌参照）在随机输入上逐组一致，
//    并用变异体证明这个对比能抓到边界偏移；
// 3) 旧入口 sessionGroups.ts 仍导出 groupSessions，只负责注入默认 translate 与本地日界（W8-01 起纯层不再自己读时区）。
import { installTsResolve } from '../helpers/dom-env.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// 只有「`.js` 说明符 → `.ts` 源码」这条规则，没有模块桩
installTsResolve()

const PURE = new URL('../../src/services/chat/pureSessions.ts', import.meta.url)
const { groupSessionsPure } = await import(PURE.href)
const { monthKey } = await import(new URL('../../src/utils/format.ts', import.meta.url).href)

const DAY = 86_400_000
const now = new Date(2026, 10, 27, 10, 0, 0).getTime()
const at = (daysAgo) => now - daysAgo * DAY
const s = (id, updatedAt) => ({ id, title: id, updatedAt })
const t = (key) => `<${key}>`
/** W8-01：日界改为注入，纯层不再 new Date；这里给的就是搬家前的本地时区口径 */
const localStartOfDay = (atMs) => {
  const date = new Date(atMs)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 去掉注释后返回非法依赖清单：模块说明符不在白名单、或出现平台/状态相关标识。 */
const ALLOWED_SPECS = ['../../utils/format.js', './types.js']
const BANNED = ['i18n', 'store', 'db.js', 'idb', 'react', '@capacitor', 'document.', 'window.', 'localStorage', 'Date.now']
const scan = (source) => {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const specs = [...src.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  const problems = specs.filter((spec) => !ALLOWED_SPECS.includes(spec)).map((spec) => `import ${spec}`)
  for (const word of BANNED) if (src.includes(word)) problems.push(`banned ${word}`)
  return problems
}

test('静态守卫：pureSessions.ts 只依赖 utils/format 与 types，且 types 为 type-only', () => {
  const raw = readFileSync(PURE, 'utf8')
  assert.deepEqual(scan(raw), [])
  assert.match(raw, /import type \{[^}]*\} from '\.\/types\.js'/)
})

test('静态守卫负向自证：被污染的源码必须被扫描器判红', () => {
  const polluted = [
    "import { translate } from '../../i18n/index.js'\nexport const x = 1",
    "import { useChatStore } from './store.js'\nexport const x = 1",
    "import { loadSession } from './db.js'\nexport const x = 1",
    'export const x = () => Date.now()',
    'export const x = () => window.innerWidth',
  ]
  for (const source of polluted) assert.notDeepEqual(scan(source), [], source)
  // 注释里提到 i18n 不算依赖
  assert.deepEqual(scan("// 不依赖 i18n / store\nimport { monthKey } from '../../utils/format.js'"), [])
})

/** 参照实现：逐字取自 bad889fa 的 sessionGroups.ts（t 即注入的 translate）；cutoff7 仅供变异体使用。 */
const referenceGroups = (sessions, nowMs, tr, cutoff7 = 7) => {
  const startOfDay = (time) => new Date(time).setHours(0, 0, 0, 0)
  const groups = []
  for (const session of sessions) {
    const diff = Math.floor((nowMs - startOfDay(session.updatedAt)) / DAY)
    const key =
      diff <= 0
        ? 'sessionHistoryTimelineLabelToday'
        : diff <= 1
          ? 'sessionHistoryTimelineLabelYesterday'
          : diff < cutoff7
            ? 'sessionHistoryTimelineLabel7days'
            : diff < 30
              ? 'sessionHistoryTimelineLabel30days'
              : null
    const groupKey = key ?? monthKey(session.updatedAt) ?? ''
    const last = groups.at(-1)
    if (last?.key === groupKey) last.sessions.push(session)
    else groups.push({ key: groupKey, label: key ? tr(key) : groupKey, sessions: [session] })
  }
  return groups
}

// 固定种子的伪随机，保证可复现；边界天数 0/1/6/7/29/30 与月份区间重点覆盖。
const lcg = (seed) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
const makeSessions = (rand, n) =>
  Array.from({ length: n }, (_, i) => {
    const days = [0, 1, 2, 6, 7, 29, 30, 31, 90, 400][Math.floor(rand() * 10)]
    return s(`s${i}`, at(days) - Math.floor(rand() * DAY * 0.9))
  })

test('行为保持：与原实现在随机输入上逐组一致（含边界天数）', () => {
  const rand = lcg(20261127)
  for (let round = 0; round < 200; round++) {
    const sessions = makeSessions(rand, Math.floor(rand() * 12))
    assert.deepEqual(
      groupSessionsPure(sessions, now, t, localStartOfDay),
      referenceGroups(sessions, now, t)
    )
  }
})

test('行为保持负向自证：边界偏移的变异体必须与纯函数不一致', () => {
  const sessions = [s('a', at(7))]
  const real = groupSessionsPure(sessions, now, t, localStartOfDay)
  const mutant = referenceGroups(sessions, now, t, 8)
  assert.notDeepEqual(real, mutant)
  assert.equal(real[0].key, 'sessionHistoryTimelineLabel30days')
})

test('分组：文案经注入的 translate，月份组不翻译；空输入与 now 注入', () => {
  const groups = groupSessionsPure(
    [s('a', at(0)), s('b', at(1)), s('c', at(5)), s('d', at(20)), s('e', at(100))],
    now,
    t,
    localStartOfDay
  )
  assert.deepEqual(
    groups.slice(0, 4).map((g) => [g.key, g.label]),
    [
      ['sessionHistoryTimelineLabelToday', '<sessionHistoryTimelineLabelToday>'],
      ['sessionHistoryTimelineLabelYesterday', '<sessionHistoryTimelineLabelYesterday>'],
      ['sessionHistoryTimelineLabel7days', '<sessionHistoryTimelineLabel7days>'],
      ['sessionHistoryTimelineLabel30days', '<sessionHistoryTimelineLabel30days>'],
    ]
  )
  assert.match(groups[4].key, /^\d{4}-\d{2}$/)
  assert.equal(groups[4].label, groups[4].key)
  assert.deepEqual(groupSessionsPure([], now, t, localStartOfDay), [])
  assert.equal(
    groupSessionsPure([s('a', at(0))], now + 2 * DAY, t, localStartOfDay)[0].key,
    'sessionHistoryTimelineLabel7days'
  )
})

test('旧入口 sessionGroups.ts 仍导出 groupSessions，仅注入默认 translate', () => {
  // i18n 在 Node 下依赖浏览器环境，这里只做静态契约检查，避免把 i18n 拉进纯测试
  const legacy = readFileSync(new URL('../../src/services/chat/sessionGroups.ts', import.meta.url), 'utf8')
  assert.match(legacy, /export const groupSessions\b/)
  assert.match(legacy, /groupSessionsPure\(sessions, now, t, startOfDay\)/)
  assert.match(legacy, /from '\.\/pureSessions\.js'/)
  assert.match(legacy, /= translate/)
  assert.match(legacy, /= localStartOfDay/)
  // 本地日界实现必须留在装配层（纯层不得出现 new Date）
  assert.match(legacy, /new Date\(atMs\)/)
})
