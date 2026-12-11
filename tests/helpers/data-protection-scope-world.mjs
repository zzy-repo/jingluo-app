// [helper] 数据保护 / 墓碑用例的内存装配替身（#189 墓碑账号隔离用例用）。
//
// 为什么抽到这里：一份可用的 `MobileDataProtectionDepsInput` 需要内存 `FilePort`、内存会话仓、
// 空的 A 类数据源与写端口，以及「按调用时现读」的活动 scope。这些在 r2scope-isolation /
// s03-txn / 本用例里都要一份，逐字抄一遍就是 check-test-duplication 的 R1（≥20 行逐字重复）。
//
// 用法（必须先 `installTsResolve()`，本文件用顶层 await 解析 `.ts` 源码）：
//   const { makeScopeWorld } = await import('../helpers/data-protection-scope-world.mjs')
//   const world = makeScopeWorld({ scope: { current: 'acct-A' }, readPort: () => port })
//
// `scope` 是**可变持有者**而不是字符串：切换账号 = 改 `holder.current`，不重建装配 ——
// 与生产的 `scopeId: () => accounts.readScopeId()` 同形，避免「切号只换了变量，装配还指着旧仓」。
import { createHash } from 'node:crypto'

import { loadTsModule } from './dom-env.mjs'

// 路径口径的**唯一实现**已随 Phase 2 搬家：`src/services/platform/filePort.ts` 在 commit 030b9149
// （退役老 Web 壳）里被删，`FilePortError` / `normalizeLogicalPath` 现在住在契约包
// `packages/contracts/src/files.ts`（= `@jingluo/contracts/files`，生产侧所有实现都从这里取）。
const { FilePortError, normalizeLogicalPath } = await loadTsModule('packages/contracts/src/files.ts')
const { createMobileDataProtectionDeps, scopeKeyOf } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)

export const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

/** 会话替身：只有恢复判定关心的字段（id / title / 一条消息）。 */
export const sessionOf = (id, { text = '你好' } = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: 900,
  updatedAt: 1000,
  rootMessageId: 'm-1',
  messages: [
    { id: 'm-1', role: 'user', content: text, createdAt: 901, parentId: null, files: [] },
    {
      id: 'm-2',
      role: 'assistant',
      createdAt: 902,
      parentId: 'm-1',
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: '回答' }],
    },
  ],
})

/** 内存 FilePort：逻辑路径 → 字节，行为与真文件端口一致（缺文件抛 `not_found`）。 */
export const memoryFilePort = () => {
  const map = new Map()
  const read = (path) => {
    const bytes = map.get(normalizeLogicalPath(path))
    if (bytes === undefined) {
      throw new FilePortError('not_found', `缺少文件 ${path}`)
    }
    return bytes
  }
  return {
    map,
    async readBytes(path) {
      return read(path).slice()
    },
    async writeBytes(path, bytes) {
      map.set(normalizeLogicalPath(path), new Uint8Array(bytes))
    },
    async writeAtomic(path, bytes) {
      map.set(normalizeLogicalPath(path), new Uint8Array(bytes))
      return { byteLength: bytes.byteLength }
    },
    async stat(path) {
      const bytes = map.get(normalizeLogicalPath(path))
      return bytes === undefined ? null : { byteLength: bytes.byteLength }
    },
    async exists(path) {
      return map.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      map.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...map.keys()].filter((path) => head === '' || path.startsWith(head)).sort()
    },
  }
}

/** 内存会话仓：`saved` 记录写回顺序 —— 断言「到底哪些会话被装回来了」的观察点。 */
export const memorySessionStore = () => {
  const map = new Map()
  const saved = []
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
  return {
    map,
    saved,
    put(...sessions) {
      for (const session of sessions) {
        map.set(session.id, clone(session))
      }
    },
    clear() {
      map.clear()
    },
    port: {
      async loadSessionSummaries() {
        return [...map.values()].map((session) => ({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        }))
      },
      async loadSession(id) {
        return clone(map.get(id))
      },
      async saveSession(session) {
        map.set(session.id, clone(session))
        saved.push(session.id)
      },
      async renameSession(id, title) {
        const found = map.get(id)
        if (found !== undefined) {
          map.set(id, { ...clone(found), title })
        }
      },
      async deleteSession(id) {
        map.delete(id)
      },
    },
  }
}

/** 空的 A 类数据源 / 写端口：本组用例只关心会话与墓碑，其余分区保持「没有」。 */
const emptySources = () => {
  const metas = new Map()
  const originals = new Map()
  const sections = { drafts: [], settings: {}, appAssets: [], memories: [] }
  return {
    sources: {
      attachments: {
        readMeta: async (id) => metas.get(id),
        readOriginal: async (id) => {
          const bytes = originals.get(id)
          return bytes === undefined ? undefined : bytes.slice()
        },
        writeMeta: async (meta) => {
          metas.set(meta.id, { ...meta })
        },
        writeOriginal: async (id, bytes) => {
          originals.set(id, new Uint8Array(bytes))
        },
        deleteOriginal: async (id) => { originals.delete(id) },
        deleteMeta: async (id) => { metas.delete(id) },
      },
      readDrafts: async () => sections.drafts,
      readSettings: async () => sections.settings,
      readAppAssets: async () => sections.appAssets,
      readMemories: async () => sections.memories,
    },
    writers: {
      writeDrafts: async (drafts) => {
        sections.drafts = drafts
      },
      writeSettings: async (settings) => {
        sections.settings = settings
      },
      writeAppAssets: async (assets) => {
        sections.appAssets = assets
      },
      writeMemories: async (memories) => {
        sections.memories = memories
      },
    },
  }
}

/**
 * 装配一份「生产形状」的 dataProtection 替身。
 *
 * @param scope    可变持有者 `{ current: 'acct-A' }`；切号只改 `current`
 * @param readPort `() => TombstoneReadPort`：**每次调用时现取**端口，
 *                 这样负向对照可以只换端口、其余装配与恢复点一字不动（单一变量）。
 */
export const makeScopeWorld = ({ scope = { current: 'acct-A' }, readPort, now = () => 1_700_000_000_000 } = {}) => {
  const files = memoryFilePort()
  const sessions = memorySessionStore()
  const { sources, writers } = emptySources()

  const wiring = createMobileDataProtectionDeps({
    files,
    sessionStore: sessions.port,
    sha256Hex,
    // 用例不碰真机密钥库：走显式明文分支（归档结构完整，只是不加密，见 P0-04 的 opt-in）。
    allowPlaintext: true,
    plaintextReason: '单测：不碰真机密钥库',
    scopeId: () => scope.current,
    tombstones: { listDeletedSessionIds: async () => readPort().listDeletedSessionIds() },
    revision: { read: async () => 'rev-1' },
    snapshot: sources,
    restoreSections: writers,
    now,
  })

  /** 拍一份恢复点（走生产入口 `guard`），返回它的 id。 */
  const takePoint = async () => {
    await wiring.guard(async () => undefined)
    const rows = await wiring.catalog.list()
    if (rows.length === 0) {
      throw new Error('备份后应有恢复点')
    }
    return rows[rows.length - 1].id
  }

  return {
    scope,
    files,
    sessions,
    sources,
    wiring,
    takePoint,
    switchTo(scopeId) {
      scope.current = scopeId
    },
    /** 当前 scope 的暂存区根（与生产的 key 派生同口径）。 */
    stagingRootOf: (scopeId = scope.current) => `restore-staging/${scopeKeyOf(scopeId)}`,
  }
}

export { createMobileDataProtectionDeps, scopeKeyOf }
