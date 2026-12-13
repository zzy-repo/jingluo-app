/**
 * TS handle loader & error-code normalizer for the `JingluoNative` Expo Module.
 * Uses runtime `require('expo-modules-core')` so bare Node / Web hosts return null handles without throwing.
 */

type ExpoModulesCoreLike = { readonly requireOptionalNativeModule?: (name: string) => unknown }

type JingluoNativeRuntime = {
  readonly deviceFingerprint?: () => Promise<unknown>
  readonly checkoutOpen?: (url: string) => Promise<unknown>
  readonly checkoutResolveLocation?: (url: string) => Promise<unknown>
  readonly appInstalled?: () => Promise<unknown>
  readonly appDownload?: (id: string, url: string, sha256: string, size: number, versionCode: number) => Promise<unknown>
  readonly appCancel?: (id: string) => Promise<unknown>
  readonly appInstall?: (sha256: string, size: number, versionCode: number) => Promise<unknown>
  readonly appVerifySignature?: (url: string, sha256: string) => Promise<unknown>
  readonly photoPick?: () => Promise<unknown>
  readonly photoPickMultiple?: (maxItems: number) => Promise<unknown>
  readonly networkHint?: () => unknown
  readonly addListener?: (event: string, listener: (payload: unknown) => void) => { remove?: () => void } | void
  readonly legacyIdbEvidence?: () => Promise<unknown>
  readonly legacyIdbRead?: (options: Record<string, unknown>) => Promise<unknown>
  readonly legacyIdbSpoolBytes?: () => Promise<number | null>
  readonly legacyIdbPullFrame?: (handle: string, seq: number) => Promise<string>
  readonly legacyIdbReleaseFrames?: (handle: string) => Promise<boolean>
  readonly legacyFilesDir?: () => Promise<unknown>
  readonly legacyUsableSpaceBytes?: () => Promise<unknown>
  readonly inspectMainDatabase?: (path: string, schemaVersion: number) => Promise<unknown>
  readonly inspectBackupRestoreTarget?: (path: string, schemaVersion: number) => Promise<unknown>
  readonly createBackupRestoreStage?: (path: string) => Promise<string>
  readonly publishBackupRestoreStage?: (path: string, stage: string, schemaVersion: number) => Promise<void>
  readonly discardBackupRestoreStage?: (path: string, stage: string) => Promise<void>
  readonly legacyBackupList?: (filesDir: string) => Promise<unknown>
  readonly legacyBackupRead?: (filesDir: string, name: string) => Promise<unknown>
  readonly legacyBackupReadChunk?: (filesDir: string, name: string, offset: number, length: number) => Promise<unknown>
  readonly legacyBackupExportToCache?: (filesDir: string, name: string) => Promise<unknown>
  readonly legacyBackupSha256?: (filesDir: string, name: string) => Promise<unknown>
}

export const JINGLUO_NATIVE_MODULE_NAME = 'JingluoNative'
export const DOWNLOAD_PROGRESS_EVENT = 'onDownloadProgress'
export const CHECKOUT_RETURN_EVENT = 'onCheckoutReturn'
export const LEGACY_IDB_WEBVIEW_ORIGIN = 'https://localhost'

export type JingluoPickedPhoto = { readonly uri: string; readonly name: string; readonly mimeType: string; readonly size: number }
export type JingluoPhotoPickerHandle = {
  pick(): Promise<JingluoPickedPhoto | null>
  pickMultiple?(options?: { readonly maxItems?: number }): Promise<readonly JingluoPickedPhoto[] | null>
}
export type JingluoDeviceIdentityHandle = { deviceFingerprint(): Promise<unknown> }
export type JingluoCheckoutHandle = {
  open(input: { readonly url: string }): Promise<unknown>
  resolveLocation(input: { readonly url: string }): Promise<unknown>
  onReturnToForeground?(listener: () => void): () => void
}

export type JingluoLegacyIdbReadRequest = {
  readonly html: string; readonly origin: string; readonly dbName: string; readonly locationId: string
  readonly timeoutMs: number; readonly maxBatchBytes: number; readonly maxHeaderBytes: number
  readonly maxAccumulatedBytes: number; readonly maxBatchCount: number
}

export type JingluoLegacyIdbReadResponse =
  | { readonly ok: true; readonly messages: readonly string[]; readonly detail: string; readonly batches: number; readonly bytes: number; readonly attached: boolean; readonly durationMs: number }
  | { readonly ok: false; readonly code: string; readonly observedBytes?: number; readonly limitBytes?: number; readonly detail: string; readonly attached: boolean; readonly durationMs: number }

export type JingluoLegacyIdbHandle = {
  evidence(): Promise<unknown>
  read?(request: JingluoLegacyIdbReadRequest): Promise<JingluoLegacyIdbReadResponse>
  staged?: {
    open(request: JingluoLegacyIdbReadRequest): Promise<unknown>
    spoolBytes?(): Promise<number | null>
    pull(handle: string, seq: number): Promise<string>
    release(handle: string): Promise<boolean>
  }
}

export type JingluoAppUpdateHandle = {
  installed(): Promise<unknown>
  download(input: { readonly id: string; readonly url: string; readonly sha256: string; readonly size: number; readonly versionCode: number }): Promise<unknown>
  install(input: { readonly sha256: string; readonly size: number; readonly versionCode: number }): Promise<unknown>
  verifySignature(input: { readonly url: string; readonly sha256: string; readonly signature?: string }): Promise<unknown>
  cancel?(id: string): Promise<unknown>
  onDownloadProgress?(listener: (frame: unknown) => void): () => void
}

export type JingluoLegacyBackupHandle = {
  filesDir(): Promise<string>
  list(filesDir: string): Promise<readonly unknown[] | null | undefined>
  read(filesDir: string, name: string): Promise<Uint8Array | ArrayBuffer | null | undefined>
  readChunk?(filesDir: string, name: string, offset: number, length: number): Promise<Uint8Array | ArrayBuffer | null | undefined>
  exportToCache?(filesDir: string, name: string): Promise<{ readonly uri: string; readonly name: string; readonly sizeBytes: number } | null>
  sha256(filesDir: string, name: string): Promise<string | null | undefined>
}

export type JingluoNativeHandles = {
  readonly networkHint?: () => unknown
  readonly deviceIdentity: JingluoDeviceIdentityHandle | null
  readonly checkout: JingluoCheckoutHandle | null
  readonly appUpdate: JingluoAppUpdateHandle | null
  readonly photoPicker?: JingluoPhotoPickerHandle
  readonly legacyIdb?: JingluoLegacyIdbHandle
  readonly legacyBackup?: JingluoLegacyBackupHandle
  readonly legacyUsableSpaceBytes?: () => Promise<number | null>
  readonly inspectMainDatabase?: (path: string, schemaVersion: number) => Promise<unknown>
  readonly inspectBackupRestoreTarget?: (path: string, schemaVersion: number) => Promise<unknown>
  readonly createBackupRestoreStage?: (path: string) => Promise<string>
  readonly publishBackupRestoreStage?: (path: string, stage: string, schemaVersion: number) => Promise<void>
  readonly discardBackupRestoreStage?: (path: string, stage: string) => Promise<void>
}

const ERROR_CODE_RE = /\b([A-Z][A-Z0-9_]{3,})\b/

const toPickedPhoto = (raw: unknown): JingluoPickedPhoto | null => {
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('PHOTO_PICKER_MALFORMED_RESULT')
  const { uri, name, mimeType, size } = raw as Record<string, unknown>
  if (typeof uri !== 'string' || !uri.startsWith('file:///') || uri.length <= 'file:///'.length ||
      typeof name !== 'string' || name.trim() === '' || typeof mimeType !== 'string' || !mimeType.startsWith('image/') ||
      typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    throw new Error('PHOTO_PICKER_MALFORMED_RESULT')
  }
  return { uri, name, mimeType, size }
}

const toPickedPhotos = (raw: unknown): readonly JingluoPickedPhoto[] | null => {
  if (raw === null) return null
  if (!Array.isArray(raw)) {
    const single = toPickedPhoto(raw)
    return single === null ? null : [single]
  }
  if (raw.length === 0) return null
  const out: JingluoPickedPhoto[] = []
  for (const item of raw) {
    if (item === null) throw new Error('PHOTO_PICKER_MALFORMED_RESULT')
    const parsed = toPickedPhoto(item)
    if (parsed !== null) out.push(parsed)
  }
  return out.length === 0 ? null : out
}

const normalizeNativeError = (error: unknown): unknown => {
  if (typeof error === 'string') {
    const m = ERROR_CODE_RE.exec(error)
    return new Error(m === null ? error.trim() : m[1])
  }
  if (error instanceof Error) {
    const code = (error as Error & { readonly code?: unknown }).code
    if (typeof code === 'string' && ERROR_CODE_RE.test(code)) return new Error(ERROR_CODE_RE.exec(code)?.[1] ?? code.trim())
    const m = ERROR_CODE_RE.exec(error.message)
    return m === null ? error : new Error(m[1])
  }
  return error
}

const asNativeCall = <Args extends readonly unknown[], Result>(
  call: ((...args: Args) => Promise<Result>) | undefined
): ((...args: Args) => Promise<Result>) =>
  call === undefined
    ? async () => { throw new Error('MISSING_METHOD') }
    : async (...args: Args): Promise<Result> => { try { return await call(...args) } catch (error) { throw normalizeNativeError(error) } }

const subscribeOf = (native: JingluoNativeRuntime, event: string, listener: (...args: unknown[]) => void): (() => void) | null => {
  if (typeof native.addListener !== 'function') return null
  const sub = native.addListener(event, (...args: unknown[]) => listener(...args))
  return () => { if (sub !== null && typeof sub === 'object' && typeof sub.remove === 'function') sub.remove() }
}

const toLegacyIdbReadResponse = (raw: unknown): JingluoLegacyIdbReadResponse => {
  const malformed = (detail: string): JingluoLegacyIdbReadResponse => ({ ok: false, code: 'host-malformed-payload', detail, attached: false, durationMs: 0 })
  if (typeof raw !== 'string') return malformed(`原生 legacyIdbRead 返回的不是 JSON 字符串（收到 ${typeof raw}）`)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) {
    return malformed(`原生 legacyIdbRead 的回执不是 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return malformed('原生 legacyIdbRead 的回执不是一个对象')
  const r = parsed as Record<string, unknown>
  const detail = typeof r['detail'] === 'string' ? r['detail'] : ''
  const attached = r['attached'] === true
  const durationMs = typeof r['durationMs'] === 'number' && Number.isFinite(r['durationMs']) ? r['durationMs'] : 0
  if (r['ok'] !== true) {
    const code = typeof r['code'] === 'string' && r['code'].length > 0 ? r['code'] : 'unknown-native-failure'
    const { observedBytes, limitBytes } = r
    const sizes = typeof observedBytes === 'number' && Number.isSafeInteger(observedBytes) &&
      typeof limitBytes === 'number' && Number.isSafeInteger(limitBytes) && limitBytes > 0 && observedBytes > limitBytes
      ? { observedBytes, limitBytes } : {}
    return { ok: false, code, detail, attached, durationMs, ...sizes }
  }
  const messages = r['messages']
  if (!Array.isArray(messages)) return malformed('原生说交付了消息，却没有 messages 数组')
  const out: string[] = []
  for (const [index, message] of messages.entries()) {
    if (typeof message !== 'string' || message.trim().length === 0) return malformed(`原生交付的第 ${index} 条消息不是非空字符串`)
    out.push(message)
  }
  const batches = typeof r['batches'] === 'number' && Number.isFinite(r['batches']) ? r['batches'] : out.length
  const bytes = typeof r['bytes'] === 'number' && Number.isFinite(r['bytes']) ? r['bytes'] : 0
  return { ok: true, messages: out, detail, batches, bytes, attached, durationMs }
}

const resolveRuntimeModule = (): JingluoNativeRuntime | null => {
  try {
    const core = require('expo-modules-core') as ExpoModulesCoreLike
    const loaded = core?.requireOptionalNativeModule?.(JINGLUO_NATIVE_MODULE_NAME)
    return loaded !== null && typeof loaded === 'object' ? (loaded as JingluoNativeRuntime) : null
  } catch { return null }
}

const toExportedLegacyBackup = (
  raw: unknown,
): { readonly uri: string; readonly name: string; readonly sizeBytes: number } | null => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const { uri, name, sizeBytes } = raw as Record<string, unknown>
  if (
    typeof uri !== 'string' ||
    !uri.startsWith('file:///') ||
    typeof name !== 'string' ||
    name.trim() === '' ||
    typeof sizeBytes !== 'number' ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0
  ) {
    return null
  }
  return { uri, name, sizeBytes: Math.floor(sizeBytes) }
}

const optionalBinds = (native: JingluoNativeRuntime) => {
  const keys = ['networkHint', 'inspectMainDatabase', 'inspectBackupRestoreTarget', 'createBackupRestoreStage', 'publishBackupRestoreStage', 'discardBackupRestoreStage'] as const
  const out: Partial<JingluoNativeHandles> = {}
  for (const k of keys) {
    const fn = native[k]
    if (typeof fn === 'function') (out as Record<string, unknown>)[k] = fn.bind(native)
  }
  return out
}

/** Synchronously resolve native handles; absent or non-native hosts yield three explicit nulls without extra keys. */
export const loadJingluoNativeHandles = (runtime?: unknown): JingluoNativeHandles => {
  const native = runtime !== undefined && runtime !== null ? (runtime as JingluoNativeRuntime) : resolveRuntimeModule()
  if (native === null) return { deviceIdentity: null, checkout: null, appUpdate: null }

  const bind = <Args extends readonly unknown[], Result>(fn: ((...args: Args) => Promise<Result>) | undefined) => asNativeCall(fn?.bind(native))
  const hasEvents = typeof native.addListener === 'function'

  const deviceIdentity: JingluoDeviceIdentityHandle | null =
    typeof native.deviceFingerprint === 'function' ? { deviceFingerprint: bind(native.deviceFingerprint) } : null

  const checkout: JingluoCheckoutHandle | null = typeof native.checkoutOpen === 'function' ? {
    open: (input) => bind(native.checkoutOpen)(input.url),
    resolveLocation: (input) => typeof native.checkoutResolveLocation === 'function'
      ? bind(native.checkoutResolveLocation)(input.url) : Promise.reject(new Error('MISSING_METHOD')),
    ...(hasEvents ? { onReturnToForeground: (listener: () => void) => subscribeOf(native, CHECKOUT_RETURN_EVENT, listener) ?? ((): void => undefined) } : {}),
  } : null

  const appUpdate: JingluoAppUpdateHandle | null =
    typeof native.appInstalled === 'function' && typeof native.appDownload === 'function' &&
    typeof native.appInstall === 'function' && typeof native.appVerifySignature === 'function' ? {
      installed: () => bind(native.appInstalled)(),
      download: (i) => bind(native.appDownload)(i.id, i.url, i.sha256, i.size, i.versionCode),
      install: (i) => bind(native.appInstall)(i.sha256, i.size, i.versionCode),
      verifySignature: (i) => bind(native.appVerifySignature)(i.url, i.sha256),
      ...(native.appCancel ? { cancel: (id: string) => bind(native.appCancel)(id) } : {}),
      ...(hasEvents ? { onDownloadProgress: (listener: (frame: unknown) => void) => subscribeOf(native, DOWNLOAD_PROGRESS_EVENT, listener) ?? ((): void => undefined) } : {}),
    } : null

  const hasPhotoPick = typeof native.photoPick === 'function'
  const hasPhotoPickMultiple = typeof native.photoPickMultiple === 'function'
  const photoPicker: JingluoPhotoPickerHandle | undefined = hasPhotoPick || hasPhotoPickMultiple
    ? {
        pick: hasPhotoPick
          ? async () => toPickedPhoto(await bind(native.photoPick)())
          : async () => {
              const list = toPickedPhotos(await bind(native.photoPickMultiple)(2))
              return list === null ? null : (list[0] ?? null)
            },
        ...(hasPhotoPickMultiple
          ? {
              pickMultiple: async (options?: { readonly maxItems?: number }) => {
                const limit =
                  typeof options?.maxItems === 'number' && Number.isFinite(options.maxItems)
                    ? Math.max(2, Math.min(20, Math.floor(options.maxItems)))
                    : 9
                return toPickedPhotos(await bind(native.photoPickMultiple)(limit))
              },
            }
          : {}),
      }
    : undefined

  const { legacyIdbEvidence, legacyIdbRead, legacyIdbPullFrame, legacyIdbReleaseFrames } = native
  const legacyIdb: JingluoLegacyIdbHandle | undefined = typeof legacyIdbEvidence === 'function' ? {
    evidence: () => bind(legacyIdbEvidence)(),
    ...(typeof legacyIdbRead === 'function' && typeof legacyIdbPullFrame === 'function' && typeof legacyIdbReleaseFrames === 'function' ? {
      staged: {
        open: (request: JingluoLegacyIdbReadRequest) => legacyIdbRead.call(native, { ...request, stageFrames: true }),
        ...(typeof native.legacyIdbSpoolBytes === 'function' ? { spoolBytes: native.legacyIdbSpoolBytes.bind(native) } : {}),
        pull: (handle: string, seq: number) => legacyIdbPullFrame.call(native, handle, seq),
        release: (handle: string) => legacyIdbReleaseFrames.call(native, handle),
      },
    } : {}),
    ...(typeof legacyIdbRead === 'function' ? {
      read: async (request: JingluoLegacyIdbReadRequest): Promise<JingluoLegacyIdbReadResponse> => {
        try { return toLegacyIdbReadResponse(await legacyIdbRead.call(native, { ...request })) }
        catch (error) {
          return { ok: false, code: 'native-threw', detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error), attached: false, durationMs: 0 }
        }
      },
    } : {}),
  } : undefined

  const {
    legacyFilesDir,
    legacyBackupList,
    legacyBackupRead,
    legacyBackupReadChunk,
    legacyBackupExportToCache,
    legacyBackupSha256,
    legacyUsableSpaceBytes,
  } = native
  const legacyBackup: JingluoLegacyBackupHandle | undefined =
    typeof legacyFilesDir === 'function' && typeof legacyBackupList === 'function' &&
    typeof legacyBackupRead === 'function' && typeof legacyBackupSha256 === 'function' ? {
      filesDir: async () => { const v = await bind(legacyFilesDir)(); return typeof v === 'string' ? v : '' },
      list: async (dir: string) => { const v = await bind(legacyBackupList)(dir); return Array.isArray(v) ? v : null },
      read: async (dir: string, name: string) => { const v = await bind(legacyBackupRead)(dir, name); return v instanceof Uint8Array || v instanceof ArrayBuffer ? v : null },
      ...(typeof legacyBackupReadChunk === 'function'
        ? {
            readChunk: async (dir: string, name: string, offset: number, length: number) => {
              const v = await bind(legacyBackupReadChunk)(dir, name, offset, length)
              return v instanceof Uint8Array || v instanceof ArrayBuffer ? v : null
            },
          }
        : {}),
      ...(typeof legacyBackupExportToCache === 'function'
        ? {
            exportToCache: async (dir: string, name: string) =>
              toExportedLegacyBackup(await bind(legacyBackupExportToCache)(dir, name)),
          }
        : {}),
      sha256: async (dir: string, name: string) => { const v = await bind(legacyBackupSha256)(dir, name); return typeof v === 'string' ? v : null },
    } : undefined

  const usableSpace = typeof legacyUsableSpaceBytes === 'function'
    ? async (): Promise<number | null> => {
        try {
          const v = await bind(legacyUsableSpaceBytes)()
          return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null
        } catch {
          return null
        }
      }
    : undefined

  return {
    deviceIdentity, checkout, appUpdate, ...optionalBinds(native),
    ...(photoPicker ? { photoPicker } : {}), ...(legacyIdb ? { legacyIdb } : {}), ...(legacyBackup ? { legacyBackup } : {}),
    ...(usableSpace ? { legacyUsableSpaceBytes: usableSpace } : {}),
  }
}
