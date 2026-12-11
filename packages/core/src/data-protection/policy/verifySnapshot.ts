/**
 * verifySnapshot —— 独立于存储层的对账函数。
 *
 * 安全约束（DS05）：**任何**校验分支失败都立即返回 ok:false；绝不跳到成功。
 *   - 对象缺失  ≡ 损坏，不是"刚好空"。
 *   - 长度或哈希不匹配  ≡ 失败，哪怕差 1 字节。
 *   - dangling reference  ≡ 失败（B04）。
 *   - 计数与 manifest 或现场不吻合  ≡ 失败。
 *
 * 这里**不访问 IndexedDB**；数据由调用方通过 SnapshotPort.readObject 传入，
 * 确保"逻辑正确性"可以在纯 Node 下用假端口验证（无 fake-indexeddb 依赖）。
 */

import type {
  RecordCounts,
  SnapshotManifest,
  SnapshotObjectEntry,
  SnapshotPort,
  VerifyFailure,
  VerifyFailureCode,
  VerifyOptions,
  VerifyResult,
} from './types.js'
import {
  DEFAULT_SNAPSHOT_LIMITS,
  SNAPSHOT_ENCRYPTION_ALGORITHMS,
  SNAPSHOT_FORMAT_VERSION,
} from './types.js'

const fail = (code: VerifyFailureCode, detail: string): VerifyFailure => ({ code, detail })

/**
 * 对 manifest 结构做基础的 shape guard（不用 io-ts 或 zod，保持零额外依赖）。
 * 返回第一个发现的问题，如果结构完整则返回 null。
 */
const checkShape = (m: SnapshotManifest): string | null => {
  if (typeof m !== 'object' || m === null) {return 'not an object'}
  if (typeof m.formatVersion !== 'number') {return 'formatVersion missing'}
  if (typeof m.schemaVersion !== 'number') {return 'schemaVersion missing'}
  if (typeof m.backupId !== 'string' || !m.backupId) {return 'backupId missing'}
  if (typeof m.createdAt !== 'number') {return 'createdAt missing'}
  if (!Array.isArray(m.objects)) {return 'objects not an array'}
  if (!m.recordCounts || typeof m.recordCounts !== 'object') {return 'recordCounts missing'}
  if (typeof m.manifestSha256 !== 'string') {return 'manifestSha256 missing'}
  if (!m.encryption || typeof m.encryption !== 'object' || typeof m.encryption.algorithm !== 'string') {
    return 'encryption missing'
  }
  for (const key of ['sessions', 'messages', 'files', 'assets'] as const) {
    const n = (m.recordCounts as Record<string, unknown>)[key]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {return `recordCounts.${key} invalid`}
  }
  const mf = (m.recordCounts as Record<string, unknown>).missingFiles
  if (mf !== undefined && (typeof mf !== 'number' || !Number.isInteger(mf) || mf < 0)) {
    return 'recordCounts.missingFiles invalid'
  }
  if (m.missingObjects !== undefined) {
    if (!Array.isArray(m.missingObjects)) {return 'missingObjects not an array'}
    for (const [i, e] of (m.missingObjects as unknown[]).entries()) {
      const entry = e as { id?: unknown; referencedBy?: unknown } | null
      if (typeof entry !== 'object' || entry === null) {return `missingObjects[${i}] not an object`}
      if (typeof entry.id !== 'string' || !entry.id) {return `missingObjects[${i}].id invalid`}
      if (!Array.isArray(entry.referencedBy) || entry.referencedBy.some((r) => typeof r !== 'string')) {
        return `missingObjects[${i}].referencedBy invalid`
      }
    }
  }
  for (const [i, e] of (m.objects as unknown[]).entries()) {
    const entry = e as Partial<SnapshotObjectEntry> | null
    if (typeof entry !== 'object' || entry === null) {return `objects[${i}] not an object`}
    if (typeof entry.id !== 'string' || !entry.id) {return `objects[${i}].id invalid`}
    if (entry.kind !== 'session' && entry.kind !== 'file' && entry.kind !== 'asset') {
      return `objects[${i}].kind invalid`
    }
    if (!entry.id.startsWith(`${entry.kind}:`)) {return `objects[${i}] id/kind mismatch`}
    if (typeof entry.byteLength !== 'number' || !Number.isInteger(entry.byteLength) || entry.byteLength < 0) {
      return `objects[${i}].byteLength invalid`
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      return `objects[${i}].sha256 invalid`
    }
    if (!Array.isArray(entry.dependsOn) || entry.dependsOn.some((d) => typeof d !== 'string')) {
      return `objects[${i}].dependsOn invalid`
    }
  }
  return null
}

/** manifest 的 canonical 摘要：把 manifestSha256 字段置空后序列化。 */
const computeManifestDigest = async (
  m: SnapshotManifest,
  options: VerifyOptions
): Promise<string> => {
  const hash = options.hash
  const stripped = { ...m, manifestSha256: '' }
  return hash(options.canonicalize(stripped))
}

/** 把 m.recordCounts 中实际 session 的消息总数来自 objects 自身（manifest 只记宣称值），
 *  object-level 验证并不需要 messages 字段，消息数依赖调用方传入的 expectedLive。 */
const sumRecordCounts = (entries: readonly SnapshotObjectEntry[]): RecordCounts => {
  let sessions = 0, files = 0, assets = 0
  for (const e of entries) {
    if (e.kind === 'session') {sessions++}
    else if (e.kind === 'file') {files++}
    else if (e.kind === 'asset') {assets++}
  }
  return { sessions, files, assets, messages: 0 }
}

export const verifySnapshot = async (
  manifest: SnapshotManifest,
  port: Pick<SnapshotPort, 'readObject'>,
  options: VerifyOptions
): Promise<VerifyResult> => {
  const failures: VerifyFailure[] = []
  let checkedObjects = 0
  const limits = { ...DEFAULT_SNAPSHOT_LIMITS, ...options.limits }

  // ── 1. manifest shape ────────────────────────────────────────────────────
  const shapeError = checkShape(manifest)
  if (shapeError) {
    return { ok: false, failures: [fail('manifest-shape', shapeError)], checkedObjects: 0 }
  }

  // ── 2. format version ───────────────────────────────────────────────────
  if (manifest.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    return {
      ok: false,
      failures: [fail('format-version', `expected ${SNAPSHOT_FORMAT_VERSION}, got ${manifest.formatVersion}`)],
      checkedObjects: 0,
    }
  }

  // ── 3. manifest digest (DS05 §B13 — tampering must fail closed) ─────────
  let actualDigest: string
  try {
    actualDigest = await computeManifestDigest(manifest, options)
  } catch (err) {
    return { ok: false, failures: [fail('hash-error', String(err))], checkedObjects: 0 }
  }
  if (actualDigest !== manifest.manifestSha256) {
    failures.push(fail('manifest-digest', `expected ${manifest.manifestSha256}, got ${actualDigest}`))
    // Fail early: if the manifest itself was tampered, object entries can't be trusted.
    return { ok: false, failures, checkedObjects: 0 }
  }

  // ── 4. encryption: `none`（明文）或 `AES-256-GCM`（W7-1 开机后的密封代次）─────
  // 只放行清单里的算法，且密封算法必须带密钥版本号；其他写法（大小写不符、空版本、未来算法）照旧
  // 记 `encryption-unsupported` —— 清单与写入侧共用 `snapshotCrypto.SNAPSHOT_ENCRYPTION_ALGORITHMS`，
  // 改一侧就会被另一侧打红。
  if (!SNAPSHOT_ENCRYPTION_ALGORITHMS.includes(manifest.encryption.algorithm)) {
    failures.push(fail('encryption-unsupported', manifest.encryption.algorithm))
  } else if (manifest.encryption.algorithm !== 'none' && typeof manifest.encryption.keyVersion !== 'string') {
    failures.push(fail('encryption-unsupported', `${manifest.encryption.algorithm} without keyVersion`))
  }

  // ── 5. limits ───────────────────────────────────────────────────────────
  const objects = manifest.objects
  if (objects.length > limits.maxObjects) {
    failures.push(fail('limit-objects', `${objects.length} > ${limits.maxObjects}`))
  }

  // ── 6. object-id uniqueness and id format ───────────────────────────────
  const knownIds = new Set<string>()
  const KIND_PREFIXES = new Set(['session:', 'file:', 'asset:'])
  for (const entry of objects) {
    const prefix = entry.id.split(':')[0] + ':'
    if (!KIND_PREFIXES.has(prefix)) {
      failures.push(fail('object-id-invalid', entry.id.slice(0, 60)))
    }
    if (knownIds.has(entry.id)) {
      failures.push(fail('object-duplicate', entry.id.slice(0, 60)))
    }
    knownIds.add(entry.id)
  }

  // If structural failures so far, bail before attempting reads.
  if (failures.length > 0) {
    return { ok: false, failures, checkedObjects: 0 }
  }

  // ── 7. per-object: read, length, hash ───────────────────────────────────
  let totalBytes = 0
  for (const entry of objects) {
    if (entry.byteLength > limits.maxObjectBytes) {
      failures.push(fail('limit-object-bytes', `${entry.id.slice(0, 60)} byteLength=${entry.byteLength}`))
      continue
    }
    let data: Uint8Array | undefined
    try {
      data = await port.readObject(manifest.backupId, entry.id)
    } catch (err) {
      failures.push(fail('object-read-error', `${entry.id.slice(0, 60)}: ${String(err).slice(0, 120)}`))
      checkedObjects++
      continue
    }
    if (data !== undefined && !(data instanceof Uint8Array)) {
      // null / string / ArrayBuffer 等不是合法对象字节：受控失败，不外抛 TypeError。
      failures.push(fail('object-read-error', `${entry.id.slice(0, 60)}: readObject returned a non-Uint8Array`))
      checkedObjects++
      continue
    }
    if (data === undefined) {
      // Referenced object is absent → corrupt, never success (design constraint).
      failures.push(fail('object-missing', entry.id.slice(0, 60)))
      checkedObjects++
      continue
    }
    if (data.byteLength !== entry.byteLength) {
      failures.push(
        fail('length-mismatch', `${entry.id.slice(0, 60)} expected=${entry.byteLength} got=${data.byteLength}`)
      )
      checkedObjects++
      totalBytes += data.byteLength
      continue
    }
    totalBytes += data.byteLength

    let actualHash: string
    try {
      actualHash = await options.hash(data)
    } catch (err) {
      failures.push(fail('hash-error', `${entry.id.slice(0, 60)}: ${String(err).slice(0, 120)}`))
      checkedObjects++
      continue
    }
    if (actualHash !== entry.sha256) {
      failures.push(
        fail('hash-mismatch', `${entry.id.slice(0, 60)} expected=${entry.sha256.slice(0, 16)}... got=${actualHash.slice(0, 16)}...`)
      )
    }
    checkedObjects++
  }

  // ── 8. total bytes limit ────────────────────────────────────────────────
  if (totalBytes > limits.maxTotalBytes) {
    failures.push(fail('limit-total-bytes', `${totalBytes} > ${limits.maxTotalBytes}`))
  }

  // ── 9. dangling references (B04: session depends on file id that is absent) ──
  // D6/F1：capture 时就不存在的被引用附件是合法状态（导入「缺图只显示文件名」），必须在 missingObjects 显式登记；
  // 登记本身在第 9b 步严格对账。没登记的悬空引用仍然失败。
  const missing = manifest.missingObjects ?? []
  const missingIds = new Set(missing.map((e) => e.id))
  for (const entry of objects) {
    for (const dep of entry.dependsOn) {
      if (!knownIds.has(dep) && !missingIds.has(dep)) {
        failures.push(fail('dangling-reference', `${entry.id.slice(0, 60)} → ${dep.slice(0, 60)}`))
      }
    }
  }

  // ── 9b. missing 登记对账：只能是 file:、不得与真实对象重复、referencedBy 必须与实际引用完全一致 ──
  const seenMissing = new Set<string>()
  for (const entry of missing) {
    const label = entry.id.slice(0, 60)
    if (!entry.id.startsWith('file:')) {failures.push(fail('missing-invalid', `${label} is not a file id`))}
    if (knownIds.has(entry.id)) {failures.push(fail('missing-invalid', `${label} is registered missing but present in objects`))}
    if (seenMissing.has(entry.id)) {failures.push(fail('missing-invalid', `${label} registered twice`))}
    seenMissing.add(entry.id)
    const actual = objects.filter((o) => o.dependsOn.includes(entry.id)).map((o) => o.id).sort()
    const listed = [...entry.referencedBy].sort()
    if (actual.length === 0 || actual.length !== listed.length || actual.some((id, i) => id !== listed[i])) {
      failures.push(fail('missing-invalid', `${label} referencedBy does not match actual references`))
    }
  }
  const declaredMissing = manifest.recordCounts.missingFiles ?? 0
  if (declaredMissing !== missing.length) {
    failures.push(fail('count-mismatch', `missingFiles: manifest=${declaredMissing} listed=${missing.length}`))
  }

  // ── 10. record counts vs manifest ───────────────────────────────────────
  const counted = sumRecordCounts(objects)
  if (counted.sessions !== manifest.recordCounts.sessions) {
    failures.push(fail('count-mismatch', `sessions: manifest=${manifest.recordCounts.sessions} counted=${counted.sessions}`))
  }
  if (counted.files !== manifest.recordCounts.files) {
    failures.push(fail('count-mismatch', `files: manifest=${manifest.recordCounts.files} counted=${counted.files}`))
  }
  if (counted.assets !== manifest.recordCounts.assets) {
    failures.push(fail('count-mismatch', `assets: manifest=${manifest.recordCounts.assets} counted=${counted.assets}`))
  }

  // ── 11. live counts (presence means capture happened before data changed) ─
  if (options.expectedLive) {
    const live = options.expectedLive
    if (live.sessions !== undefined && live.sessions !== manifest.recordCounts.sessions) {
      failures.push(fail('live-mismatch', `sessions: live=${live.sessions} manifest=${manifest.recordCounts.sessions}`))
    }
    if (live.files !== undefined && live.files !== manifest.recordCounts.files) {
      failures.push(fail('live-mismatch', `files: live=${live.files} manifest=${manifest.recordCounts.files}`))
    }
    if (live.assets !== undefined && live.assets !== manifest.recordCounts.assets) {
      failures.push(fail('live-mismatch', `assets: live=${live.assets} manifest=${manifest.recordCounts.assets}`))
    }
    if (live.missingFiles !== undefined && live.missingFiles !== declaredMissing) {
      failures.push(fail('live-mismatch', `missingFiles: live=${live.missingFiles} manifest=${declaredMissing}`))
    }
    if (live.messages !== undefined && live.messages !== manifest.recordCounts.messages) {
      failures.push(fail('live-mismatch', `messages: live=${live.messages} manifest=${manifest.recordCounts.messages}`))
    }
  }

  return { ok: failures.length === 0, failures, checkedObjects }
}
