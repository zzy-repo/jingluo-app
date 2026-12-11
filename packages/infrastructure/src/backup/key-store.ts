/**
 * 备份密钥**引用**的登记与版本策略（第二轮审查 P0-04 加固；S02 加密钥版本轮换）。
 *
 * 这个文件解决的不是「怎么加密」（那在 `crypto.ts`），而是「密钥引用本身怎么存、怎么认版本、
 * 坏了怎么办」。之所以单拎一份，是因为下面四条都是**已经写出去的备份能否再被打开**的问题，
 * 混在加解密的实现里很容易被一句「读坏了就重建一把」悄悄破坏：
 *
 *   1. **引用必须带版本。** 一条记录至少要有三个版本轴：`version`（记录格式版本）、`keyVersion`
 *      （密钥轮换的轴）、`kdfVersion`（KDF 参数登记版本）。三个都缺一不可 ——
 *      「按哪个版本的参数派生」这件事必须能从记录里读出来，不能靠「当前代码里的默认值」猜。
 *      未登记的 `version` / `kdfVersion` 一律 **unsupported-version** 失败关闭。
 *   2. **读坏了、读不到 —— 绝不重建。** 重建（生成新口令 + 新盐）会让**已经写出去的备份永久打不开**。
 *      所以本模块**不提供任何 `ensure` / 覆盖写**：只有 {@link BackupKeyStore.provisionFirstRun}
 *      （存储**真的为空**时才写），以及显式的 {@link BackupKeyStore.rotate}（**追加**一代密钥、
 *      **保留**旧代，绝不删旧代）。
 *   3. **旧版本永远能解。** `rotate()` 只追加；`resolveKey(keyVersion)` 按密文头里记的那一代取密钥，
 *      所以轮换之后，用旧代加密的备份仍然解得开（记录格式 v2 起就是「一代一条、按版本索引」）。
 *      记录格式 v1（单密钥、字段平铺）继续可读 —— 删掉那条读取路径 = 旧设备上的记录读不出来。
 *   4. **每个失败态都给能照着做的提示**（{@link BackupKeyIssue.remedy}）。失败关闭不等于把用户
 *      堵死：要说清「别删那条记录」「换机要用原口令」这类动作。
 *
 * 本文件不碰平台 IO、不 import 任何平台库：读/写由装配层注入（生产 = SecureStore，
 * 见 `packages/infrastructure/src/crypto/native/secureStoreKeyPorts.ts` 的端口适配；单测 = 内存）。
 * 口令与盐以**引用**形式进出，本文件不派生、不缓存 KEK、不写日志。
 */

import {
  BACKUP_CIPHER_ALGO,
  DEFAULT_BACKUP_KDF_VERSION,
  BackupCryptoError,
  resolveBackupKdfParams,
  type BackupKeyRef,
} from './crypto.js'

// ───────────────────────────────────────────────────────── 记录格式

/** 记录格式的标识（写进 JSON，防「把别的东西当密钥用」）。 */
export const BACKUP_KEY_RECORD_SCHEMA = 'jingluo.backup.keyRef' as const
/**
 * 当前记录格式版本。**只增不改**：字段语义变了就 bump，旧版本按登记表继续读；
 * 读到未登记的版本一律失败关闭（不猜字段、不按缺省值补齐）。
 *
 * v1：单密钥，`keyVersion` / `kdfVersion` / `passphrase` / `saltHex` 平铺在顶层。
 * v2：多代密钥，`keys[]` 每代一条 + `activeKeyVersion` 指向当前写入用的那一代。
 */
export const BACKUP_KEY_RECORD_VERSION = 2
/** 已登记可读的记录格式版本。旧版本永远留在表里 —— 删掉它 = 旧设备上的记录读不出来。 */
export const BACKUP_KEY_RECORD_VERSIONS: readonly number[] = Object.freeze([1, 2])
/** 盐的下限（与 `crypto.ts` 的口径一致：PBKDF2 盐不可为空、不可复用）。 */
const MIN_SALT_BYTES = 8

/**
 * 一代密钥（v2 起记录里按代存）。
 *
 * `saltHex` 存十六进制而不是字节数组：SecureStore 只能存字符串，且 JSON 里的数字数组
 * 在往返中容易被「字符串化再解析」的实现改形。**口令也在这条记录里** —— 它是用户口令
 * 或恢复密钥的引用，不是派生结果；派生出来的 KEK 永不落盘。
 */
export type BackupKeyEntry = {
  /** 密钥轮换的轴：容器头与 AAD 都记它，解密时按它取密钥。 */
  readonly keyVersion: number
  /** KDF 参数登记版本：改 KDF 参数必须 bump 它，旧版本按登记表仍可读。 */
  readonly kdfVersion: number
  readonly passphrase: string
  readonly saltHex: string
  /** 该代密钥的建立时间（ms since epoch）。 */
  readonly createdAt: number
}

/**
 * 一条备份密钥记录（落存储的形态）。
 *
 * `keys` 是**全部保留的代**（旧代不许删：删了旧备份就解不开）。顶层那几个平铺字段是
 * 「当前代」的投影 —— v1 记录本来就只有它们，v2 起保留它们是为了让既有消费方
 * （诊断页、`keyRefOfRecord`）不必知道记录格式版本。
 */
export type BackupKeyRecord = {
  readonly schema: typeof BACKUP_KEY_RECORD_SCHEMA
  /** 记录格式版本（不是密钥版本）。 */
  readonly version: number
  /**
   * 保留的全部密钥代（按 keyVersion 升序）。**v2 起才写这个字段**。
   *
   * 为什么是可选的：v1 记录与既有调用方（装配层直接拼字面量）只有平铺字段。
   * 把它写成必填会让「旧写法」编译不过 —— 那是把格式演进变成一次全仓改造，
   * 而这次演进的目的恰恰是**不改变**旧记录的读法与写法的兼容性。
   */
  readonly keys?: readonly BackupKeyEntry[]
  /** 当前写入用哪一代（必须出现在 `keys` 里）。v2 起才写。 */
  readonly activeKeyVersion?: number
  /** 当前代（`keys` 里 `keyVersion === activeKeyVersion` 那条的投影；平铺记录就是它本身）。 */
  readonly keyVersion: number
  readonly kdfVersion: number
  readonly passphrase: string
  readonly saltHex: string
  readonly createdAt: number
}

/** 记录里**保留的全部密钥代**（平铺记录 = 只有当前那一代）。 */
export const keyEntriesOf = (record: BackupKeyRecord): readonly BackupKeyEntry[] =>
  record.keys !== undefined && record.keys.length > 0
    ? record.keys
    : [
        {
          keyVersion: record.keyVersion,
          kdfVersion: record.kdfVersion,
          passphrase: record.passphrase,
          saltHex: record.saltHex,
          createdAt: record.createdAt,
        },
      ]

/** 失败态。都**失败关闭**，但提示不同；只有 `missing`（存储确实为空）才允许首次生成。 */
export type BackupKeyIssueCode = 'missing' | 'present' | 'read-failed' | 'corrupted' | 'unsupported-version'

export type BackupKeyIssue = {
  readonly code: BackupKeyIssueCode
  /** 发生了什么（进日志 / 诊断页；不含口令、不含盐）。 */
  readonly detail: string
  /** 用户/开发能照着做的一句话。 */
  readonly remedy: string
  /**
   * 恒为 `true`，写在类型里是刻意的：这个结果**只能**被当成「不许重建」处理。
   * 谁想在这里加一条「读不到就 generate 一把」的分支，会被类型挡住。
   */
  readonly rebuildForbidden: true
}

export type BackupKeyRecordResult =
  | { readonly ok: true; readonly record: BackupKeyRecord }
  | { readonly ok: false; readonly issue: BackupKeyIssue }

const issue = (
  code: BackupKeyIssueCode,
  detail: string,
  remedy: string,
): { readonly ok: false; readonly issue: BackupKeyIssue } => ({
  ok: false,
  issue: { code, detail, remedy, rebuildForbidden: true },
})

const HEX_PAIR = /^[0-9a-f]{2}$/

/** 十六进制 → 字节。奇数长度或含非十六进制字符返回 `null`（不猜、不截断、不补零）。 */
export const bytesFromHex = (hex: string): Uint8Array | null => {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) {
    return null
  }
  const out = new Uint8Array(hex.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    const pair = hex.slice(index * 2, index * 2 + 2).toLowerCase()
    if (!HEX_PAIR.test(pair)) {
      return null
    }
    out[index] = Number.parseInt(pair, 16)
  }
  return out
}

/** 字节 → 十六进制（小写，固定两位）。 */
export const bytesToHex = (bytes: Uint8Array): string => {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

const isSafeCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const REMEDY_CORRUPTED =
  '不要删除、也不要重建这条密钥记录（重建会让已有备份永久打不开）：' +
  '先把存储里的原值备份出来，再用同一份口令/盐重新写入；确实丢失时只能请用户提供原备份口令（跨设备恢复）。'
const REMEDY_UNSUPPORTED =
  '这条记录比当前版本认识的口径更新或更旧：升级 App 再读（降级读会算错参数），' +
  '不要用旧版本覆盖它，也不要用默认参数硬试。'
const REMEDY_MISSING =
  '本机没有备份密钥记录：若从未备份过，可以就地生成一把新密钥；' +
  '若备份过，请先用原口令恢复（生成新密钥不会让旧备份变得可解，反而会掩盖问题）。'

/** 校验并规范化一条「一代密钥」。每一步都拒，不做字段补齐。 */
const parseEntry = (raw: unknown, where: string): { readonly ok: true; readonly entry: BackupKeyEntry } | { readonly ok: false; readonly failure: ReturnType<typeof issue> } => {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, failure: issue('corrupted', `${where} 不是对象`, REMEDY_CORRUPTED) }
  }
  const entry = raw as Record<string, unknown>
  if (!isSafeCount(entry['keyVersion'])) {
    return { ok: false, failure: issue('corrupted', `${where}.keyVersion 不合法（读到 ${String(entry['keyVersion'])}）`, REMEDY_CORRUPTED) }
  }
  const kdfVersion = entry['kdfVersion']
  if (!isSafeCount(kdfVersion)) {
    return { ok: false, failure: issue('corrupted', `${where}.kdfVersion 不合法（读到 ${String(kdfVersion)}）`, REMEDY_CORRUPTED) }
  }
  // 登记表是唯一口径来源：未登记的 KDF 版本不猜参数（旧版本走登记表正常通过）。
  try {
    resolveBackupKdfParams(kdfVersion)
  } catch {
    return {
      ok: false,
      failure: issue(
        'unsupported-version',
        `${where}.kdfVersion=${kdfVersion} 未在 KDF 登记表里（改 KDF 参数必须 bump 版本并登记）`,
        REMEDY_UNSUPPORTED,
      ),
    }
  }
  if (typeof entry['passphrase'] !== 'string' || entry['passphrase'] === '') {
    return { ok: false, failure: issue('corrupted', `${where}.passphrase 为空：无法派生 KEK`, REMEDY_CORRUPTED) }
  }
  if (typeof entry['saltHex'] !== 'string') {
    return { ok: false, failure: issue('corrupted', `${where}.saltHex 不是字符串`, REMEDY_CORRUPTED) }
  }
  const salt = bytesFromHex(entry['saltHex'])
  if (salt === null || salt.length < MIN_SALT_BYTES) {
    return {
      ok: false,
      failure: issue('corrupted', `${where}.salt 不合法（至少 ${MIN_SALT_BYTES} 字节的十六进制）`, REMEDY_CORRUPTED),
    }
  }
  if (typeof entry['createdAt'] !== 'number' || !Number.isSafeInteger(entry['createdAt']) || entry['createdAt'] < 0) {
    return { ok: false, failure: issue('corrupted', `${where}.createdAt 不合法（读到 ${String(entry['createdAt'])}）`, REMEDY_CORRUPTED) }
  }
  return {
    ok: true,
    entry: {
      keyVersion: entry['keyVersion'],
      kdfVersion,
      passphrase: entry['passphrase'],
      saltHex: bytesToHex(salt),
      createdAt: entry['createdAt'],
    },
  }
}

const withActive = (
  version: number,
  keys: readonly BackupKeyEntry[],
  activeKeyVersion: number,
): { readonly ok: true; readonly record: BackupKeyRecord } | { readonly ok: false; readonly issue: BackupKeyIssue } => {
  const sorted = [...keys].sort((a, b) => a.keyVersion - b.keyVersion)
  const active = sorted.find((entry) => entry.keyVersion === activeKeyVersion)
  if (active === undefined) {
    return issue(
      'corrupted',
      `activeKeyVersion=${activeKeyVersion} 不在保留的密钥代里（${sorted.map((entry) => entry.keyVersion).join(', ')}）`,
      REMEDY_CORRUPTED,
    )
  }
  return {
    ok: true,
    record: {
      schema: BACKUP_KEY_RECORD_SCHEMA,
      version,
      activeKeyVersion,
      keys: sorted,
      keyVersion: active.keyVersion,
      kdfVersion: active.kdfVersion,
      passphrase: active.passphrase,
      saltHex: active.saltHex,
      createdAt: active.createdAt,
    },
  }
}

/**
 * 严格解析一条记录（对象形态）。**每一步都拒，不做字段补齐**：
 * 缺 `version` ⇒ corrupted（不是「按 1 处理」）；`version` 未登记 ⇒ unsupported-version；
 * `kdfVersion` 未登记 ⇒ unsupported-version（不猜参数，与 `crypto.ts` 同一口径）。
 *
 * v1（平铺单密钥）与 v2（`keys[]` 多代）都接受，并统一投影成 {@link BackupKeyRecord}：
 * 于是「轮换之后旧代还能不能解」只取决于 `keys` 里那一条在不在，与记录格式版本无关。
 */
export const parseBackupKeyRecord = (raw: unknown): BackupKeyRecordResult => {
  if (raw === null || typeof raw !== 'object') {
    return issue('corrupted', '密钥记录不是对象', REMEDY_CORRUPTED)
  }
  const record = raw as Record<string, unknown>
  if (record['schema'] !== BACKUP_KEY_RECORD_SCHEMA) {
    return issue(
      'corrupted',
      `密钥记录 schema 不是 ${BACKUP_KEY_RECORD_SCHEMA}（读到 ${String(record['schema'])}）：拒绝把来源不明的东西当密钥`,
      REMEDY_CORRUPTED,
    )
  }
  const version = record['version']
  if (!isSafeCount(version)) {
    // 「没有 version 就当 1」是这类记录最危险的兜底：字段语义一变，旧记录会被按新语义解释。
    return issue('corrupted', `密钥记录缺少合法的 version（读到 ${String(version)}）`, REMEDY_CORRUPTED)
  }
  if (!BACKUP_KEY_RECORD_VERSIONS.includes(version)) {
    return issue(
      'unsupported-version',
      `未登记的密钥记录版本 ${version}（已登记：${BACKUP_KEY_RECORD_VERSIONS.join(', ')}）`,
      REMEDY_UNSUPPORTED,
    )
  }

  if (version === 1) {
    const parsed = parseEntry(record, 'record')
    if (!parsed.ok) {
      return parsed.failure
    }
    return withActive(version, [parsed.entry], parsed.entry.keyVersion)
  }

  // v2 记录若还带着平铺的 kdfVersion（早期写法 / 被手改过的记录），它同样要过登记表：
  // 「按哪个 KDF 版本派生」这件事不许因为字段位置不同就跳过校验（不猜参数）。
  const flatKdfVersion = record['kdfVersion']
  if (flatKdfVersion !== undefined) {
    if (!isSafeCount(flatKdfVersion)) {
      return issue('corrupted', `密钥记录平铺的 kdfVersion 不合法（读到 ${String(flatKdfVersion)}）`, REMEDY_CORRUPTED)
    }
    try {
      resolveBackupKdfParams(flatKdfVersion)
    } catch {
      return issue(
        'unsupported-version',
        `密钥记录 kdfVersion=${flatKdfVersion} 未在 KDF 登记表里（改 KDF 参数必须 bump 版本并登记）`,
        REMEDY_UNSUPPORTED,
      )
    }
  }

  const rawKeys = record['keys']
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    return issue('corrupted', '密钥记录缺少 keys（v2 起必须按代登记）', REMEDY_CORRUPTED)
  }
  const keys: BackupKeyEntry[] = []
  for (let index = 0; index < rawKeys.length; index += 1) {
    const parsed = parseEntry(rawKeys[index], `keys[${index}]`)
    if (!parsed.ok) {
      return parsed.failure
    }
    if (keys.some((entry) => entry.keyVersion === parsed.entry.keyVersion)) {
      return issue('corrupted', `密钥记录里 keyVersion=${parsed.entry.keyVersion} 重复`, REMEDY_CORRUPTED)
    }
    keys.push(parsed.entry)
  }
  const activeKeyVersion = record['activeKeyVersion']
  if (!isSafeCount(activeKeyVersion)) {
    return issue('corrupted', `密钥记录 activeKeyVersion 不合法（读到 ${String(activeKeyVersion)}）`, REMEDY_CORRUPTED)
  }
  return withActive(version, keys, activeKeyVersion)
}

/** JSON 字符串 → 记录。坏 JSON 是 corrupted（不是 missing —— 「读到坏东西」和「真的没有」必须分开）。 */
export const parseBackupKeyRecordJson = (raw: string): BackupKeyRecordResult => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return issue('missing', '存储里没有密钥记录（空值）', REMEDY_MISSING)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return issue('corrupted', '密钥记录的 JSON 解不开', REMEDY_CORRUPTED)
  }
  return parseBackupKeyRecord(parsed)
}

/**
 * 记录 → 加解密端口要的 {@link BackupKeyRef}（盐解成字节；未登记的版本在解析阶段已拒）。
 *
 * 不传 `keyVersion` 时取**当前代**；传了就必须在保留的代里（旧代照旧可取 ⇒ 旧备份能解）。
 */
export const keyRefOfRecord = (record: BackupKeyRecord, keyVersion?: number): BackupKeyRef => {
  const parsed = parseBackupKeyRecord(record)
  if (!parsed.ok) {
    throw new BackupCryptoError('unavailable', `${parsed.issue.code}: ${parsed.issue.detail} —— ${parsed.issue.remedy}`)
  }
  const entries = keyEntriesOf(parsed.record)
  const wanted = keyVersion ?? parsed.record.activeKeyVersion ?? parsed.record.keyVersion
  const entry = entries.find((candidate) => candidate.keyVersion === wanted)
  if (entry === undefined) {
    // 本机没有这一代密钥：不借当前代去试（那会把「密钥遗失」变成「口令错」的假线索）。
    throw new BackupCryptoError(
      'unsupported-version',
      `本机没有 keyVersion=${wanted} 的备份密钥（保留：${entries
        .map((candidate) => candidate.keyVersion)
        .join(', ')}）：密钥遗失只能诚实失败，不得用当前密钥硬试（§4.5）`,
    )
  }
  const salt = bytesFromHex(entry.saltHex)
  if (salt === null) {
    // parseBackupKeyRecord 已经校验过，这里只是把类型收紧；走到这里说明实现被改坏了。
    throw new BackupCryptoError('unavailable', 'corrupted: 密钥盐无法解码（内部不一致，拒绝继续）')
  }
  return {
    keyVersion: entry.keyVersion,
    passphrase: entry.passphrase,
    salt,
    kdfVersion: entry.kdfVersion,
  }
}

/** 记录 → 落存储的 JSON。写之前走一遍同样的校验：坏记录不许被写出去。 */
export const stringifyBackupKeyRecord = (record: BackupKeyRecord): string => {
  const parsed = parseBackupKeyRecord(record)
  if (!parsed.ok) {
    throw new BackupCryptoError(
      'invalid-input',
      `拒绝写出不合法的密钥记录（${parsed.issue.code}: ${parsed.issue.detail}）`,
    )
  }
  const normal = parsed.record
  // v1 记录按 v1 形状写回（字段平铺）：老读方按 v1 解析，不该被我们顺手换成 v2 之后读不懂。
  if (normal.version === 1) {
    return JSON.stringify({
      schema: BACKUP_KEY_RECORD_SCHEMA,
      version: 1,
      keyVersion: normal.keyVersion,
      kdfVersion: normal.kdfVersion,
      passphrase: normal.passphrase,
      saltHex: normal.saltHex,
      createdAt: normal.createdAt,
    })
  }
  return JSON.stringify({
    schema: BACKUP_KEY_RECORD_SCHEMA,
    version: normal.version,
    activeKeyVersion: normal.activeKeyVersion,
    keys: keyEntriesOf(normal).map((entry) => ({
      keyVersion: entry.keyVersion,
      kdfVersion: entry.kdfVersion,
      passphrase: entry.passphrase,
      saltHex: entry.saltHex,
      createdAt: entry.createdAt,
    })),
  })
}

// ───────────────────────────────────────────────────────── 存储端口与首次生成 / 轮换

/** 存储端口（生产 = SecureStore，单测 = 内存）。`read` 返回 `null`/空串表示「真的没有」。 */
export type BackupKeyStorePorts = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  /** 时钟（`createdAt`）。由装配层注入，本模块不自己读时钟。 */
  readonly now: () => number
}

/** 首次生成要给的输入（口令与盐由调用方的 CSPRNG 生成）。 */
export type BackupKeyProvisionInput = {
  readonly passphrase: string
  readonly salt: Uint8Array
  readonly keyVersion: number
  /** 缺省 {@link DEFAULT_BACKUP_KDF_VERSION}。 */
  readonly kdfVersion?: number
}

/** 轮换要给的输入：**新的一代**（号码必须比现有最大代大）。 */
export type BackupKeyRotateInput = BackupKeyProvisionInput

const REMEDY_PRESENT =
  '存储里已经有密钥记录（可能已损坏）：绝不覆盖。请先诊断那条记录；' +
  '覆盖 = 已写出去的备份永久打不开。'

export type BackupKeyStore = {
  /**
   * 只读加载。**绝不写**。空 ⇒ `missing`；坏 ⇒ `corrupted`；版本不认识 ⇒ `unsupported-version`。
   * 三种失败态都带 `rebuildForbidden: true` 与 `remedy`。
   */
  load(): Promise<BackupKeyRecordResult>
  /**
   * 按密钥版本取 {@link BackupKeyRef}。不传 = 当前代。
   * 取不到 / 读坏一律抛（`unsupported-version` / `unavailable`）。
   */
  resolveKey(keyVersion?: number): Promise<BackupKeyRef>
  /**
   * 首次生成：**只有存储真的为空时才写**。已有记录（哪怕已损坏）一律拒绝，返回失败态。
   * 名字里带 `FirstRun` 是刻意的 —— 这不是「ensure」，不存在「没有就补一把」的语义。
   */
  provisionFirstRun(input: BackupKeyProvisionInput): Promise<BackupKeyRecordResult>
  /**
   * 轮换：**追加**一代密钥并把它设为当前代，旧代原样保留（旧备份仍然解得开）。
   *
   * 与 `provisionFirstRun` 同样失败关闭：记录读不出来 / 已损坏 / 版本不认识 ⇒ 拒绝写入
   * （**一次写入都不发生**）。`keyVersion` 已存在 ⇒ 拒绝（重复代次会让「按版本取密钥」失去意义）。
   */
  rotate(input: BackupKeyRotateInput): Promise<BackupKeyRecordResult>
}

export const createBackupKeyStore = (ports: BackupKeyStorePorts): BackupKeyStore => {
  const load = async (): Promise<BackupKeyRecordResult> => {
    let raw: string | null
    try {
      raw = await ports.read()
    } catch (error) {
      // 读不出来 ≠ 没有：SecureStore 故障时「当成没有」会导致下一次写入覆盖掉真记录。
      return issue(
        'read-failed',
        `读密钥记录失败：${error instanceof Error ? error.message : String(error)}`,
        '存储读取失败时不要重建密钥（可能只是暂时读不到）：重试；持续失败再走诊断流程。',
      )
    }
    return parseBackupKeyRecordJson(raw ?? '')
  }

  const resolveKey = async (keyVersion?: number): Promise<BackupKeyRef> => {
    if (keyVersion !== undefined && !isSafeCount(keyVersion)) {
      throw new BackupCryptoError(
        'unsupported-version',
        `密钥版本不是非负安全整数：${String(keyVersion)}（不猜密钥）`,
      )
    }
    const loaded = await load()
    if (!loaded.ok) {
      throw new BackupCryptoError('unavailable', `${loaded.issue.code}: ${loaded.issue.detail} —— ${loaded.issue.remedy}`)
    }
    return keyRefOfRecord(loaded.record, keyVersion)
  }

  const provisionFirstRun = async (input: BackupKeyProvisionInput): Promise<BackupKeyRecordResult> => {
    const existing = await load()
    if (existing.ok) {
      return issue('present', '存储里已有可用的密钥记录，拒绝覆盖', REMEDY_PRESENT)
    }
    if (existing.issue.code !== 'missing') {
      // read-failed / corrupted / unsupported-version：一律不许覆盖（read-failed 尤其危险：
      // 「暂时读不到」被当成「没有」，下一次写入就会覆盖掉真记录）。
      return existing
    }
    const entry = parseEntry(
      {
        keyVersion: input.keyVersion,
        kdfVersion: input.kdfVersion ?? DEFAULT_BACKUP_KDF_VERSION,
        passphrase: input.passphrase,
        saltHex: bytesToHex(input.salt),
        createdAt: ports.now(),
      },
      'provision',
    )
    if (!entry.ok) {
      return entry.failure
    }
    const built = withActive(BACKUP_KEY_RECORD_VERSION, [entry.entry], entry.entry.keyVersion)
    if (!built.ok) {
      return built
    }
    await ports.write(stringifyBackupKeyRecord(built.record))
    return built
  }

  const rotate = async (input: BackupKeyRotateInput): Promise<BackupKeyRecordResult> => {
    const existing = await load()
    if (!existing.ok) {
      // 损坏 / 读失败 / 缺记录：轮换不是「重建」的借口 —— 一次写入都不发生。
      return existing
    }
    const parsed = parseEntry(
      {
        keyVersion: input.keyVersion,
        kdfVersion: input.kdfVersion ?? DEFAULT_BACKUP_KDF_VERSION,
        passphrase: input.passphrase,
        saltHex: bytesToHex(input.salt),
        createdAt: ports.now(),
      },
      'rotate',
    )
    if (!parsed.ok) {
      return parsed.failure
    }
    const keptEntries = keyEntriesOf(existing.record)
    const duplicate = keptEntries.find((entry) => entry.keyVersion === parsed.entry.keyVersion)
    if (duplicate !== undefined) {
      return issue(
        'present',
        `keyVersion=${parsed.entry.keyVersion} 已经存在：轮换必须用新的代次（重复代次会让「按版本取密钥」失效）`,
        '换一个新的 keyVersion（例如当前最大代 +1）再轮换；不要改写已有那一代的口令/盐。',
      )
    }
    const built = withActive(BACKUP_KEY_RECORD_VERSION, [...keptEntries, parsed.entry], parsed.entry.keyVersion)
    if (!built.ok) {
      return built
    }
    await ports.write(stringifyBackupKeyRecord(built.record))
    return built
  }

  return { load, resolveKey, provisionFirstRun, rotate }
}

/** 供诊断页展示的一行摘要（不含口令 / 盐）。 */
export const describeBackupKeyRecord = (record: BackupKeyRecord): string =>
  `activeKeyVersion=${record.activeKeyVersion ?? record.keyVersion} ` +
  `kept=[${keyEntriesOf(record)
    .map((entry) => entry.keyVersion)
    .join(', ')}] ` +
  `kdfVersion=${record.kdfVersion} recordVersion=${record.version} ` +
  `algo=${BACKUP_CIPHER_ALGO} createdAt=${new Date(record.createdAt).toISOString()}`
