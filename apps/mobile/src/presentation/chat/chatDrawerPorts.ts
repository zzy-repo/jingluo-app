import { createModelsRuntimeDeps, modelsPathOfRow } from '../models/modelsRuntime.js'
import type { AnnouncementView } from '@jingluo/ui-native'

import {
  get as getSetting,
  restoreDefault as restoreDefaultSetting,
  update as updateSetting,
} from '../../../../../src/features/settings/index.js'
import type { ModelDetails, ReadManagedModelDirectory, RootContainer } from '../../shell/composeRoot.js'
import { sessionPromptSpec } from '../../shell/adapters/chatRequestPreferences.js'
import {
  clearSessionBackground,
  readSessionBackgroundImageUri,
  removeSessionBackgroundImage,
  writeSessionBackgroundImage,
  parseSessionBackground,
  sessionBackgroundSpec,
  type SessionBackgroundImageData,
  type SessionBackgroundValue,
} from '../../shell/adapters/sessionBackground.js'
import type { Session, SessionSummary } from '../../../../../src/services/chat/index.js'
import {
  evictCachedSession,
  patchCachedSessionMeta,
  prefetchCachedSession,
  prefetchCachedSessions,
  setCachedSession,
  setCachedSummaries,
  yieldToIdleSlice,
} from './chatSessionCache.js'

export type AnnouncementSnapshot = {
  readonly unread: number | null
  readonly items: readonly AnnouncementView[]
}

export type ModelSelectionSnapshot = {
  readonly sourceId: string
  readonly model: string
}

export type ChatDrawerPorts = {
  listSummaries(): Promise<readonly SessionSummary[]>

  openSession(id: string): Promise<Session | null>

  prefetchSessions?(ids: readonly string[]): void

  saveSession(session: Session): Promise<void>

  pinSession?(id: string, pinnedAt: number | undefined): Promise<void>

  renameSession(id: string, title: string): Promise<boolean>

  deleteSession(id: string): Promise<boolean>

  readSessionPrompt(sessionId: string): Promise<string>
  writeSessionPrompt(sessionId: string, text: string): Promise<void>

  readSessionBackground(sessionId: string): Promise<SessionBackgroundValue | null>
  writeSessionBackground(sessionId: string, value: SessionBackgroundValue): Promise<void>

  readSessionBackgroundImage(sessionId: string): Promise<string | null>

  writeSessionBackgroundImage(sessionId: string, data: SessionBackgroundImageData): Promise<void>

  removeSessionBackgroundImage(sessionId: string): Promise<void>

  resetSessionBackground(sessionId: string): Promise<void>

  resetSessionPrompt(sessionId: string): Promise<void>
  listAnnouncements(): Promise<AnnouncementSnapshot>
  markAnnouncementRead(id: string, total: number): Promise<void>
  readGateBook(): Readonly<Record<string, number>>
  saveGateBook(book: Readonly<Record<string, number>>): void
  readModelSelection(): Promise<ModelSelectionSnapshot | null>
  readonly composerModels?: {
    read(options?: { readonly refresh?: boolean; readonly onCached?: (catalog: ComposerModelCatalog) => void }): Promise<ComposerModelCatalog>
  }
  readonly readResponsesImageCapability?: () => Promise<boolean>
  readonly preuploadResponsesImageCas?: (draft: {
    readonly sha256: string
    readonly mimeType: string
    readonly bytes: Uint8Array
  }) => Promise<void>

  readonly generateSessionTitle: ((text: string) => Promise<string>) | null
}

export type ComposerModelDirectory = Awaited<ReturnType<ReadManagedModelDirectory>>
export type { ModelDetails as ComposerModelDetails }

export interface ComposerModelCatalog extends ComposerModelDirectory {
  readonly current: string
  readonly managed?: boolean
  readonly channelFingerprint?: string
  readonly currentUnavailable?: boolean
  readonly billingBaselineModel?: string
  readonly choose?: (model: string) => Promise<boolean>
}

export const createChatDrawerPorts = (
  container: RootContainer | null,
  readManagedModelDirectory: ReadManagedModelDirectory = async () => ({ options: [], status: 'unconfigured' }),
): ChatDrawerPorts | null => {
  if (container === null) {
    return null
  }
  const store = container.ports.features.sessions.store
  const announcements = container.features.announcements
  const settings = container.ports.features.settings
  const generate = container.ports.generateSessionTitle

  return {
    listSummaries: async () => {
      const list = await store.loadSessionSummaries()
      setCachedSummaries(container, list)
      return list
    },
    openSession: async (id: string) => {
      return prefetchCachedSession(container, id, async (targetId) => {
        const opened = await container.features.sessions.open(targetId)
        return opened.ok ? opened.value : null
      })
    },
    prefetchSessions: (ids: readonly string[]) => {
      void prefetchCachedSessions(
        container,
        ids,
        async (targetId) => {
          const opened = await container.features.sessions.open(targetId)
          return opened.ok ? opened.value : null
        },
        undefined,
        {
          initialDelay: yieldToIdleSlice,
          yieldBetween: yieldToIdleSlice,
        },
      )
    },
    saveSession: async (session: Session) => {
      await store.saveSession(session)
      setCachedSession(container, session)
    },
    ...(store.pinSession === undefined ? {} : {
      pinSession: async (id: string, pinnedAt: number | undefined) => {
        await store.pinSession!(id, pinnedAt)
        patchCachedSessionMeta(container, id, { hasPinnedAt: true, pinnedAt })
      },
    }),
    renameSession: async (id: string, title: string) => {
      const renamed = await container.features.sessions.rename(id, title)
      if (renamed.ok) patchCachedSessionMeta(container, id, { title })
      return renamed.ok
    },
    deleteSession: async (id: string) => {
      const removed = await container.features.sessions.remove(id)
      if (removed.ok) evictCachedSession(container, id)
      return removed.ok
    },
    readSessionPrompt: async (sessionId: string) => {
      // 走 `features/settings` 的公开用例（带泛型，类型不丢）：与拆前的读法逐字相同
      const state = await getSetting(settings, sessionPromptSpec(sessionId))
      return state.status === 'explicit' ? state.value : ''
    },
    writeSessionPrompt: async (sessionId: string, text: string) => {
      await updateSetting(settings, sessionPromptSpec(sessionId), text)
    },
    readSessionBackground: async (sessionId: string) => {
      const state = await getSetting(settings, sessionBackgroundSpec(sessionId))
      return state.status === 'explicit' ? parseSessionBackground(state.value) : null
    },
    writeSessionBackground: async (sessionId: string, value: SessionBackgroundValue) => {
      await updateSetting(settings, sessionBackgroundSpec(sessionId), value)
    },
    readSessionBackgroundImage: (sessionId: string) => readSessionBackgroundImageUri(sessionId),
    writeSessionBackgroundImage: (sessionId: string, data: SessionBackgroundImageData) => writeSessionBackgroundImage(sessionId, data),
    removeSessionBackgroundImage: (sessionId: string) => removeSessionBackgroundImage(sessionId),
    resetSessionBackground: (sessionId: string) => clearSessionBackground(settings, sessionId),
    resetSessionPrompt: async (sessionId: string) => {
      await restoreDefaultSetting(settings, sessionPromptSpec(sessionId))
    },
    listAnnouncements: async () => {
      const result = await announcements.list()
      return { unread: result.unread, items: result.items }
    },
    markAnnouncementRead: async (id: string, total: number) => {
      await announcements.markRead(id, total)
    },
    readGateBook: () => announcements.readGateBook(),
    saveGateBook: (book: Readonly<Record<string, number>>) => {
      announcements.saveGateBook(book)
    },
    readModelSelection: async () => {
      const selection = await container.ports.features.models.selection.read()
      return selection === null ? null : { sourceId: selection.sourceId, model: selection.model }
    },
    composerModels: {
      read: async (readOptions) => {
        const { models } = container.ports.features
        const selection = await models.selection.read()
        const sourceId = selection?.sourceId ?? 'builtin'
        const facts = await models.catalog.get(sourceId)
        if (!facts) return { current: selection?.model ?? '', options: [] }
        const baseUrl = selection?.baseUrl ?? facts.defaults.baseUrl ?? ''
        const current = selection?.model ?? facts.defaults.model ?? ''
        const sameSelection = (latest: Awaited<ReturnType<typeof models.selection.read>>): boolean =>
          selection === null
            ? latest === null
            : latest !== null && latest.sourceId === sourceId && latest.baseUrl === baseUrl && latest.model === current
        const channelFingerprint = `${sourceId}|${baseUrl}`
        if (facts.locked) {
          const project = (directory: ComposerModelDirectory): ComposerModelCatalog => ({
            ...directory,
            current,
            managed: true,
            channelFingerprint,
            billingBaselineModel: facts.defaults.model,
            currentUnavailable: directory.status === 'ready' && current !== '' && !directory.options.includes(current),
            choose: async (model) => {
              const latest = await models.selection.read()
              const matchesSource = selection === null
                ? latest === null || latest.sourceId === sourceId
                : latest !== null && latest.sourceId === sourceId && latest.baseUrl === baseUrl
              if (!matchesSource || !directory.options.includes(model)) return false
              const saved = await container.features.models.select({ sourceId, model })
              return saved.model === model && saved.sourceId === sourceId
            },
          })
          const directory = await readManagedModelDirectory({
            refresh: readOptions?.refresh,
            onCached: (cached) => readOptions?.onCached?.(project(cached)),
          })
          const latest = await models.selection.read()
          if (!sameSelection(latest)) {
            return { current: '', options: [], status: 'unconfigured' }
          }
          return project(directory)
        }
        const options = current ? [current] : []
        if (!facts.userFields.includes('model')) return { current, options, channelFingerprint }
        const key = await models.credentials.read(sourceId)
        if (!key) return { current, options, channelFingerprint }
        const probe = createModelsRuntimeDeps(null).probeConnectivity
        const result = await probe?.({
          baseUrl,
          apiKey: key,
          auth: facts.auth,
          modelsPath: modelsPathOfRow(sourceId === 'deepseek-official' ? 'deepseek-official' : 'thirdparty', baseUrl),
          timeoutMs: 3000,
        })
        const available = [...new Set([...options, ...(result?.ok ? result.models ?? [] : [])])]
        return {
          current,
          options: available,
          channelFingerprint,
          ...(result?.ok && result.billingMultipliers ? { billingMultipliers: result.billingMultipliers } : {}),
          choose: async (model) => {
            const latest = await models.selection.read()
            if (!latest || latest.sourceId !== sourceId || latest.baseUrl !== baseUrl || !available.includes(model)) return false
            const base = facts.userFields.includes('baseUrl') ? { baseUrl } : {}
            await container.features.models.select({ sourceId, ...base, model })
            return true
          },
        }
      },
    },
    ...(container.ports.readResponsesImageCapability === undefined ? {} : {
      readResponsesImageCapability: container.ports.readResponsesImageCapability,
    }),
    ...((container.ports as { preuploadResponsesImageCas?: ChatDrawerPorts['preuploadResponsesImageCas'] }).preuploadResponsesImageCas === undefined ? {} : {
      preuploadResponsesImageCas: (container.ports as { preuploadResponsesImageCas: NonNullable<ChatDrawerPorts['preuploadResponsesImageCas']> }).preuploadResponsesImageCas,
    }),
    generateSessionTitle: generate ?? null,
  }
}
