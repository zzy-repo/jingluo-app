/**
 * S07 / L3·L5：备份 manifest 的「COMMITTED」判定（纯函数：零 IO、零时钟、零随机）。
 *
 * 为什么把这条判定单独拿出来：用户看到「已备份」的唯一正当理由是**一份读得回来、且每个被引用
 * 对象都核过的清单**。三种更便宜的替代品都被这里挡掉：
 *   1. `backups/b-<ts>.zip` 存在 —— ZIP 存在只说明有字节，可能半截、可能包里少附件、可能清单里
 *      声称的 sha256 早就对不上；本模块从不把「文件在」当证据（`archivesPresent` 只是必要条件之一）。
 *   2. 清单自己写的 `counts` / `sha256` —— 那是**宣称值**，一份被改过的清单可以自洽地宣称任何东西，
 *      所以 `verification` 必须是**独立对账**的结果（逐对象读回 + 重新算摘要），本模块只消费它。
 *   3. 「清单写下去了」 —— 写下去的是 STAGING 还是 COMMITTED，取决于字段齐不齐、对账过没过、
 *      认证过没过，而不是写这个动作本身。
 *
 * 字段表（`REQUIRED_MANIFEST_FIELDS`）就是「一份能恢复的备份最少要知道什么」：
 *   `formatVersion` 结构版本 / `schemaVersion` 数据存储版本 / `backupId` 这份备份是谁 /
 *   `parentBackupId` 它是从哪一代增量出来的 / `generation` 第几代 / `scopeId` 属于谁的数据 /
 *   `snapshotRevision` 快照时现场的数据修订号 / `lastDurableSequence` 这份备份覆盖到的最后一个
 *   已确认落盘的写入序号 / `recordCounts` 各类记录数 / `objects` 对象摘要与依赖 /
 *   `dependencies` 对象间依赖关系 / `encryption.keyVersion` 用的是哪一版密钥。
 * 少任何一个，恢复侧都只能靠猜 —— 猜就是数据事故，所以缺一不 COMMITTED。
 */

/**
 * manifest 结构版本（与 `private-dir-adapter.MANIFEST_FORMAT_VERSION` 同值，s07 用例做等值断言）。
 * 加字段是加性的、不 bump `schemaVersion`，但**结构语义**变了就要升 `formatVersion`。
 */
export const BACKUP_MANIFEST_FORMAT_VERSION = 1

/** 新写入的 manifest 必须**显式**写出的字段（缺一不 COMMITTED）。 */
export const REQUIRED_MANIFEST_FIELDS = [
  'formatVersion',
  'schemaVersion',
  'backupId',
  'parentBackupId',
  'generation',
  'scopeId',
  'snapshotRevision',
  'lastDurableSequence',
  'recordCounts',
  'objects',
  'dependencies',
  'encryption.keyVersion',
] as const

export type RequiredManifestField = (typeof REQUIRED_MANIFEST_FIELDS)[number]

/** manifest 的提交状态。只有 `COMMITTED` 允许被恢复路径与「已备份」状态使用。 */
export type ManifestCommitState = 'STAGING' | 'COMMITTED'

export type ManifestFieldProblem = {
  /** 字段名（与 REQUIRED_MANIFEST_FIELDS 同口径，嵌套字段用点号）。 */
  readonly field: string
  /** `missing` = 字段根本不在；`invalid` = 在但形状/取值不对。 */
  readonly kind: 'missing' | 'invalid'
  readonly detail: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** 沿路径读一个字段，同时回答「字段在不在」（`undefined` 与「键不存在」在这里等价）。 */
const at = (value: unknown, path: readonly string[]): unknown => {
  let cursor: unknown = value
  for (const key of path) {
    if (!isRecord(cursor)) {
      return undefined
    }
    cursor = cursor[key]
  }
  return cursor
}

/** 每个字段的取值规则；`null` 在 `parentBackupId` / `lastDurableSequence` / 明文 keyVersion 上合法。 */
const checkField = (manifest: unknown, field: RequiredManifestField): ManifestFieldProblem | null => {
  const raw = at(manifest, field.split('.'))
  switch (field) {
    case 'formatVersion':
      return raw === BACKUP_MANIFEST_FORMAT_VERSION
        ? null
        : {
            field,
            kind: raw === undefined ? 'missing' : 'invalid',
            detail: `期望 ${BACKUP_MANIFEST_FORMAT_VERSION}，实际 ${String(raw)}`,
          }
    case 'schemaVersion':
      return isInt(raw) && raw >= 1
        ? null
        : {
            field,
            kind: raw === undefined ? 'missing' : 'invalid',
            detail: `数据存储结构版本必须是 >= 1 的整数（实际 ${String(raw)}）`,
          }
    case 'backupId':
      return isNonEmptyString(raw)
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: '备份 id 必须是非空字符串' }
    case 'parentBackupId':
      // 第一代没有父代 → 必须**显式写 null**。不写 = 说不清这支链从哪开始，恢复侧无法判定增量完整性。
      return raw === null || isNonEmptyString(raw)
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: '父备份 id 必须是 null 或非空字符串' }
    case 'generation':
      return isInt(raw) && raw >= 1
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: `代数必须是 >= 1 的整数（实际 ${String(raw)}）` }
    case 'scopeId':
      return isNonEmptyString(raw)
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: 'scope 必须是非空字符串（不得默认成某个账号）' }
    case 'snapshotRevision':
      return isInt(raw) && raw >= 0
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: `快照修订号必须是 >= 0 的整数（实际 ${String(raw)}）` }
    case 'lastDurableSequence':
      // 还没有任何已确认写入时必须是显式 null（写 0 等于宣称「覆盖到第 0 条」，那是编的）。
      return raw === null || (isInt(raw) && raw >= 1)
        ? null
        : { field, kind: raw === undefined ? 'missing' : 'invalid', detail: '最后持久序号必须是 null 或 >= 1 的整数' }
    case 'recordCounts': {
      if (!isRecord(raw)) {
        return { field, kind: raw === undefined ? 'missing' : 'invalid', detail: 'recordCounts 必须是对象' }
      }
      for (const key of ['documents', 'attachments', 'bytes'] as const) {
        const value = raw[key]
        if (!isInt(value) || value < 0) {
          return {
            field: `${field}.${key}`,
            kind: value === undefined ? 'missing' : 'invalid',
            detail: `必须是 >= 0 的整数（实际 ${String(value)}）`,
          }
        }
      }
      return null
    }
    case 'objects': {
      if (!Array.isArray(raw)) {
        return { field, kind: raw === undefined ? 'missing' : 'invalid', detail: 'objects 必须是数组' }
      }
      if (raw.length === 0) {
        return { field, kind: 'invalid', detail: '空备份不是备份：objects 不许为空' }
      }
      for (const [index, item] of raw.entries()) {
        if (!isRecord(item)) {
          return { field: `${field}[${index}]`, kind: 'invalid', detail: '对象条目必须是对象' }
        }
        if (!isNonEmptyString(item.id)) {
          return { field: `${field}[${index}].id`, kind: 'invalid', detail: '对象 id 必须是非空字符串' }
        }
        if (!isNonEmptyString(item.sha256)) {
          return { field: `${field}[${index}].sha256`, kind: 'invalid', detail: '对象摘要缺失（没有摘要就不是「可对账」的备份）' }
        }
        if (!Array.isArray(item.dependsOn) || item.dependsOn.some((dep) => !isNonEmptyString(dep))) {
          return { field: `${field}[${index}].dependsOn`, kind: 'invalid', detail: '对象依赖必须是字符串数组' }
        }
      }
      return null
    }
    case 'dependencies': {
      if (!Array.isArray(raw)) {
        return { field, kind: raw === undefined ? 'missing' : 'invalid', detail: 'dependencies 必须是数组（没有依赖也要写空数组）' }
      }
      for (const [index, item] of raw.entries()) {
        if (!isRecord(item) || !isNonEmptyString(item.from) || !isNonEmptyString(item.to)) {
          return { field: `${field}[${index}]`, kind: 'invalid', detail: '依赖条目必须是 { from, to } 非空字符串' }
        }
      }
      return null
    }
    case 'encryption.keyVersion':
      // 明文历史格式没有密钥版本（null）；加密格式必须说清是哪一版密钥，否则换机就解不开。
      if (raw === null || (isInt(raw) && raw >= 0)) {
        return null
      }
      return { field, kind: raw === undefined ? 'missing' : 'invalid', detail: '密钥版本必须是 null 或 >= 0 的整数' }
    default:
      return null
  }
}

/** 一次性列出全部缺失 / 不合法字段（不短路：装配方要一次看全，而不是改一个跑一次）。 */
export const inspectManifestFields = (manifest: unknown): readonly ManifestFieldProblem[] => {
  if (!isRecord(manifest)) {
    return [{ field: 'manifest', kind: 'invalid', detail: '清单不是一个对象' }]
  }
  const problems: ManifestFieldProblem[] = []
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    const problem = checkField(manifest, field)
    if (problem !== null) {
      problems.push(problem)
    }
  }
  return problems
}

/**
 * 独立对账的事实（**必须**由调用方在清单之外算出来）：
 * `checkedObjects` 来自逐对象读回后重算摘要的次数，`failures` 是那次对账的失败码。
 */
export type ManifestVerificationFacts = {
  /** 清单声明要有的对象数。 */
  readonly declaredObjects: number
  /** 真正读回并核过摘要的对象数；少于声明数 = 没核完。 */
  readonly checkedObjects: number
  /** 对账失败码（空数组 = 全过）。`object-missing` / `hash-mismatch` 都算失败。 */
  readonly failures: readonly string[]
  /** 认证（AEAD tag / 签名）是否通过；明文历史格式没有认证 → 这里必须是 `false`，不许凑成 true。 */
  readonly authenticationPassed: boolean
}

export type ManifestCommitInput = {
  readonly manifest: unknown
  readonly verification: ManifestVerificationFacts
  /** 归档字节是否真的在（必要条件之一，**单独成立不构成完成**）。 */
  readonly archivesPresent: boolean
}

export type ManifestCommitRefusal = {
  readonly code:
    | 'manifest-unreadable'
    | 'field-missing'
    | 'field-invalid'
    | 'objects-unverified'
    | 'authentication-failed'
    | 'archives-missing'
  readonly detail: string
}

export type ManifestCommitDecision =
  | { readonly state: 'COMMITTED'; readonly missingFields: readonly string[]; readonly refusals: readonly []; readonly detail: string }
  | { readonly state: 'STAGING'; readonly missingFields: readonly string[]; readonly refusals: readonly ManifestCommitRefusal[]; readonly detail: string }
  | { readonly state: 'REJECTED'; readonly missingFields: readonly string[]; readonly refusals: readonly ManifestCommitRefusal[]; readonly detail: string }

/**
 * 判定一份 manifest 能不能标 COMMITTED。
 *
 * 顺序是有意的：先看「读不读得懂」，再看「字段齐不齐」，再看「对象核没核过」，最后看「认证」。
 * 任何一步不过都返回 STAGING（可再核）或 REJECTED（别费劲了：清单本身坏到无法解释）。
 * **不存在「字段缺一个但其他都对」的放行分支** —— 这就是「缺一不 COMMITTED」的机械实现。
 */
export const decideManifestCommitState = (input: ManifestCommitInput): ManifestCommitDecision => {
  const manifest = input?.manifest
  const verification = input?.verification
  if (!isRecord(manifest)) {
    return {
      state: 'REJECTED',
      missingFields: [...REQUIRED_MANIFEST_FIELDS],
      refusals: [{ code: 'manifest-unreadable', detail: '清单不是一个可解释的对象' }],
      detail: '清单不可读：判不了，也就不许标 COMMITTED',
    }
  }
  const problems = inspectManifestFields(manifest)
  const missingFields = problems.filter((problem) => problem.kind === 'missing').map((problem) => problem.field)
  const invalidFields = problems.filter((problem) => problem.kind === 'invalid')
  const refusals: ManifestCommitRefusal[] = []
  if (missingFields.length > 0) {
    refusals.push({ code: 'field-missing', detail: `清单缺字段：${missingFields.join(', ')}` })
  }
  if (invalidFields.length > 0) {
    refusals.push({
      code: 'field-invalid',
      detail: `清单字段不合法：${invalidFields.map((problem) => `${problem.field}=${problem.detail}`).join('; ')}`,
    })
  }
  if (verification === undefined || !isInt(verification.declaredObjects) || !isInt(verification.checkedObjects)) {
    refusals.push({ code: 'objects-unverified', detail: '没有逐对象对账事实（缺证据 = 未验证）' })
  } else {
    if (verification.failures.length > 0) {
      refusals.push({ code: 'objects-unverified', detail: `对象对账失败：${verification.failures.join('; ')}` })
    }
    if (verification.checkedObjects !== verification.declaredObjects) {
      refusals.push({
        code: 'objects-unverified',
        detail: `只核了 ${verification.checkedObjects} 个对象，清单声明 ${verification.declaredObjects} 个`,
      })
    }
    if (verification.checkedObjects <= 0) {
      refusals.push({ code: 'objects-unverified', detail: '一个对象都没核过' })
    }
  }
  if (verification === undefined || verification.authenticationPassed !== true) {
    refusals.push({ code: 'authentication-failed', detail: '清单/归档未通过认证（AEAD tag 或签名未验过）' })
  }
  if (input?.archivesPresent !== true) {
    refusals.push({ code: 'archives-missing', detail: '归档字节不在（文件缺失，或只剩一份清单）' })
  }
  if (refusals.length > 0) {
    return {
      state: 'STAGING',
      missingFields,
      refusals,
      detail: `不能标 COMMITTED：${refusals.map((refusal) => refusal.detail).join('；')}`,
    }
  }
  return {
    state: 'COMMITTED',
    missingFields: [],
    refusals: [],
    detail: `字段齐全、${verification.checkedObjects} 个对象全部读回核验、认证通过：可以标 COMMITTED`,
  }
}
