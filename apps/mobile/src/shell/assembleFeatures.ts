/**
 * F01–F15 用例容器的装配 —— 把 `featurePorts.ts` 检查过的端口分组，逐个包成界面能直接调的容器。
 *
 * 这一层**不做业务**：不判状态、不兜底、不缓存。每个方法都是「把注入的依赖原样递给公开用例」，
 * 这样：
 *   · 页面永远拿不到裸端口，也就写不出「自己拼一个仓储再存一遍」的第二条真源（D01/D03）；
 *   · 用例签名一改，这里编译期就红（参数类型全部用 `Parameters<typeof 公开用例>` 推出来）；
 *   · 单测可以用 fake 端口把整套装配跑起来，不需要真机、不需要 expo。
 *
 * data-protection（F15）的 `detect()` 不在这里：它要读迁移模块的状态文件与第二见证人，
 * 属于「装配层把两套端口接到一起」，留在 composeRoot 里显式写出来。
 */
import { listAnnouncements, markAnnouncementRead } from '../../../../src/features/announcements/index.js'
import {
  addAttachment,
  parseAttachment,
  releaseAttachments,
  resolveAttachment,
  uploadAttachment,
} from '@jingluo/core/assets'
import { continueRound, editRound, regenerateRound, sendRound, stopRound } from '../../../../src/features/chat/index.js'
import {
  backupNow,
  getProtectionStatus,
  inspectRecoveryPoint,
  listRecoveryPoints,
  restoreRecoveryPoint,
} from '@jingluo/core/data-protection'
import { previewFeedback, submitFeedback } from '../../../../src/features/feedback/index.js'
import { commitImport, exportHistory, exportHistoryStream, inspectArchive, mergeSessions, planImport } from '@jingluo/core/history'
import { clearSession, recall, update as updateMemory } from '../../../../src/features/memory/index.js'
import {
  appendMessage,
  applyEvent,
  branchOf,
  editMessage,
  selectMessageVersion,
  settleReply,
} from '../../../../src/features/messages/index.js'
import {
  currentSelection,
  listSources,
  probe,
  resolveCapabilities,
  resolveTarget,
  select as selectModel,
} from '../../../../src/features/models/index.js'
import {
  deleteSession,
  forkSession,
  groupSessions,
  listSessions,
  openSession,
  renameSession,
} from '../../../../src/features/sessions/index.js'
import { get as readSetting, restoreDefault as resetSetting, update as writeSetting } from '../../../../src/features/settings/index.js'
import { checkForUpdate, evaluateUpdate, openUpdate, resolveUpdateChannel } from '../../../../src/features/updates/index.js'
import { clearSessionScopedSettings } from './adapters/sessionScopedSettings.js'
import type { FeaturePorts } from './featurePorts.js'

export type FeatureContainers = ReturnType<typeof assembleFeatureContainers>

/**
 * 删会话的 B 类派生清理口（**可选**端口，M8 接线）。
 *
 * 为什么落在装配层而不是 `deleteSession` 用例里：压缩纪元是**基础设施**的存储端口
 * （`CompactionStorePort`），而 `src/features/sessions` 是业务用例，不认识存储实现。
 * 「删除原文」与「清派生」是两件事，把它们接到一起正是装配层的活 —— 与 `releaseAttachments`
 * 同一处。
 *
 * 为什么是可选的：端口由 composeRoot 按能力注入；端口缺席时**如实不清**（不在这里伪造
 * 「已清理」的结果）。IndexedDB 没有外键级联，端口缺席就是「派生行留在库里」。
 */
export type SessionCompactionDropper = {
  dropBySession(scopeId: string, sessionId: string): Promise<number>
}

export type SessionsPortsWithCompaction = FeaturePorts['sessions'] & {
  /** 派生清理端口（压缩纪元） */
  readonly compaction?: SessionCompactionDropper
  /** 当前账号作用域（现读；切号后不能拿旧作用域去删） */
  readonly readScopeId?: () => string | undefined | Promise<string | undefined>
}

/**
 * 删会话链路的 B 类派生清理（压缩纪元）。
 *
 * 三条纪律：
 *   1. **幂等**：同一条会话重复调用 `dropBySession` 返回 0，不会报错；
 *   2. **作用域必填**：拿不到 `scopeId` 就抛错 —— **绝不**退化成「不带 scope 的全表删」
 *      （那是 `cross-scope` 防护明令禁止的形态）；
 *   3. **不吞失败**：清理失败向上冒泡，让上层知道「原文已删、派生还留着」。
 *
 * 端口缺席时返回 0 并**如实**不声称清理过：这条链路上 B 类派生是否存在取决于宿主有没有压缩能力。
 * 注：SQLite 侧的派生行本来由 `session_compactions.session_id` 的外键级联跟着归零，
 * 这里显式补一次是因为 **IndexedDB 没有外键级联**，而两条链路共用一个装配层。
 */
export const dropSessionCompactionDerived = async (
  sessions: SessionsPortsWithCompaction,
  sessionId: string
): Promise<number> => {
  const dropper = sessions.compaction
  if (dropper === undefined) {
    return 0
  }
  const scopeId = await sessions.readScopeId?.()
  if (scopeId === undefined || scopeId === '') {
    throw new Error(
      'sessions.remove: 清该会话的压缩纪元需要当前账号作用域（禁止无作用域全表删）',
    )
  }
  return await dropper.dropBySession(scopeId, sessionId)
}

/**
 * 由端口分组装配 15 个容器。调用前必须先过 `assertFeaturePorts`（composeRoot 已经做了）：
 * 本函数假定端口齐全，不再逐个判空 —— 同一件事检查两遍只会让人以为「这里也兜底」。
 */
export const assembleFeatureContainers = (ports: FeaturePorts) => {
  const sessions = {
    list: () => listSessions({ store: ports.sessions.store }),
    open: (id: Parameters<typeof openSession>[1]) => openSession({ store: ports.sessions.store }, id),
    rename: (id: Parameters<typeof renameSession>[1], title: Parameters<typeof renameSession>[2]) =>
      renameSession({ store: ports.sessions.store }, id, title),
    /**
     * 删除会话：先清该会话记忆（失败则会话不删，见 `deleteSession`），删成功后再回收附件原件
     * （按 `(sessionId, messageId)` 引用计数，别的会话仍在用的原件不会被删）。
     * 附件回收失败不回滚已成功的删除（会话已经没有入口可重试）：原件留在盘上，等下一次回收。
     */
    remove: async (id: Parameters<typeof deleteSession>[1]) => {
      // 删除会话前强制中止该会话在途流式轮次，避免后台继续拉取与扣费（INV-03A）。
      ports.chat.registry.abort(id)
      const result = await deleteSession(
        {
          store: ports.sessions.store,
          ...(ports.sessions.memory === undefined ? {} : { memory: ports.sessions.memory }),
        },
        id,
      )
      if (result.ok) {
        /**
         * B 类派生清理（上下文压缩纪元）：**必须在原文删除成功之后**。
         *
         * 顺序纪律：派生丢了可以重建，原文丢了不能 —— 反过来先清派生再删原文，
         * 一次失败就会变成「原文还在、摘要没了」的永久性降级。
         * 作用域必填：拿不到就抛错，**绝不**退化成「不带 scope 的全表删」（那是 `cross-scope`
         * 防护明令禁止的形态）。清理失败也不吞：原文已删是既成事实，上层要知道派生还留着。
         *
         * 幂等：同一条会话重复调用返回 0（`dropBySession` 的口径）。
         */
        await dropSessionCompactionDerived(ports.sessions, id)
        try {
          await releaseAttachments(ports.attachments, { kind: 'session', sessionId: id })
        } catch {
          // 会话已删除：附件原件留待下一次回收，不把成功的删除报成失败
        }
        try {
          // #184：会话级设置键（`chat.sessionPrompt.<id>` / `chat.sessionBackground.<id>`）一并清掉，不留孤儿键（幂等：键不存在也不报错）
          await clearSessionScopedSettings(ports.settings, id)
        } catch {
          // 同上：会话已删，键清理失败不回滚（下次同 id 不会再出现；残留只是一条无人读的设置）
        }
      }
      return result
    },
    fork: (input: Parameters<typeof forkSession>[1]) =>
      forkSession({ store: ports.sessions.store, clock: ports.sessions.clock, ids: ports.sessions.ids }, input),
    group: (summaries: Parameters<typeof groupSessions>[0]) =>
      groupSessions(summaries, {
        clock: ports.sessions.clock,
        translate: ports.sessions.translate,
        ...(ports.sessions.startOfDay === undefined ? {} : { startOfDay: ports.sessions.startOfDay }),
      }),
  }

  const messages = {
    append: (input: Parameters<typeof appendMessage>[1]) =>
      appendMessage({ sessions: ports.messages.sessions, clock: ports.messages.clock }, input),
    edit: (input: Parameters<typeof editMessage>[1]) =>
      editMessage({ clock: ports.messages.clock, ids: ports.messages.ids }, input),
    selectVersion: (input: Parameters<typeof selectMessageVersion>[1]) =>
      selectMessageVersion({ clock: ports.messages.clock }, input),
    applyEvent: (input: Parameters<typeof applyEvent>[1]) => applyEvent({ clock: ports.messages.clock }, input),
    settle: (input: Parameters<typeof settleReply>[1]) => settleReply({ clock: ports.messages.clock }, input),
    branchOf: (session: Parameters<typeof branchOf>[0], id: Parameters<typeof branchOf>[1]) =>
      branchOf(session, id),
  }

  const chat = {
    send: (input: Parameters<typeof sendRound>[1]) => sendRound(ports.chat, input),
    regenerate: (input: Parameters<typeof regenerateRound>[1]) => regenerateRound(ports.chat, input),
    /**
     * L4 编辑提问 = 「改消息树的那一版」+「立刻按新提问再来一轮」（旧版 `editMessage`
     * 的 `planEdit` + `commitRound` 两半）。放在 chat 容器下（而不是 messages 容器）
     * 是因为它要占用一轮、发请求、落流式 —— 与 `regenerate` 同一档，必须共用
     * `ports.chat.registry` 的并发占用，不能绕开。
     */
    edit: (input: Parameters<typeof editRound>[1]) => editRound(ports.chat, input),
    continue: (input: Parameters<typeof continueRound>[1]) => continueRound(ports.chat, input),
    stop: (sessionId: string, visiblePrefix?: string) => stopRound({ registry: ports.chat.registry }, sessionId, visiblePrefix),
  }

  const models = {
    sources: () => listSources(ports.models),
    probe: (input: Parameters<typeof probe>[1]) => probe(ports.models, input),
    select: (input: Parameters<typeof selectModel>[1]) => selectModel(ports.models, input),
    current: () => currentSelection(ports.models),
    capabilities: (sourceId: Parameters<typeof resolveCapabilities>[1]) => resolveCapabilities(ports.models, sourceId),
    /** 纯函数：只按事实与请求算目标，不读任何端口。 */
    target: (facts: Parameters<typeof resolveTarget>[0], request: Parameters<typeof resolveTarget>[1]) =>
      resolveTarget(facts, request),
  }

  const attachments = {
    add: (input: Parameters<typeof addAttachment>[1]) => addAttachment(ports.attachments, input),
    parse: (id: Parameters<typeof parseAttachment>[1], options: Parameters<typeof parseAttachment>[2]) =>
      parseAttachment(ports.attachments, id, options),
    upload: (id: Parameters<typeof uploadAttachment>[1], options: Parameters<typeof uploadAttachment>[2]) =>
      uploadAttachment(ports.attachments, id, options),
    resolve: (id: Parameters<typeof resolveAttachment>[1]) => resolveAttachment(ports.attachments, id),
    release: (input: Parameters<typeof releaseAttachments>[1]) => releaseAttachments(ports.attachments, input),
  }

  const history = {
    export: (options: Parameters<typeof exportHistory>[1]) => exportHistory(ports.history.export, options),
    exportStream: (
      sink: Parameters<typeof exportHistoryStream>[1],
      options?: Parameters<typeof exportHistoryStream>[2],
    ) => exportHistoryStream(ports.history.export, sink, options),
    inspect: (entries: Parameters<typeof inspectArchive>[0], limits: Parameters<typeof inspectArchive>[1]) =>
      inspectArchive(entries, limits),
    plan: (
      inspection: Parameters<typeof planImport>[0],
      existing: Parameters<typeof planImport>[1],
      options: Parameters<typeof planImport>[2],
    ) => planImport(inspection, existing, options),
    merge: (local: Parameters<typeof mergeSessions>[0], incoming: Parameters<typeof mergeSessions>[1]) =>
      mergeSessions(local, incoming),
    commit: (input: Parameters<typeof commitImport>[0]) =>
      commitImport(input, ports.history.commit, ports.history.protection),
    ...(ports.history.prepareImport === undefined ? {} : { prepareImport: ports.history.prepareImport }),
    ...(ports.history.append === undefined ? {} : { append: ports.history.append }),
    /**
     * 本机附件摘要（IE-3）。`planImport` 靠它认出「同 id 附件本机已有」；
     * 缺了它只能一律按新增处理，「跳过已存在」照样覆盖本机原件，`historyAttachmentConflict` 永不触发。
     * 逐条走 `attachments.readMeta`：读失败**照抛**，不折成「本机没有这份附件」。
     */
    readAttachments: async (ids: readonly string[]) => {
      const rows: { readonly id: string; readonly sha256: string | null }[] = []
      for (const id of [...new Set(ids)].sort()) {
        const meta = await ports.attachments.port.readMeta(id)
        rows.push({ id, sha256: meta?.sha256 ?? null })
      }
      return rows
    },
  }

  const settings = {
    get: (spec: Parameters<typeof readSetting>[1]) => readSetting(ports.settings, spec),
    update: (spec: Parameters<typeof writeSetting>[1], value: Parameters<typeof writeSetting>[2]) =>
      writeSetting(ports.settings, spec, value),
    restoreDefault: (spec: Parameters<typeof resetSetting>[1]) => resetSetting(ports.settings, spec),
  }

  const memory = {
    recall: (input: Parameters<typeof recall>[1]) => recall(ports.memory, input),
    update: (input: Parameters<typeof updateMemory>[1]) => updateMemory(ports.memory, input),
    clear: (sessionId: Parameters<typeof clearSession>[1]) => clearSession(ports.memory, sessionId),
  }

  const feedback = {
    preview: (draft: Parameters<typeof previewFeedback>[0]) => previewFeedback(draft, ports.feedback.preview),
    submit: (draft: Parameters<typeof submitFeedback>[0], preview: Parameters<typeof submitFeedback>[1]['preview']) =>
      submitFeedback(draft, { ...ports.feedback.submit, preview }),
    ...(ports.feedback.logs === undefined ? {} : { clearLogs: () => ports.feedback.logs!.clear() }),
  }

  const announcements = {
    list: async (signal?: Parameters<typeof listAnnouncements>[0]['signal']) => {
      const result = await listAnnouncements({
        port: ports.announcements.port,
        store: ports.announcements.store,
        ...(signal === undefined ? {} : { signal }),
      })
      // 常驻诊断（logcat 里 grep `[announce]`）：界面把「降级」和「真的没有公告」都画成「暂无公告」，
      // 区分只能靠这一行。只写原因与条数，不写公告正文。
      if (!result.ok) {
        console.warn(
          `[announce] list degraded reason=${result.degraded?.reason ?? '-'} detail=${(result.degraded?.detail ?? '').slice(0, 120)}`,
        )
      } else if (result.items.length === 0) {
        console.warn('[announce] list ok but empty (server returned no announcements)')
      }
      return result
    },
    markRead: (id: Parameters<typeof markAnnouncementRead>[0], total: Parameters<typeof markAnnouncementRead>[1]['total']) =>
      markAnnouncementRead(id, { store: ports.announcements.store, total }),
    /** 读门禁账（冷启动时灌进内存账）；没接持久层 = 空账。 */
    readGateBook: (): Readonly<Record<string, number>> => ports.announcements.gateBook?.read() ?? {},
    /** 落门禁账（读满 5 秒那一刻调；只增不减，存储层会与已落盘的账合并）。 */
    saveGateBook: (book: Readonly<Record<string, number>>): void => {
      ports.announcements.gateBook?.write(book)
    },
  }

  const updates = {
    /**
     * 取清单并判更新。`signal` 是**必填**：端口把取消信号当合同的一部分（CheckDeps.signal: AbortSignal），
     * 装配层不替调用方编一个「永不取消」的信号 —— 那样页面切走之后请求还在飞。
     */
    check: (signal: Parameters<typeof checkForUpdate>[0]['signal']) =>
      checkForUpdate({ port: ports.updates.manifest, signal }),
    /** 纯判定：清单行 + 已装版本 + 渠道 → 决策（不读端口、不发请求）。 */
    evaluate: (input: Parameters<typeof evaluateUpdate>[0]) => evaluateUpdate(input),
    open: (input: Omit<Parameters<typeof openUpdate>[0], 'installer'>) =>
      openUpdate({ ...input, installer: ports.updates.installer }),
    channel: (fallback: Parameters<typeof resolveUpdateChannel>[0], storage?: Parameters<typeof resolveUpdateChannel>[1]) =>
      resolveUpdateChannel(fallback, storage),
  }

  const dataProtection = {
    backup: () => backupNow({ guard: ports.dataProtection.guard, catalog: ports.dataProtection.catalog }),
    points: () => listRecoveryPoints({ catalog: ports.dataProtection.catalog }),
    inspectPoint: (id: Parameters<typeof inspectRecoveryPoint>[0]) =>
      inspectRecoveryPoint(id, { catalog: ports.dataProtection.catalog }),
    restorePoint: (id: Parameters<typeof restoreRecoveryPoint>[0]) =>
      restoreRecoveryPoint(id, { port: ports.dataProtection.restore, catalog: ports.dataProtection.catalog }),
    status: () => getProtectionStatus({ catalog: ports.dataProtection.catalog, ...ports.dataProtection.status }),
    ...(ports.dataProtection.subscribeProgress === undefined
      ? {}
      : { subscribeProgress: ports.dataProtection.subscribeProgress }),
  }

  return {
    accounts: {
      service: ports.accounts.service,
      gateway: ports.accounts.gateway,
      transport: ports.accounts.transport,
      sessionProvider: ports.accounts.sessionProvider,
      // 「我的邀请」（`GET /api/v1/user/aff`，JWT）是**用户维度**的只读数据，与账号服务同源，
      // 所以挂在账号容器上（不是第 16 个 feature，见 `FeaturePorts.inviteAff` 的注释）。
      // 端口缺省 = **不给这个键**：界面读到 `undefined` → `blocked/unwired` → 如实落 `failed`。
      ...(ports.inviteAff === undefined ? {} : { inviteAff: ports.inviteAff }),
    },
    announcements,
    attachments,
    chat,
    dataProtection,
    feedback,
    history,
    ...(ports.legacyBackupImport === undefined ? {} : { legacyBackupImport: ports.legacyBackupImport }),
    memory,
    messages,
    models,
    purchases: {
      service: ports.purchases.service,
      payGateway: ports.purchases.payGateway,
    },
    sessions,
    settings,
    updates,
    wallet: {
      service: ports.wallet.service,
      gateway: ports.wallet.gateway,
    },
  }
}
