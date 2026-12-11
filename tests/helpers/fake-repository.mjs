// 会话存储合同套件的「内存 fake 后端」—— 与具体后端无关，供合同套件与后续接线共用（T4 G8 收口）。
//
// 为什么抽到 helpers（原来定义在 tests/unit/p3a-fake-repository-contract.test.mjs 里）：
// 定义在 `*.test.mjs` 里，别的文件 import 它就会把那 33 条合同用例连带注册一遍，
// 于是 `t4-repository-parity` 只能自己再抄一份同语义实现（G6 的接线缺口）。
// 现在 fake、能力声明、已知缺陷登记都在这里，后续 SQLite / 其它适配器接线直接：
//   import { FAKE_CAPABILITIES, makeFakeBackend, makeFakeRepo } from '../helpers/fake-repository.mjs'
//
// 静态 import 的 `.ts`（`integrity.ts`）**零依赖**，所以不要求调用方先装 `.js→.ts` hook ——
// 别在这个被测模块里加 import，那会把 helper 变成「必须先装 hook 才能 import」的脆弱件。
//
// 顺序口径（G8 明确要求声明）：内存 fake 用 Map 插入序 → summaryOrder = 'unspecified'；
// IDB 是 'id-asc'。两者顺序口径不同，所以**摘要必须按集合比、不能按顺序比**
// （见 tests/unit/t4-repository-parity.test.mjs 的 parity()）。
//
// 序列化口径（W10-06 D1/D2/D3）：显式 undefined 不落盘、摘要 pinnedAt 缺键即未置顶、
// 时间戳必须是非负整数 —— 三个后端调用同一份 `packages/infrastructure/src/storage/integrity.ts`，
// 不是各自抄一遍。详见 `src/services/chat/storage/README.md`。
//
// 已知缺陷：这个内存实现「整会话替换后不清理旧附件」是它的真实缺陷，所以它登记
// KD-FILE-ORPHAN-ON-REPLACE（fake 侧登记，与 IDB_KNOWN_DEFECTS 无关——IDB 那条已由 W4-D 修好）。

import {
  assertSessionTimestamps,
  requireIntegerTimestamp,
  withoutUndefined,
} from '../../packages/infrastructure/src/storage/integrity.ts'

/** 内存 fake 的摘要顺序口径：Map 插入序，即「不作保证」。调用方必须自行排序。 */
export const FAKE_SUMMARY_ORDER = { summaryOrder: 'unspecified' }

/** 内存 fake 的能力声明：字段集合必须与合同套件的 CAP_KEYS 一致。 */
export const FAKE_CAPABILITIES = Object.freeze({
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  ...FAKE_SUMMARY_ORDER,
})

/** 内存 fake 自己登记的已知缺陷（见文件头：它确实不清理「替换后不再被引用」的原件）。 */
export const FAKE_KNOWN_DEFECTS = Object.freeze(['KD-FILE-ORPHAN-ON-REPLACE'])

const clone = (v) => structuredClone(v)
const fileIdsOf = (s) => [...new Set(s.messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : [])))]

/**
 * 摘要的 `pinnedAt` 口径（W10-06 D2）：**缺键即未置顶** —— 只有数字出键，`null` / `undefined` 都不出。
 * 与 `toSessionSummary`（IDB）和 `ORDER BY pinned_at`（SQLite）同一口径，见 `src/services/chat/storage/README.md`。
 */
const summaryOf = (s) => ({
  id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
  ...(typeof s.pinnedAt === 'number' ? { pinnedAt: s.pinnedAt } : {}),
})

// 落盘口径（W10-06 D1/D3）：时间戳校验 + 剥 undefined 键都由
// `src/services/chat/storage/integrity.ts` 提供，与 `chat/db.ts`（IDB）、`sqlite/repository.ts` 是
// **同一份实现** —— 「三方一致」不是三处各抄一遍碰巧相同。
// 为什么 fake 也要校验：fake 是合同套件里的参照实现，它宽容一点就等于把 SQLite 的失败关闭
// 测成「SQLite 特例」。非整数时间戳、显式 undefined 键在三个后端上必须是同一个结论。

/**
 * 内存实现。`fault` 指定一种**故意的错误**，undefined 表示正确实现；负控靠它证明合同用例有鉴别力：
 *   alias / drop-fields / truncate / fat-summary / empty-object / non-atomic / fixed /
 *   pin-undefined-key（取消置顶后残留 `pinnedAt: null` 键）/ leak-files
 */
export const makeFakeRepo = (fault) => {
  const sessions = new Map()
  const files = new Map()
  // `alias` 是刻意的错误实现（把调用方的对象按引用存下），那条路径不做归一化。
  const stored = (s) => (fault === 'alias' ? s : withoutUndefined(clone(s)))
  const prepare = (s) => {
    if (fault === 'drop-fields') {
      const c = clone(s)
      for (const m of c.messages) { delete m.selectedChildId }
      delete c.futureField
      return withoutUndefined(c)
    }
    if (fault === 'truncate') {
      const c = clone(s)
      for (const m of c.messages) { if (m.role === 'user') { m.content = m.content.slice(0, 1000) } }
      return withoutUndefined(c)
    }
    return stored(s)
  }
  const repo = {
    async loadSessionSummaries() {
      return [...sessions.values()].map((s) => (fault === 'fat-summary' ? { ...summaryOf(s), messages: clone(s.messages) } : summaryOf(s)))
    },
    async loadSession(id) {
      if (!sessions.has(id)) { return fault === 'empty-object' ? {} : undefined }
      return stored(sessions.get(id))
    },
    async saveSession(session, fs = []) {
      // D3：时间戳不合法一律失败关闭（在写任何东西之前，库里一个字节都不动）。
      assertSessionTimestamps(session)
      if (fault === 'non-atomic') { sessions.set(session.id, prepare(session)) }
      const staged = fs.map((f) => [f.id, f.blob]) // 不可序列化的附件在此抛错
      for (const f of fs) { clone(f) }
      for (const [id, blob] of staged) { files.set(id, blob) }
      sessions.set(session.id, prepare(session))
      if (fault === 'fixed') {
        const used = new Set([...sessions.values()].flatMap(fileIdsOf))
        for (const id of [...files.keys()]) { if (!used.has(id)) { files.delete(id) } }
      }
    },
    async pinSession(id, pinnedAt) {
      // D3：置顶时间戳同样必须是非负整数（非整数失败关闭，不静默存成小数）。
      if (pinnedAt !== undefined) { requireIntegerTimestamp(pinnedAt, 'pinSession 的 pinnedAt') }
      const s = sessions.get(id)
      if (!s) { return }
      if (pinnedAt !== undefined) { s.pinnedAt = pinnedAt }
      // `pin-undefined-key`（负控）：取消置顶后残留**键**。残留值刻意写 null ——
      // W10-06 之后显式 undefined 在三个后端上都不落盘（D1），写 undefined 已经残留不下来，
      // 只有 null 才是「未置顶却留着键」的真实事故形状。
      else if (fault === 'pin-undefined-key') { s.pinnedAt = null }
      else { delete s.pinnedAt }
    },
    async renameSession(id, title) {
      const s = sessions.get(id)
      if (s) { s.title = title }
    },
    async deleteSession(id) {
      const s = sessions.get(id)
      sessions.delete(id)
      if (!s || fault === 'leak-files') { return }
      const still = new Set([...sessions.values()].flatMap(fileIdsOf))
      for (const f of fileIdsOf(s)) { if (!still.has(f)) { files.delete(f) } }
    },
    async loadFile(id) { return files.get(id) },
  }
  return repo
}

/**
 * 合同套件要的 makeRepo() 工厂：每次调用返回一份全新的空库 + 能力声明 + 已知缺陷登记。
 *   makeFakeBackend()                                  → 正确实现（登记 fake 自己的缺陷）
 *   makeFakeBackend('drop-fields')                     → 负控：故意丢字段
 *   makeFakeBackend('fixed', { knownDefects: [] })     → 已修复缺陷、不登记 KD
 */
export const makeFakeBackend = (fault, { caps = FAKE_CAPABILITIES, knownDefects = [] } = {}) => async () => ({
  repo: makeFakeRepo(fault), capabilities: caps, knownDefects: [...knownDefects],
})
