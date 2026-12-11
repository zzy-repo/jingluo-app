/**
 * 会话抽屉（整屏 `app/(screen)/sessions.tsx`）的端口装配 —— **壳装配层**，不是视图。
 *
 * Issue #21 第 6 条：这段代码原先住在路由文件里（`app/(screen)/sessions.tsx:77` 起），
 * 一个屏幕文件里同时出现 `container.ports.features.sessions.store`、
 * `container.ports.features.attachments` 与 `container.ports.clock.now()`，
 * 有三处实际后果：
 *   1. `check-ui-layer-boundaries.mjs` 的 UI-ROUTE-NO-STORE 逐行报红（路由不得直接取复合根）；
 *   2. 「改样式」与「改端口接线」在同一份 diff 里，评审分不清哪一半有风险；
 *   3. 端口的真源变成"哪个屏幕先进来"，第二个屏幕想复用就得复制一遍。
 *
 * 现在：屏幕只调本文件拿 `SessionsScreenPorts`，自己不认识容器；控制器
 * （`presentation/sessions/useSessionsScreen.ts`）只认识端口合同。三层的边界因此是机械的。
 *
 * 时间一律取 `container.ports.clock.now()`，本文件不自造时钟。
 */
import { getReplyText } from '@jingluo/core/history'

import type {
  AccountScopePort,
  AttachmentReclaimPort,
  SessionAttachmentRefsPort,
  SessionSearchPort,
  SessionsScreenPorts,
  TombstoneWritePort,
} from '../presentation/sessions/index.js'
import { clearSessionScopedSettings } from './adapters/sessionScopedSettings.js'
import { resolveTombstoneWriter } from './adapters/webTombstoneWriter.js'
import type { RootContainer } from './composeRoot.js'
import { SHELL_DEVICE_SCOPE_ID, type TombstoneWriterPort } from './deletionTombstoneWiring.js'

/**
 * WP-C：把容器里**真实存在**的能力接成会话抽屉的端口。
 *
 * 每一条都写明来源；接不上的一律不写（控制器把该区块判成 `wired:false` 并禁用操作，
 * 界面按 `unavailableText()` 给用户一句能懂的话，端口名只留在内部说明里）。
 * 说明两处必须说清的边界：
 *   · `tombstones` 使用容器内与备份恢复共用的 SQLite 墓碑仓；旧 Web 容器仍可使用 IndexedDB 写端。
 *   · `search` 优先走 SQLite 正文索引，其他存储宿主沿用全文匹配。
 */
export const createSessionsPortsFromContainer = (
  container: RootContainer,
  /** 测试可注入写端。生产优先使用备份恢复所读取的 SQLite 墓碑。 */
  tombstoneWriter: TombstoneWriterPort | null = container.ports.features.sessions.writeDeletionTombstones ?? resolveTombstoneWriter()
): SessionsScreenPorts => {
  const store = container.ports.features.sessions.store
  const attachmentPorts = container.ports.features.attachments

  const searchPage: NonNullable<SessionSearchPort['searchPage']> = async (query, limit, offset) => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return []
    const indexed = await store.searchHistory?.(needle, limit, offset)
    if (indexed !== undefined) return indexed

    const summaries = await store.loadSessionSummaries()
    const hits: Awaited<ReturnType<NonNullable<SessionSearchPort['searchPage']>>>[number][] = []
    let skipped = 0
    for (const summary of summaries) {
      if (limit >= 0 && hits.length >= limit) break
      if (summary.title.toLowerCase().includes(needle)) {
        if (skipped++ >= offset) hits.push({ sessionId: summary.id, messageId: null, snippet: summary.title })
        continue
      }
      const session = await store.loadSession(summary.id)
      for (const message of session?.messages ?? []) {
        const text = message.role === 'user' ? message.content : getReplyText(message)
        const match = text.toLowerCase().indexOf(needle)
        if (match < 0) continue
        const start = Math.max(0, match - 32)
        const end = match + needle.length + 48
        if (skipped++ >= offset) hits.push({
          sessionId: summary.id,
          messageId: message.id,
          snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
        })
        break
      }
    }
    return hits
  }
  const search: SessionSearchPort = {
    searchPage,
    async search(query, options) {
      const limit = options?.limit
      const hits = await searchPage(query, limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.ceil(limit) : -1, 0)
      return hits.map((hit) => hit.sessionId)
    },
  }

  const scope: AccountScopePort = {
    async currentScopeId() {
      // 本机数据的作用域恒为设备 scope（`device-global`），**不随登录账号变化**。
      // 用户口径：「数据存本机，不管登录哪个账号，数据都归给当前账号。」
      // 改成账号 id 会让迁移时登记在 `account_object_ownership` 的归属（写的是 device-global）
      // 一条都匹配不上，表现就是登录后会话全空（2026-12-04 报的缺陷）。
      return SHELL_DEVICE_SCOPE_ID
    },
  }

  const attachmentRefs: SessionAttachmentRefsPort = {
    async refsOf(sessionId) {
      // 会话引用了哪些原件：真实来源是 `message_attachments` 引用表（按 session_id 取）。
      const refs = await attachmentPorts.refs.readAll()
      const fileIds = [...new Set(refs.filter((ref) => ref.sessionId === sessionId).map((ref) => ref.attachmentId))]
      // 资源（asset）在移动端没有「按会话归属」的引用表（`app_assets` 是按固定 key 存的聊天背景），
      // 所以这里如实给空集，而不是编几个 id 出来。
      return { fileIds, assetIds: [] }
    },
  }

  const attachments: AttachmentReclaimPort = {
    async reclaim(input) {
      // 复用 F03 的 release 用例：按会话缩减引用，只有引用归零且没有在途解析 / 上传时才删原件字节。
      // 自己再写一遍「数引用 + 删文件」就是第二份真源，且一定会漏掉 deferred 那两种情况。
      const released = await container.features.attachments.release({ kind: 'session', sessionId: input.sessionId })
      // #184：整屏「删除会话」不经 `features.sessions.remove`（走 `deleteSession` 用例 + 本端口回收），
      // 会话级设置键（`chat.sessionPrompt.<id>` / `chat.sessionBackground.<id>`）在这一步（会话已删之后）一并清掉，不留孤儿键。
      await clearSessionScopedSettings(container.ports.features.settings, input.sessionId)
      return { removedFiles: released.collected, removedAssets: [] }
    },
  }

  // 墓碑端口（#159）：宿主有真写端才挂；没有就**不挂**，删除区块仍如实 `wired:false`（不写内存数组冒充落盘）。
  const tombstones: TombstoneWritePort | undefined =
    tombstoneWriter === null
      ? undefined
      : {
          async append(raw) {
            const written = await tombstoneWriter(raw)
            return Array.isArray(written) ? written : raw
          },
        }

  /*
   * SES-01：停轮端口 —— 删除会话**之前**先停掉该会话在飞的一轮。
   *
   * `container.features.chat.stop(sessionId)` 是装配层对 `features/chat` `stopRound` 的唯一入口
   * （取消信号）；没有在跑的一轮时它返回 `aborted:false`，那不是错误（「已经结束了」），所以这里
   * 不判返回值。本文件不自己碰 AbortController / 轮次表：那是 chat 域的端口，UI 侧只该知道「停掉它」。
   *
   * 为什么删除必须经过它：回复是流式落盘的，只删会话行不停轮，那一轮收尾时的写入会把整条会话
   * 再写回库里（删了又回来）。轮次登记表只有 `abort` 没有 `whenIdle`，所以「等收尾落盘结束」
   * 由控制器侧的**有界复查重删**兜住（`useSessionsScreen.ts` 的 `REMOVE_VERIFY_*`）。
   */
  const roundStop: NonNullable<SessionsScreenPorts['roundStop']> = {
    async stop(sessionId) {
      await container.features.chat.stop(sessionId)
    },
  }

  /*
   * SES-06：单字段置顶 —— 实现侧多出来的 `pinSession(id, pinnedAt)`
   * （`services/chat/db.ts`；端口类型刻意比实现窄，见 `features/sessions/ports/sessionStore.ts` 头注
   * 「实现侧多出来的方法（loadFile / pinSession）留给装配层按需调用」）。
   * 宿主没提供就不接：控制器会退回整条 `saveSession`，置顶功能不因此消失。
   */
  const pinCapable = store as unknown as {
    pinSession?: (id: string, pinnedAt: number | undefined) => Promise<void>
  }
  const pinSession: NonNullable<SessionsScreenPorts['pinSession']> | undefined =
    typeof pinCapable.pinSession === 'function'
      ? (sessionId, pinnedAt) => pinCapable.pinSession!(sessionId, pinnedAt)
      : undefined

  return {
    store,
    clock: container.ports.clock,
    translate: container.ports.features.sessions.translate,
    search,
    scope,
    attachmentRefs,
    attachments,
    roundStop,
    ...(pinSession === undefined ? {} : { pinSession }),
    ...(tombstones === undefined ? {} : { tombstones }),
  }
}

