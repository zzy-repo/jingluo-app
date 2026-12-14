/**
 * 备份的**认证加密端口**（Phase 4 / FILE-ENGINE-LAYER §4.3、§4.5；DS05、DS07）。
 *
 * 为什么要单独一个端口文件，而不是把加解密塞进适配器：
 *   · §4.3 原文要求「manifest 本身必须被**认证加密或签名/认证**；不能仅信任无认证的哈希清单」。
 *     sha256 只证明「和写的时候一样」—— 攻击者改完对象重算 sha256、再改清单重算 `mainArchive.sha256`，
 *     纯摘要校验一点都发现不了。摘要不是认证，认证必须靠带密钥的 MAC/AEAD。
 *   · §4.5 要求「使用受审查的认证加密方案、随机唯一 nonce、独立密钥；**禁用自制密码算法**」，
 *     并要求可移植归档「记录算法与参数版本」。
 *   所以这里只做一件事：把 **AES-256-GCM + PBKDF2-HMAC-SHA256** 的参数版本固定下来，让私有目录备份
 *   （`private-dir-adapter.ts`）和将来的 IDB 备份后端共用同一套口径，**不新造密码学**。
 *
 * 三条纪律（写错了就是安全缺陷，不是风格问题）：
 *
 *   1. **密钥注入，不推导。** 密钥材料经 {@link BackupKeyRef} 由装配层给出。本文件不读设备安全存储、
 *      不 import 任何平台库、**不得**把「设备绑定密钥」硬推成可移植归档的唯一解密方式
 *      （§4.5 明确禁止：设备丢了就等于备份永久打不开，且换机无法恢复）。
 *   2. **nonce 只来自 CSPRNG。** `engine.randomBytes(12 字节)`（与口令/盐同一份随机源；WebCrypto 引擎
 *      底下才是宿主 `crypto.getRandomValues`），一个 nonce 只配一把密钥用一次。
 *      禁止 `Math.random`（与 MONO-CORE-PURE 同类纪律：随机数来源必须密码学安全且不可预测，
 *      否则 GCM 的 nonce 复用会直接摧毁认证性 —— 两次加密的 keystream 相同，明文可被异或还原）。
 *   3. **不可用时 fail-closed，而且要先**证明**可用。** Chrome 83 有 `crypto.subtle`，WebView 79 没有。
 *      缺 `subtle` 就抛 {@link BackupCryptoError} `unavailable`，**绝不静默降级成明文** ——
 *      降级成明文等于把用户的会话正文裸存进私有目录，比不加密更糟：用户以为它是加密的。
 *      但「`subtle` 这个属性存在」和「AES-GCM / PBKDF2 真能算出正确结果」是两件事：
 *      iOS WKWebView、Android WebView、JSC/Hermes 的各种 polyfill 都出现过「有对象、无实现」
 *      或「实现有缺陷」的坑。所以 {@link probeBackupCryptoCapability} 做一次**真实的**
 *      encrypt→decrypt 往返自检（外加一个「篡改必须被拒」的认证性检查），
 *      任一环不成立就整机判定不可用，所有加密入口一律抛 `unavailable`。
 *
 * KDF 参数版本登记（§4.5「记录算法与参数版本」）：
 *
 *   {@link BACKUP_KDF_VERSIONS} 是唯一登记表。新版本只能**新增条目**，旧条目永不修改 ——
 *   改了旧条目 = 历史备份的迭代次数变了 = 老备份当场解不开。
 *   manifest 头里记录 `{ kdf: 'pbkdf2-sha256', iterations, version }`；解密时先用 `version` 查表
 *   拿到该版本的口径与上下限，再按记录里的 `iterations` 派生。因此「调参」只改表里的默认值，
 *   历史备份仍然按它自己记下的迭代次数解开（这也是「旧密钥轮换 / 旧算法读取」的落地方式）。
 *
 * 容器头（落盘形态，见文件末尾）现在记 `containerVersion` / `keyVersion` / `kdfVersion` / `createdAt`
 * 四项，解密时逐项校验：未知版本一律 `unsupported-version`，不猜、不夹、不回退默认值。
 * v1 头（28 字节，无 `createdAt`）与 v2 头（36 字节）**都能读** —— 已经写出去的备份必须继续解不开
 * 之外的唯一选择就是继续解开。
 *
 * 本文件不碰 IO、不 import 任何平台库：宿主能力（WebCrypto）在**调用时**从
 * `globalThis.crypto` 取，取不到就 fail-closed。时钟由 {@link BackupCryptoOptions.now} 注入
 * （缺省 `Date.now`，只用于容器头的 `createdAt`；注入是为了让单测的容器字节可复现）。
 */

// ───────────────────────────────────────────────────────── 错误

/** 加密失败的四类。调用方据 kind 决定文案与是否重试；**都不许折成「明文继续」**。 */
export type BackupCryptoErrorKind =
  /** 宿主没有 WebCrypto subtle（WebView 79 / 旧 Android WebView）→ 能力缺失，不降级 */
  | 'unavailable'
  /** 入参不合法（空密钥 / 盐太短 / 迭代次数越界 / 容器截断） */
  | 'invalid-input'
  /** 认证失败：错密钥、密钥版本不符、密文被篡改、AAD 不符（统一一类，不当密钥预言机） */
  | 'auth-failed'
  /** 容器 / KDF / 算法的版本不认（不猜参数，fail-closed） */
  | 'unsupported-version'

export class BackupCryptoError extends Error {
  readonly kind: BackupCryptoErrorKind

  constructor(kind: BackupCryptoErrorKind, detail: string) {
    super(`backup crypto (${kind}): ${detail}`)
    this.name = 'BackupCryptoError'
    this.kind = kind
  }
}

export const isBackupCryptoError = (error: unknown): error is BackupCryptoError =>
  error instanceof BackupCryptoError

// ───────────────────────────────────────────────────────── 算法与参数登记

/** 唯一加密算法（§4.5：受审查的认证加密方案，不自制）。 */
export const BACKUP_CIPHER_ALGO = 'aes-256-gcm'
/** 唯一 KDF（§4.5：经审查的 KDF）。 */
export const BACKUP_KDF = 'pbkdf2-sha256'
/** GCM nonce 长度：12 字节是 GCM 的原生长度（96 bit），**不可复用**。 */
export const BACKUP_NONCE_BYTES = 12
/** GCM tag 长度：128 bit 全长度，不截断（截断 tag 会削弱认证性）。 */
const GCM_TAG_BITS = 128
/** GCM tag 的固定字节数（16）。引擎层与容器层共用这一个口径，不各自写 16。 */
export const BACKUP_GCM_TAG_BYTES = GCM_TAG_BITS / 8

export type BackupKdfParams = {
  readonly kdf: typeof BACKUP_KDF
  readonly iterations: number
  readonly version: number
}

/** 登记表条目：除了「默认值」，还带该版本允许的迭代次数区间（防止有人手改 manifest 降迭代次数）。 */
export type BackupKdfRegistryEntry = BackupKdfParams & {
  readonly minIterations: number
  readonly maxIterations: number
}

/**
 * KDF 参数版本登记表。**只增不改**：version 是写进 manifest / 容器头的永久标签。
 *
 * 版本 1 取 600,000 次（与 P3-g 加密归档同一口径，不出现第二套 KDF 参数）。
 * 上下限的作用：manifest 是「可能被动过」的输入，若允许任意 iterations，攻击者把 600k 改成 1
 * 就能把「错密钥」的验证成本降到 1 次；下限保证暴力破解成本不被人为调低。
 */
export const BACKUP_KDF_VERSIONS: Readonly<Record<number, BackupKdfRegistryEntry>> = Object.freeze({
  1: Object.freeze({
    kdf: BACKUP_KDF,
    iterations: 600_000,
    version: 1,
    minIterations: 100_000,
    maxIterations: 4_000_000,
  }),
})

export const DEFAULT_BACKUP_KDF_VERSION = 1

/** 按版本取参数口径。未登记的版本直接抛（**不**回退到默认值 —— 那会让新备份用错 KDF 参数）。 */
export const resolveBackupKdfParams = (version: number): BackupKdfRegistryEntry => {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new BackupCryptoError('unsupported-version', `KDF 版本不是安全整数：${String(version)}`)
  }
  const entry = BACKUP_KDF_VERSIONS[version]
  if (entry === undefined) {
    throw new BackupCryptoError('unsupported-version', `未登记的 KDF 版本 ${version}（不猜参数，fail-closed）`)
  }
  return entry
}

// ───────────────────────────────────────────────────────── 端口

/**
 * 一份备份密钥的引用。**全部由装配层注入**：
 *
 *   · `keyVersion` —— 密钥轮换的轴。manifest 与容器头都记它，解密时按它取密钥；
 *   · `passphrase` —— 用户掌握的恢复口令或恢复密钥（NFKC 归一后 UTF-8 编码）；
 *   · `salt`       —— PBKDF2 盐，**同一 keyRef 内保持不变**（否则同一条口令每次都派生出不同 KEK，
 *                    历史备份就解不开了）。换盐 = 换 keyVersion；
 *   · `kdfVersion` —— 登记表版本，缺省 {@link DEFAULT_BACKUP_KDF_VERSION}。
 *
 * 注意这里没有 `deviceKeyId` 之类的字段，是刻意的：§4.5 禁止设备绑定密钥成为唯一解密方式。
 */
export type BackupKeyRef = {
  readonly keyVersion: number
  readonly passphrase: string
  readonly salt: Uint8Array
  readonly kdfVersion?: number
}

/** `encrypt` 的产出。`nonce` 与 `cipherBytes` 分开给，是为了让容器格式由调用方决定。 */
export type BackupEncryptResult = {
  readonly cipherBytes: Uint8Array
  readonly nonce: Uint8Array
  readonly algo: string
  readonly keyVersion: number
  /** 本次所用的 KDF 参数（含版本）—— 原样写进 manifest 头。 */
  readonly kdf: BackupKdfParams
  /** 落盘容器版本（写进容器头 byte 4，并进 AAD）。 */
  readonly containerVersion: number
  /** 容器头的创建时间（ms since epoch，进 AAD）。v1 口径不写它。 */
  readonly createdAt?: number
}

/** `decrypt` 的入参：既能来自 {@link parseBackupCipherText}，也能由调用方手工拼。 */
export type BackupDecryptInput = {
  readonly cipherBytes: Uint8Array
  readonly nonce: Uint8Array
  readonly algo: string
  readonly keyVersion: number
  readonly kdf: BackupKdfParams
  /** 容器版本；缺省按 `createdAt` 是否存在推断（都没有 ⇒ 历史 v1 口径）。 */
  readonly containerVersion?: number
  /** v2 头里的创建时间；解密时校验（形状 + AAD 绑定）。 */
  readonly createdAt?: number
}

/** 流式分块容器头解析结果（JBK1 v3，40 字节头）。 */
export type BackupStreamHeader = {
  readonly algo: string
  readonly keyVersion: number
  readonly kdf: BackupKdfParams
  readonly containerVersion: 3
  readonly createdAt: number
  readonly baseNonce: Uint8Array
  readonly chunkPlaintextBytes: number
}

/** 分块流式加密器：单次 PBKDF2 派生后，每块独立 GCM 认证加密（防篡改/重排/截断/尾随垃圾）。 */
export type BackupStreamEncryptor = {
  readonly header: Uint8Array
  readonly chunkPlaintextBytes: number
  readonly createdAt: number
  sealChunk(plaintext: Uint8Array, isFinal: boolean): Promise<Uint8Array>
}

/** 分块流式解密器：逐帧核对头绑定 AAD、块序与终结标记，认证失败立刻抛 auth-failed。 */
export type BackupStreamDecryptor = {
  readonly header: BackupStreamHeader
  readonly finished: boolean
  openFrame(
    frameHeader: Uint8Array,
    cipherAndTag: Uint8Array,
  ): Promise<{ readonly plaintext: Uint8Array; readonly isFinal: boolean }>
}

/**
 * 备份认证加密端口。
 *
 * `encrypt` / `decrypt` 对**任何字节**都适用：归档（ZIP 明文进、容器出）与 manifest 走同一对方法，
 * 于是「manifest 认证」不需要第二套 HMAC 实现 —— GCM 的 tag 就是认证标签。
 * 大归档另提供可选分块流式口（`openStreamEncryptor` / `openStreamDecryptor`），单次派生密钥、
 * 逐 256 KiB 块 GCM 封包与认证解包，峰值内存常量级。
 */
export type BackupCryptoPort = {
  /** 本实例写入时使用的 KDF 参数（写进 manifest 头的那一份）。 */
  readonly kdf: BackupKdfParams
  encrypt(plainBytes: Uint8Array, keyRef: BackupKeyRef): Promise<BackupEncryptResult>
  decrypt(cipher: BackupDecryptInput, keyRef: BackupKeyRef): Promise<Uint8Array>
  openStreamEncryptor?(
    keyRef: BackupKeyRef,
    options?: { readonly chunkPlaintextBytes?: number },
  ): Promise<BackupStreamEncryptor>
  openStreamDecryptor?(header: BackupStreamHeader, keyRef: BackupKeyRef): Promise<BackupStreamDecryptor>
}

// ───────────────────────────────────────────────────────── 宿主能力（fail-closed）

/** 取宿主 `crypto`（只要求 `getRandomValues` —— 它比 subtle 的支持面广得多）。 */
const requireCryptoHost = (): Crypto => {
  const host = (globalThis as { crypto?: Partial<Crypto> }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    throw new BackupCryptoError('unavailable', '宿主没有 crypto.getRandomValues：无法生成随机 nonce/盐')
  }
  return host as Crypto
}

/**
 * 取宿主 `crypto.subtle`。**取不到就抛 `unavailable`**，绝不返回一个「假装能加密」的空实现。
 *
 * Chrome 83 起有 `crypto.subtle`；Android WebView 79（本仓 `browserslist` 下限之下的旧壳）
 * 只有 `crypto.getRandomValues` 没有 `subtle`。回退策略按 §4.5 的 fail-closed：
 * 备份写入直接失败并给出「本机不支持加密备份」的具体理由，由装配层提示用户，
 * **不允许**退回明文 ZIP（用户以为备份是加密的，实际裸存正文 —— 那是更严重的安全缺陷）。
 */
const requireSubtle = (): SubtleCrypto => {
  const subtle = requireCryptoHost().subtle
  if (
    subtle === undefined ||
    typeof subtle.encrypt !== 'function' ||
    typeof subtle.decrypt !== 'function' ||
    typeof subtle.importKey !== 'function' ||
    typeof subtle.deriveKey !== 'function'
  ) {
    throw new BackupCryptoError(
      'unavailable',
      '宿主没有 WebCrypto subtle（WebView 79 及更旧的壳）：加密备份在此设备上不可用，拒绝降级为明文',
    )
  }
  return subtle
}

/** CSPRNG 随机字节 —— nonce 与盐的**唯一**来源（禁止 Math.random）。 */
const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  requireCryptoHost().getRandomValues(bytes)
  return bytes
}

/**
 * TS 7 起 `Uint8Array` 带 buffer 类型参数：`Uint8Array<ArrayBufferLike>`（含 SharedArrayBuffer）
 * 不能直接当 `BufferSource` 传。运行时是同一个对象，所以这里**只做类型断言、不复制字节**
 * （与仓内同类适配器 `archive/encryptedArchiveWebCrypto.ts` 同一写法；复制一份大归档就是几十 MB）。
 */
const asBufferSource = (bytes: Uint8Array): BufferSource => bytes as unknown as BufferSource

// ───────────────────────────────────────────────────────── 能力探测（真实自检，不是存在性）

/**
 * 能力缺失的具体原因。**分类上报**是刻意的：
 * 用户看到的文案（「本机不支持加密备份」）之外，还要能区分「宿主太旧」「CSPRNG 缺失」
 * 「只有半个 WebCrypto」这几种现场，否则真机上一律 `undefined is not a function` 查不出来。
 */
export type BackupCryptoCapabilityReason =
  /** 宿主没有 `crypto.subtle`（WebView 79 / 旧 Android WebView / 无 polyfill 的 Hermes） */
  | 'no-subtle'
  /** 宿主没有 `crypto.getRandomValues`：连 nonce 都造不出来，谈不上加密 */
  | 'no-getrandomvalues'
  /** `subtle` 有但 AES-256-GCM 算不出来（importKey/encrypt/decrypt 抛错或长度不对） */
  | 'aes-gcm-unavailable'
  /** `subtle` 有但 PBKDF2-HMAC-SHA256 派生不出来 */
  | 'pbkdf2-unavailable'
  /** 自检跑完了但**结果不对**：往返不一致 / 密文等于明文 / 篡改没被拒 —— 实现有缺陷 */
  | 'selftest-mismatch'

export type BackupCryptoCapability = {
  readonly available: boolean
  readonly algorithm: typeof BACKUP_CIPHER_ALGO
  readonly kdf: typeof BACKUP_KDF
  /** 只在 `available:false` 时出现。 */
  readonly reason?: BackupCryptoCapabilityReason
  /** 人能读懂的一句话（进日志 / 诊断页；不含任何密钥材料）。 */
  readonly detail?: string
  /** 自检用的 PBKDF2 迭代次数（只证明「跑得动」，不是生产参数）。 */
  readonly probeIterations?: number
  /**
   * 自检用的是哪个引擎（`webcrypto` 时不出现）。诊断要能回答「这台机器最后是靠谁加密的」，
   * 否则「WebView 79 没有 subtle 但原生引擎可用」这种现场在日志里分不出来。
   */
  readonly engine?: string
}

/** 自检用的迭代次数：只验证 PBKDF2 路径可用，故意远低于生产默认值（600k）。 */
const PROBE_ITERATIONS = 10_000
/** 自检盐：固定值。自检产物用完即弃，不落盘、不进备份。 */
const PROBE_SALT = Uint8Array.from({ length: 16 }, (_, index) => (index * 31 + 7) & 0xff)
const PROBE_PLAINTEXT = new TextEncoder().encode('jingluo.backup.crypto.selftest.v1')
/** GCM tag 字节数（128 bit = 16 字节），自检用来判断「密文里到底有没有 tag」。 */
const PROBE_TAG_BYTES = GCM_TAG_BITS / 8

const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index])

const unavailable = (
  reason: BackupCryptoCapabilityReason,
  detail: string,
  probeIterations: number,
): BackupCryptoCapability => ({
  available: false,
  algorithm: BACKUP_CIPHER_ALGO,
  kdf: BACKUP_KDF,
  reason,
  detail,
  probeIterations,
})

/**
 * **真实**探测本机是否真的能做加密备份。返回 `{ available, algorithm, reason?, detail? }`。
 *
 * 为什么不能只看属性存在：`crypto.subtle` 存在但 `deriveKey` 抛 `NotSupportedError`
 * 的壳是有的（部分 Android WebView 与 polyfill 组合）；`getRandomValues` 被降级成
 * 确定性实现的也有（老 polyfill）。这些情况下「存在性检查」会全部通过，然后把用户的会话
 * 正文用一把可预测的密钥加密 —— 比明文更危险。所以这里做四件事：
 *
 *   1. `globalThis.crypto.getRandomValues` 必须存在且**两次返回不同字节**（CSPRNG 真的在跑）；
 *   2. PBKDF2-HMAC-SHA256 派生 AES-256 密钥必须成功（`pbkdf2-unavailable`）；
 *   3. AES-256-GCM 用派生出的密钥做一次 encrypt→decrypt，明文必须逐字节还原
 *      （`aes-gcm-unavailable` / `selftest-mismatch`），且密文不等于明文、长度含 tag；
 *   4. 改 1 个 bit 之后必须解密**失败** —— 认证性（AEAD 的 A）真的生效。
 *
 * 全过才 `available:true`。任何一步不成立都整机判定不可用：调用方（`encrypt` / `decrypt`）
 * 会一律抛 `BackupCryptoError('unavailable')`，**不降级、不静默明文**。
 *
 * 结果默认缓存（见 {@link refreshBackupCryptoCapability}）：自检要跑一次 PBKDF2，
 * 不能放在每次加密里。启动时想重探（例如用户开了某个 polyfill、或壳版本变了）就调 refresh。
 */
export type BackupCryptoProbeOptions = {
  readonly iterations?: number
  /**
   * 注入**引擎**（生产 = 原生 `react-native-quick-crypto`，见 `crypto/native/nativeGcmEngine.ts`）。
   *
   * 为什么探测也要能注入引擎（S02）：Hermes 没有 `crypto.subtle`，只认 WebCrypto 的探测会在
   * **装配期**把整台机器判成「不能加密」—— 哪怕原生引擎完全可用。给了引擎就按引擎自检：
   * 同一套真判定（CSPRNG 两次不同 → PBKDF2 真派生 → AES-256-GCM 往返 → 篡改 1 bit 必须失败），
   * 并且**不再要求**宿主有 `crypto.subtle`。引擎自己不可用 ⇒ 仍然整机 `available:false`：
   * 失败关闭、绝不降级明文这条口径一个字都没改。
   */
  readonly engine?: BackupCryptoEngine
}

/**
 * 用**注入引擎**跑同一套自检（S02）。
 *
 * 判据与 WebCrypto 那条路径逐条对齐，一条都不放过：
 *   ① CSPRNG：两次取样必须不同、长度必须是 nonce 长度（防「确定性 randomBytes」的实现）；
 *   ② PBKDF2：真的派生（encrypt / decrypt 各一次 —— 顺带证明「同一口令 + 同一盐 ⇒ 同一把 KEK」
 *      是确定性的；派生不确定的实现会在第 ③ 步的解密上失败）；
 *   ③ AES-256-GCM：往返逐字节还原、密文长度 = 明文 + 16 字节 tag、密文前缀 ≠ 明文；
 *   ④ 认证性：改 1 个 bit 必须解密失败（不拒篡改 = 无认证加密，比明文更危险）。
 *
 * 任何一步不成立都返回 `available:false` 并带具体 reason；调用方（装配闸门）据此失败关闭。
 */
const probeEngineCapability = async (
  engine: BackupCryptoEngine,
  iterations: number,
): Promise<BackupCryptoCapability> => {
  const engineId = engine.id
  const fail = (reason: BackupCryptoCapabilityReason, detail: string): BackupCryptoCapability => ({
    ...unavailable(reason, detail, iterations),
    engine: engineId,
  })

  // ① CSPRNG
  let nonce: Uint8Array
  let nonceAgain: Uint8Array
  try {
    nonce = new Uint8Array(engine.randomBytes(BACKUP_NONCE_BYTES))
    nonceAgain = new Uint8Array(engine.randomBytes(BACKUP_NONCE_BYTES))
  } catch (error) {
    return fail('no-getrandomvalues', `引擎 ${engineId} 的 randomBytes 抛错：${describeError(error)}`)
  }
  if (nonce.length !== BACKUP_NONCE_BYTES || nonceAgain.length !== BACKUP_NONCE_BYTES) {
    return fail(
      'selftest-mismatch',
      `引擎 ${engineId} 的 randomBytes 长度不对（${nonce.length} / ${nonceAgain.length}，期望 ${BACKUP_NONCE_BYTES}）`,
    )
  }
  if (bytesEqual(nonce, nonceAgain)) {
    return fail(
      'selftest-mismatch',
      `引擎 ${engineId} 的 randomBytes 连续两次返回相同字节：CSPRNG 不可信（nonce 复用会摧毁 GCM 认证性）`,
    )
  }

  // ② PBKDF2（自检用低迭代次数；生产参数仍由 KDF 登记表决定）
  const params: BackupKdfParams = {
    kdf: BACKUP_KDF,
    iterations,
    version: DEFAULT_BACKUP_KDF_VERSION,
  }
  const aad = new TextEncoder().encode('jingluo.backup.crypto.selftest.aad')
  let sealKey: BackupEngineKey
  let openKey: BackupEngineKey
  try {
    sealKey = await engine.deriveAesKey('selftest-passphrase', PROBE_SALT, params, 'encrypt')
    openKey = await engine.deriveAesKey('selftest-passphrase', PROBE_SALT, params, 'decrypt')
  } catch (error) {
    return fail('pbkdf2-unavailable', `引擎 ${engineId} 的 PBKDF2-HMAC-SHA256 自检失败：${describeError(error)}`)
  }

  // ③ AES-256-GCM 往返
  let sealed: Uint8Array
  try {
    sealed = new Uint8Array(await engine.seal(sealKey, nonce, aad, PROBE_PLAINTEXT))
  } catch (error) {
    return fail('aes-gcm-unavailable', `引擎 ${engineId} 的 AES-256-GCM 加密自检失败：${describeError(error)}`)
  }
  if (
    sealed.length !== PROBE_PLAINTEXT.length + PROBE_TAG_BYTES ||
    bytesEqual(sealed.subarray(0, PROBE_PLAINTEXT.length), PROBE_PLAINTEXT)
  ) {
    return fail(
      'selftest-mismatch',
      `引擎 ${engineId} 产出的密文形状不对（长度 ${sealed.length}，期望 ${PROBE_PLAINTEXT.length + PROBE_TAG_BYTES}）：` +
        '不是「加密后带 tag 的密文」，拒绝把它当成加密结果',
    )
  }
  let opened: Uint8Array
  try {
    opened = new Uint8Array(await engine.open(openKey, nonce, aad, sealed))
  } catch (error) {
    return fail('aes-gcm-unavailable', `引擎 ${engineId} 的 AES-256-GCM 解密自检失败：${describeError(error)}`)
  }
  if (!bytesEqual(opened, PROBE_PLAINTEXT)) {
    return fail(
      'selftest-mismatch',
      `引擎 ${engineId} 的 AES-256-GCM 往返明文不一致：实现有缺陷（同一口令派生的两把 KEK 解不开彼此的密文），拒绝使用`,
    )
  }

  // ④ 认证性：篡改 1 bit 必须失败
  const tampered = sealed.slice()
  tampered[tampered.length - 1] ^= 0x01
  let tamperRejected = false
  try {
    await engine.open(openKey, nonce, aad, tampered)
  } catch {
    tamperRejected = true
  }
  if (!tamperRejected) {
    return fail(
      'selftest-mismatch',
      `引擎 ${engineId} 没有拒绝被篡改的密文：缺认证性（等价于无认证加密），拒绝使用`,
    )
  }

  return {
    available: true,
    algorithm: BACKUP_CIPHER_ALGO,
    kdf: BACKUP_KDF,
    probeIterations: iterations,
    engine: engineId,
  }
}

export const probeBackupCryptoCapability = async (
  options: BackupCryptoProbeOptions = {},
): Promise<BackupCryptoCapability> => {
  const iterations = options.iterations ?? PROBE_ITERATIONS
  if (options.engine !== undefined) {
    return await probeEngineCapability(options.engine, iterations)
  }
  const host = (globalThis as { crypto?: Partial<Crypto> }).crypto
  if (host === undefined || typeof host.getRandomValues !== 'function') {
    return unavailable(
      'no-getrandomvalues',
      '宿主没有 crypto.getRandomValues：无法生成 nonce / 盐，加密备份不可用（拒绝降级为明文）',
      iterations,
    )
  }
  const subtle = host.subtle
  if (
    subtle === undefined ||
    typeof subtle.importKey !== 'function' ||
    typeof subtle.deriveKey !== 'function' ||
    typeof subtle.encrypt !== 'function' ||
    typeof subtle.decrypt !== 'function'
  ) {
    return unavailable(
      'no-subtle',
      '宿主没有 WebCrypto subtle（WebView 79 及更旧的壳）：加密备份在此设备上不可用（拒绝降级为明文）',
      iterations,
    )
  }

  // ① CSPRNG：两次取样必须不同（防「确定性 getRandomValues」的 polyfill）。
  let nonce: Uint8Array
  let nonceAgain: Uint8Array
  try {
    nonce = randomBytes(BACKUP_NONCE_BYTES)
    nonceAgain = randomBytes(BACKUP_NONCE_BYTES)
  } catch (error) {
    return unavailable('no-getrandomvalues', `crypto.getRandomValues 抛错：${describeError(error)}`, iterations)
  }
  if (bytesEqual(nonce, nonceAgain)) {
    return unavailable(
      'selftest-mismatch',
      'crypto.getRandomValues 连续两次返回相同字节：宿主 CSPRNG 不可信（nonce 复用会摧毁 GCM 认证性）',
      iterations,
    )
  }

  // ② PBKDF2：真的派生一把 AES-256 密钥（不是 typeof 检查）。
  const aad = new TextEncoder().encode('jingluo.backup.crypto.selftest.aad')
  const gcm = (iv: Uint8Array): AesGcmParams => ({
    name: 'AES-GCM',
    iv: asBufferSource(iv),
    additionalData: asBufferSource(aad),
    tagLength: GCM_TAG_BITS,
  })
  let key: CryptoKey
  try {
    const material = new TextEncoder().encode('selftest-passphrase')
    const baseKey = await subtle.importKey('raw', asBufferSource(material), 'PBKDF2', false, ['deriveKey'])
    key = await subtle.deriveKey(
      { name: 'PBKDF2', salt: asBufferSource(PROBE_SALT), iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  } catch (error) {
    return unavailable('pbkdf2-unavailable', `PBKDF2-HMAC-SHA256 自检失败：${describeError(error)}`, iterations)
  }

  // ③ AES-256-GCM 往返（真的算一遍）。
  let sealed: Uint8Array
  try {
    sealed = new Uint8Array(await subtle.encrypt(gcm(nonce), key, asBufferSource(PROBE_PLAINTEXT)))
  } catch (error) {
    return unavailable('aes-gcm-unavailable', `AES-256-GCM 加密自检失败：${describeError(error)}`, iterations)
  }
  if (
    sealed.length !== PROBE_PLAINTEXT.length + PROBE_TAG_BYTES ||
    bytesEqual(sealed.subarray(0, PROBE_PLAINTEXT.length), PROBE_PLAINTEXT)
  ) {
    return unavailable(
      'selftest-mismatch',
      `AES-256-GCM 自检产出的密文形状不对（长度 ${sealed.length}，期望 ${PROBE_PLAINTEXT.length + PROBE_TAG_BYTES}）：` +
        '不是「加密后带 tag 的密文」，拒绝把它当成加密结果',
      iterations,
    )
  }
  let opened: Uint8Array
  try {
    opened = new Uint8Array(await subtle.decrypt(gcm(nonce), key, asBufferSource(sealed)))
  } catch (error) {
    return unavailable('aes-gcm-unavailable', `AES-256-GCM 解密自检失败：${describeError(error)}`, iterations)
  }
  if (!bytesEqual(opened, PROBE_PLAINTEXT)) {
    return unavailable(
      'selftest-mismatch',
      'AES-256-GCM 往返明文不一致：宿主的加解密实现有缺陷，拒绝用它保存用户数据',
      iterations,
    )
  }

  // ④ 认证性必须真的生效：篡改 1 个 bit ⇒ 必须解密失败。
  const tampered = sealed.slice()
  tampered[tampered.length - 1] ^= 0x01
  let tamperRejected = false
  try {
    await subtle.decrypt(gcm(nonce), key, asBufferSource(tampered))
  } catch {
    tamperRejected = true
  }
  if (!tamperRejected) {
    return unavailable(
      'selftest-mismatch',
      'AES-256-GCM 没有拒绝被篡改的密文：宿主缺认证性（等价于无认证加密），拒绝使用',
      iterations,
    )
  }

  return {
    available: true,
    algorithm: BACKUP_CIPHER_ALGO,
    kdf: BACKUP_KDF,
    probeIterations: iterations,
  }
}

/** 自检结果的进程内缓存（`null` = 还没探过）。 */
let cachedCapability: BackupCryptoCapability | null = null

/** 读缓存（诊断页/装配层想在启动时同步看一眼；没探过返回 `null`，**不**临时造一个乐观值）。 */
export const readCachedBackupCryptoCapability = (): BackupCryptoCapability | null => cachedCapability

/**
 * **重新探测并覆盖缓存**。启动时（装配完成后、第一次加密前）应调它：
 * 壳升级 / polyfill 注入 / 权限变化之后，上一次的结论不一定还成立。
 */
export const refreshBackupCryptoCapability = async (
  options: BackupCryptoProbeOptions = {},
): Promise<BackupCryptoCapability> => {
  cachedCapability = await probeBackupCryptoCapability(options)
  return cachedCapability
}

/** 清空缓存（下一次加密入口会重新自检）。等价于「忘了之前的结论」。 */
export const resetBackupCryptoCapabilityCache = (): void => {
  cachedCapability = null
}

/**
 * 所有加密入口的统一门：缓存为空就自检，`available:false` 就抛 `unavailable`。
 *
 * 注意这里**不会**因为「自检失败」去做任何补救（不换算法、不换参数、不退回明文）——
 * 自检失败说明这台机器上「加密」这件事本身不可信，唯一正确的动作是失败关闭并让 UI 告诉用户。
 */
const requireCapability = async (): Promise<BackupCryptoCapability> => {
  const probe = cachedCapability ?? (await refreshBackupCryptoCapability())
  if (!probe.available) {
    throw new BackupCryptoError(
      'unavailable',
      `本机不支持加密备份（${probe.reason ?? 'selftest-mismatch'}）：${probe.detail ?? '自检未通过'}；` +
        '拒绝降级为明文，也拒绝用不可信的 WebCrypto 结果',
    )
  }
  return probe
}

// ───────────────────────────────────────────────────────── 入参校验

const invalid = (detail: string): never => {
  throw new BackupCryptoError('invalid-input', detail)
}

export const assertKeyRef = (keyRef: BackupKeyRef): BackupKeyRef => {
  if (keyRef === null || typeof keyRef !== 'object') {
    return invalid('keyRef 必须是对象（密钥只能由装配层注入）')
  }
  if (!Number.isSafeInteger(keyRef.keyVersion) || keyRef.keyVersion < 0) {
    return invalid(`keyRef.keyVersion 必须是非负安全整数：${String(keyRef.keyVersion)}`)
  }
  if (typeof keyRef.passphrase !== 'string' || keyRef.passphrase === '') {
    return invalid('keyRef.passphrase 为空：密钥必须注入，本层不从设备绑定密钥硬推（§4.5）')
  }
  if (!(keyRef.salt instanceof Uint8Array) || keyRef.salt.length < 8) {
    return invalid('keyRef.salt 必须是至少 8 字节的 Uint8Array（PBKDF2 盐不可复用、不可为空）')
  }
  if (keyRef.kdfVersion !== undefined) {
    // 密钥引用自己声明了 KDF 版本就必须在登记表里：**不猜**、不回退默认版本。
    if (!Number.isSafeInteger(keyRef.kdfVersion) || keyRef.kdfVersion < 0) {
      return invalid(`keyRef.kdfVersion 必须是非负安全整数：${String(keyRef.kdfVersion)}`)
    }
    resolveBackupKdfParams(keyRef.kdfVersion)
  }
  return keyRef
}

export const assertIterations = (iterations: number, registered: BackupKdfRegistryEntry): number => {
  if (!Number.isSafeInteger(iterations) || iterations < 1) {
    return invalid(`PBKDF2 迭代次数不是正整数：${String(iterations)}`)
  }
  if (iterations < registered.minIterations || iterations > registered.maxIterations) {
    // 超出登记区间 ⇒ 参数不像本仓写出来的（或被手改过）⇒ 不认，而不是「按范围夹一下」。
    throw new BackupCryptoError(
      'unsupported-version',
      `PBKDF2 迭代次数 ${iterations} 超出 KDF 版本 ${registered.version} 的允许区间 ` +
        `[${registered.minIterations}, ${registered.maxIterations}]`,
    )
  }
  return iterations
}

export const assertNonce = (nonce: Uint8Array): Uint8Array => {
  if (!(nonce instanceof Uint8Array) || nonce.length !== BACKUP_NONCE_BYTES) {
    return invalid(`nonce 必须是 ${BACKUP_NONCE_BYTES} 字节的 Uint8Array`)
  }
  return nonce
}

/**
 * 取一个 nonce：**只从注入引擎的 CSPRNG**（`engine.randomBytes`）。
 *
 * 为什么必须是引擎而不是宿主 `globalThis.crypto`（真机现场，2026-11-30 emulator-5570 release 包）：
 * Hermes 没有 `globalThis.crypto`，`createNativeBackupCrypto` 只换了 engine、没换随机源，
 * 于是「引擎自检通过（原生 quick-crypto 可用）、点备份却抛
 * `backup crypto (unavailable): 宿主没有 crypto.getRandomValues`」。
 * 口令/盐那条已经改成注入 `engine.randomBytes`，nonce 必须同口径 —— 否则同一份备份里
 * 的随机性有两个来源。
 *
 * 这里**没有**「引擎没有 randomBytes 就退回宿主」的分支：降级分支会让「哪一份随机源在用」
 * 有两个答案，而且在 Hermes 上退回去就是个运行期 TypeError。引擎抛错 ⇒ `unavailable`（失败关闭），
 * 绝不换成弱随机、绝不换成明文。
 */
const nonceFromEngine = (engine: BackupCryptoEngine): Uint8Array => {
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(engine.randomBytes(BACKUP_NONCE_BYTES))
  } catch (error) {
    throw new BackupCryptoError(
      'unavailable',
      `引擎 ${engine.id} 的 randomBytes 抛错：无法生成 nonce（${describeError(error)}）；` +
        '拒绝用非 CSPRNG 的字节加密，也拒绝降级为明文',
    )
  }
  return assertNonce(bytes)
}

/**
 * AAD：把「算法 + 密钥版本 + KDF 版本（v2 起再加容器版本与 createdAt）」绑进 GCM 的附加认证数据。
 *
 * 作用：把 A 代备份的密文搬到 B 代、把旧密钥版本的文件挂到新版本名下、给容器头换个创建时间，
 * 都会在认证处失败。AAD 必须能在解密时**原样重建**，所以只放双方都有的公开字段，不放 salt。
 *
 * **v1 的 AAD 字符串永不改**（`'aes-256-gcm|kv=<n>|kdf=<n>'`）：已经写出去的备份是按它认证的，
 * 改一个字老备份就永久打不开。v2 加了 `cv=` 与 `created=`，与 v1 无法互相伪装。
 */
const backupAadOf = (input: {
  readonly containerVersion: number
  readonly kdfVersion: number
  readonly keyVersion: number
  readonly createdAt?: number
}): Uint8Array => {
  const kv = `kv=${input.keyVersion}`
  const kdf = `kdf=${input.kdfVersion}`
  if (input.containerVersion < 2) {
    return new TextEncoder().encode(`${BACKUP_CIPHER_ALGO}|${kv}|${kdf}`)
  }
  return new TextEncoder().encode(
    `${BACKUP_CIPHER_ALGO}|cv=${input.containerVersion}|${kv}|${kdf}|created=${String(input.createdAt)}`,
  )
}

// ───────────────────────────────────────────────────────── 端口实现

// ───────────────────────────────────────────────────────── 引擎（可替换的底层实现）

/**
 * 引擎持有的密钥句柄。WebCrypto 给的是不透明 `CryptoKey`，原生实现给的是 32 字节 KEK ——
 * 本层不认识它的形状，只把它原样从 `deriveAesKey` 交给 `seal` / `open`。
 */
export type BackupEngineKey = unknown

/**
 * 认证加密的**底层实现**。
 *
 * 为什么要有这一层（S02）：`BackupCryptoPort` 的调用方（备份适配器、可移植归档）不该关心
 * 「AES-GCM 到底由 WebCrypto 还是原生模块算」。把「封一个字节数组 / 开一个字节数组」抽成引擎后，
 * 换实现只换引擎，**格式层一个字节都不动**：容器头（`JBK1` / v2）、AAD 字符串、nonce 长度、
 * KDF 参数登记与逐项校验全部留在本文件。谁想「顺手」在引擎里换 AAD 或换 tag 长度，
 * 本文件的容器解析会当场解不开 —— 那正是我们希望的失败方式。
 *
 * 引擎必须自己保证：
 *   · `deriveAesKey` 失败就抛（**绝不**返回全零 / 截断的密钥）；
 *   · `seal` 返回「密文 || 16 字节 tag」（与 WebCrypto 的 AES-GCM 输出同一布局）；
 *   · `open` 在认证失败时抛错（绝不返回任何明文片段）。
 */
export type BackupCryptoEngine = {
  /** 引擎标识（进日志/诊断；不落进容器，容器头只认 `algo` / 版本号）。 */
  readonly id: string
  /**
   * 可用性自检。**真实自检**（往返 + 篡改被拒 + 随机性），不是属性存在性检查；
   * 不通过就抛 `BackupCryptoError('unavailable')`。
   */
  ensureAvailable(): Promise<void>
  /** nonce 的唯一来源（CSPRNG）。 */
  randomBytes(length: number): Uint8Array
  deriveAesKey(
    passphrase: string,
    salt: Uint8Array,
    params: BackupKdfParams,
    usage: 'encrypt' | 'decrypt',
  ): Promise<BackupEngineKey>
  /** AES-256-GCM 封包：返回 `密文 || tag`。 */
  seal(key: BackupEngineKey, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array>
  /** AES-256-GCM 开包；认证失败抛错。 */
  open(key: BackupEngineKey, nonce: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array>
}

/** WebCrypto 引擎的标识（默认引擎）。 */
export const WEB_CRYPTO_ENGINE_ID = 'webcrypto'

/**
 * 默认引擎：宿主 WebCrypto（`crypto.subtle`）。
 *
 * 行为与引入引擎抽象之前**逐字相同**：`ensureAvailable` 就是原来的
 * 「`requireSubtle()` + `requireCapability()`」，所以「宿主没有 subtle ⇒ 抛 unavailable，
 * 绝不降级明文」那条口径没有变；`randomBytes` 仍然只来自 `crypto.getRandomValues`。
 */
export const createWebCryptoEngine = (): BackupCryptoEngine => ({
  id: WEB_CRYPTO_ENGINE_ID,
  ensureAvailable: async () => {
    requireSubtle()
    await requireCapability()
  },
  randomBytes: (length) => randomBytes(length),
  deriveAesKey: async (passphrase, salt, params, usage) => {
    const subtle = requireSubtle()
    // 口令 NFKC 归一后 UTF-8 编码：同一句口令在不同输入法 / 组合字符下必须派生出同一把 KEK。
    const material = new TextEncoder().encode(passphrase.normalize('NFKC'))
    const baseKey = await subtle.importKey('raw', asBufferSource(material), 'PBKDF2', false, ['deriveKey'])
    return subtle.deriveKey(
      { name: 'PBKDF2', salt: asBufferSource(salt), iterations: params.iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    )
  },
  seal: async (key, nonce, aad, plaintext) =>
    new Uint8Array(
      await requireSubtle().encrypt(
        {
          name: 'AES-GCM',
          iv: asBufferSource(nonce),
          additionalData: asBufferSource(aad),
          tagLength: GCM_TAG_BITS,
        },
        key as CryptoKey,
        asBufferSource(plaintext),
      ),
    ),
  open: async (key, nonce, aad, ciphertext) =>
    new Uint8Array(
      await requireSubtle().decrypt(
        {
          name: 'AES-GCM',
          iv: asBufferSource(nonce),
          additionalData: asBufferSource(aad),
          tagLength: GCM_TAG_BITS,
        },
        key as CryptoKey,
        asBufferSource(ciphertext),
      ),
    ),
})

export type BackupCryptoOptions = {
  /** KDF 登记版本，缺省 {@link DEFAULT_BACKUP_KDF_VERSION}。 */
  readonly kdfVersion?: number
  /**
   * 覆盖该版本的默认迭代次数（仍受登记区间的上下限约束）。
   * 生产装配不要传这个字段 —— 它存在只是为了单测能在几十毫秒内跑完 PBKDF2。
   */
  readonly iterations?: number
  /**
   * 容器头的 `createdAt` 时钟。缺省 `Date.now`。生产不要传；单测注入固定值才能钉住容器字节。
   * 本文件不自己读时钟的理由没变：时间只作为**容器头的元数据**，不参与密钥派生。
   */
  readonly now?: () => number
  /**
   * 写入用容器版本，缺省 {@link BACKUP_CIPHER_CONTAINER_VERSION}（2）。
   * **只给向后兼容用例用**：传 1 会写 v1 头（无 createdAt、AAD 用 v1 口径），
   * 生产装配不要传 —— 新备份必须带 createdAt，否则「容器头逐项校验」这一项就落了空。
   */
  readonly containerVersion?: 1 | 2
  /**
   * 底层加密引擎。缺省 = 宿主 WebCrypto（{@link createWebCryptoEngine}）。
   *
   * 原生适配器（`crypto/native/**`）传自己的引擎进来，**格式与校验仍走本文件**；
   * 传 `engine` 时本文件不再要求宿主有 `crypto.subtle`（可用性由引擎自检负责）。
   */
  readonly engine?: BackupCryptoEngine
}

/** 容器头里的 createdAt 必须是「能当时间用的安全整数」（不猜、不截断、不用 NaN 顶上）。 */
export const assertCreatedAt = (createdAt: unknown): number => {
  const max = 8.64e15
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > max) {
    throw new BackupCryptoError('invalid-input', `容器头 createdAt 不是合法时间戳：${String(createdAt)}`)
  }
  return createdAt
}

/** 只认登记过写入口径的容器版本；未登记的直接抛（不按「最新的那个」猜）。 */
export const assertContainerVersion = (version: unknown): number => {
  if (version === 1 || version === 2) {
    return version
  }
  throw new BackupCryptoError('unsupported-version', `未登记的容器版本：${String(version)}（不猜口径）`)
}

/**
 * 造一个认证加密端口。
 *
 * 使用方（`private-dir-adapter.ts`）只依赖 {@link BackupCryptoPort} 接口：换算法 = 新增一个端口实现，
 * 不动适配器与 manifest 结构（`algo` / `kdf.version` 已经在头部登记）。
 */
export const createBackupCrypto = (options: BackupCryptoOptions = {}): BackupCryptoPort => {
  const kdfVersion = options.kdfVersion ?? DEFAULT_BACKUP_KDF_VERSION
  const registered = resolveBackupKdfParams(kdfVersion)
  const iterations = assertIterations(options.iterations ?? registered.iterations, registered)
  const kdf: BackupKdfParams = Object.freeze({ kdf: BACKUP_KDF, iterations, version: kdfVersion })
  const containerVersion = assertContainerVersion(options.containerVersion ?? BACKUP_CIPHER_CONTAINER_VERSION)
  const now = options.now ?? (() => Date.now())
  /** 底层实现：缺省 WebCrypto；原生适配器换掉它，格式层不变。 */
  const engine = options.engine ?? createWebCryptoEngine()

  const encrypt = async (
    plainBytes: Uint8Array,
    keyRef: BackupKeyRef,
  ): Promise<BackupEncryptResult> => {
    if (!(plainBytes instanceof Uint8Array)) {
      return invalid('plainBytes 必须是 Uint8Array')
    }
    const key = assertKeyRef(keyRef)
    // 先做廉价的存在性检查（引擎连底层实现都没有时立刻失败），再做真实自检（缓存）。
    await engine.ensureAvailable()
    const createdAt = containerVersion >= 2 ? assertCreatedAt(now()) : undefined
    // 每次加密一个新 nonce：**唯一的随机性来源**，不缓存、不计数器、不可预测。
    // 取自**注入引擎**的 CSPRNG（与口令/盐同一口径）；不再直读宿主 `crypto.getRandomValues`。
    const nonce = nonceFromEngine(engine)
    const aes = await engine.deriveAesKey(key.passphrase, key.salt, kdf, 'encrypt')
    const cipherBytes = await engine.seal(
      aes,
      nonce,
      backupAadOf({ containerVersion, kdfVersion: kdf.version, keyVersion: key.keyVersion, createdAt }),
      plainBytes,
    )
    if (!(cipherBytes instanceof Uint8Array) || cipherBytes.length !== plainBytes.length + BACKUP_GCM_TAG_BYTES) {
      // 引擎给回来的东西不是「密文 || 16 字节 tag」⇒ 不许把它当密文写进备份。
      throw new BackupCryptoError(
        'unavailable',
        `引擎产出的密文形状不对（长度 ${cipherBytes instanceof Uint8Array ? cipherBytes.length : -1}，` +
          `期望 ${plainBytes.length + BACKUP_GCM_TAG_BYTES}）：拒绝把它当成加密结果`,
      )
    }
    return { cipherBytes, nonce, algo: BACKUP_CIPHER_ALGO, keyVersion: key.keyVersion, kdf, containerVersion, createdAt }
  }

  const decrypt = async (cipher: BackupDecryptInput, keyRef: BackupKeyRef): Promise<Uint8Array> => {
    if (cipher === null || typeof cipher !== 'object') {
      return invalid('cipher 必须是对象')
    }
    if (cipher.algo !== BACKUP_CIPHER_ALGO) {
      throw new BackupCryptoError('unsupported-version', `不支持的加密算法 ${String(cipher.algo)}`)
    }
    const key = assertKeyRef(keyRef)
    if (!Number.isSafeInteger(cipher.keyVersion) || cipher.keyVersion < 0) {
      return invalid(`密文头 keyVersion 不合法：${String(cipher.keyVersion)}`)
    }
    if (cipher.keyVersion !== key.keyVersion) {
      // 错密钥版本与错口令共用同一类错误与文案：不做密钥预言机。
      throw new BackupCryptoError('auth-failed', '解密失败：密钥版本不符或口令错误')
    }
    if (!(cipher.cipherBytes instanceof Uint8Array) || cipher.cipherBytes.length === 0) {
      return invalid('cipherBytes 必须是非空 Uint8Array')
    }
    const nonce = assertNonce(cipher.nonce)
    // 容器版本：显式给了就按它校验；没给就按「有没有 createdAt」推断（都没有 ⇒ 历史 v1 口径）。
    const resolvedContainerVersion = assertContainerVersion(
      cipher.containerVersion ?? (cipher.createdAt === undefined ? 1 : BACKUP_CIPHER_CONTAINER_VERSION),
    )
    // createdAt 只有在 v2 口径里才有意义；有就必须合法（它进 AAD，篡改会在认证处失败）。
    const createdAt =
      cipher.createdAt === undefined ? undefined : assertCreatedAt(cipher.createdAt)
    if (resolvedContainerVersion >= 2 && createdAt === undefined) {
      return invalid(`容器版本 ${resolvedContainerVersion} 必须带 createdAt（缺了就是头被削过）`)
    }
    // 按**记录在密文头里的版本**选 KDF 参数；未知版本抛 unsupported-version（不猜、不夹）。
    const registered = resolveBackupKdfParams(cipher.kdf?.version ?? Number.NaN)
    const iterations = assertIterations(cipher.kdf.iterations, registered)
    const params: BackupKdfParams = { kdf: BACKUP_KDF, iterations, version: registered.version }

    await engine.ensureAvailable()
    const aes = await engine.deriveAesKey(key.passphrase, key.salt, params, 'decrypt')
    try {
      const plain = await engine.open(
        aes,
        nonce,
        backupAadOf({
          containerVersion: resolvedContainerVersion,
          kdfVersion: params.version,
          keyVersion: key.keyVersion,
          createdAt,
        }),
        cipher.cipherBytes,
      )
      if (!(plain instanceof Uint8Array)) {
        // 引擎没给明文字节：结果不可信，按认证失败处理（不回退、不重试别的实现）。
        throw new BackupCryptoError('auth-failed', '认证失败：引擎没有返回明文字节（已失败关闭）')
      }
      return new Uint8Array(plain)
    } catch {
      // 篡改 1 个字节 / 错口令 / AAD 不符都会被 GCM tag 挡住，且**不返回任何明文片段**。
      throw new BackupCryptoError('auth-failed', '认证失败：密文被篡改，或密钥错误（已失败关闭）')
    }
  }

  const openStreamEncryptor = async (
    keyRef: BackupKeyRef,
    streamOptions?: { readonly chunkPlaintextBytes?: number },
  ): Promise<BackupStreamEncryptor> => {
    const key = assertKeyRef(keyRef)
    const chunkPlaintextBytes = assertStreamChunkBytes(
      streamOptions?.chunkPlaintextBytes ?? DEFAULT_BACKUP_STREAM_CHUNK_BYTES,
    )
    await engine.ensureAvailable()
    const createdAt = assertCreatedAt(now())
    const baseNonce = nonceFromEngine(engine)
    const aes = await engine.deriveAesKey(key.passphrase, key.salt, kdf, 'encrypt')
    const header = serializeBackupStreamHeader({
      algo: BACKUP_CIPHER_ALGO,
      keyVersion: key.keyVersion,
      kdf,
      containerVersion: BACKUP_STREAM_CONTAINER_VERSION,
      createdAt,
      baseNonce,
      chunkPlaintextBytes,
    })
    let chunkIndex = 0
    let finished = false

    return {
      header,
      chunkPlaintextBytes,
      createdAt,
      async sealChunk(plaintext: Uint8Array, isFinal: boolean): Promise<Uint8Array> {
        if (finished) {
          return invalid('流式加密器已结束，不能再封入更多分块')
        }
        if (!(plaintext instanceof Uint8Array)) {
          return invalid('plaintext 必须是 Uint8Array')
        }
        if (plaintext.length > chunkPlaintextBytes) {
          return invalid(`分块明文 ${plaintext.length} 超过声明上限 ${chunkPlaintextBytes}`)
        }
        if (!isFinal && plaintext.length === 0) {
          return invalid('非终结分块不能为空')
        }
        if (chunkIndex > MAX_STREAM_CHUNK_INDEX) {
          return invalid('分块序号超过 uint32 上限')
        }
        const nonce = deriveStreamChunkNonce(baseNonce, chunkIndex)
        const aad = backupStreamChunkAadOf({
          keyVersion: key.keyVersion,
          kdfVersion: kdf.version,
          iterations: kdf.iterations,
          createdAt,
          chunkPlaintextBytes,
          chunkIndex,
          isFinal,
          plainLength: plaintext.length,
        })
        const sealed = await engine.seal(aes, nonce, aad, plaintext)
        if (!(sealed instanceof Uint8Array) || sealed.length !== plaintext.length + BACKUP_GCM_TAG_BYTES) {
          throw new BackupCryptoError(
            'unavailable',
            `引擎产出的流式分块密文形状不对（长度 ${sealed instanceof Uint8Array ? sealed.length : -1}，` +
              `期望 ${plaintext.length + BACKUP_GCM_TAG_BYTES}）`,
          )
        }
        const frame = new Uint8Array(BACKUP_STREAM_FRAME_HEADER_BYTES + sealed.length)
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
        view.setUint32(0, plaintext.length)
        view.setUint8(4, isFinal ? 1 : 0)
        frame.set(sealed, BACKUP_STREAM_FRAME_HEADER_BYTES)
        chunkIndex += 1
        if (isFinal) {
          finished = true
        }
        return frame
      },
    }
  }

  const openStreamDecryptor = async (
    header: BackupStreamHeader,
    keyRef: BackupKeyRef,
  ): Promise<BackupStreamDecryptor> => {
    if (header === null || typeof header !== 'object') {
      return invalid('流式容器头必须是对象')
    }
    if (header.containerVersion !== BACKUP_STREAM_CONTAINER_VERSION) {
      throw new BackupCryptoError('unsupported-version', `不支持的流式容器版本：${String(header.containerVersion)}`)
    }
    if (header.algo !== BACKUP_CIPHER_ALGO) {
      throw new BackupCryptoError('unsupported-version', `不支持的加密算法 ${String(header.algo)}`)
    }
    const key = assertKeyRef(keyRef)
    if (!Number.isSafeInteger(header.keyVersion) || header.keyVersion < 0) {
      return invalid(`流式容器头 keyVersion 不合法：${String(header.keyVersion)}`)
    }
    if (header.keyVersion !== key.keyVersion) {
      throw new BackupCryptoError('auth-failed', '解密失败：密钥版本不符或口令错误')
    }
    const baseNonce = assertNonce(header.baseNonce)
    const createdAt = assertCreatedAt(header.createdAt)
    const chunkPlaintextBytes = assertStreamChunkBytes(header.chunkPlaintextBytes)
    const registered = resolveBackupKdfParams(header.kdf?.version ?? Number.NaN)
    const iterations = assertIterations(header.kdf.iterations, registered)
    const params: BackupKdfParams = { kdf: BACKUP_KDF, iterations, version: registered.version }

    await engine.ensureAvailable()
    const aes = await engine.deriveAesKey(key.passphrase, key.salt, params, 'decrypt')
    let chunkIndex = 0
    let finished = false
    const normalizedHeader: BackupStreamHeader = Object.freeze({
      algo: BACKUP_CIPHER_ALGO,
      keyVersion: header.keyVersion,
      kdf: params,
      containerVersion: BACKUP_STREAM_CONTAINER_VERSION,
      createdAt,
      baseNonce: baseNonce.slice(),
      chunkPlaintextBytes,
    })

    return {
      header: normalizedHeader,
      get finished() {
        return finished
      },
      async openFrame(frameHeader: Uint8Array, cipherAndTag: Uint8Array) {
        if (finished) {
          throw new BackupCryptoError('auth-failed', '流式容器终结块后存在尾随字节（已失败关闭）')
        }
        if (!(frameHeader instanceof Uint8Array) || frameHeader.length !== BACKUP_STREAM_FRAME_HEADER_BYTES) {
          throw new BackupCryptoError('auth-failed', '流式分块帧头长度不合法')
        }
        if (chunkIndex > MAX_STREAM_CHUNK_INDEX) {
          throw new BackupCryptoError('auth-failed', '流式分块序号越界')
        }
        const view = new DataView(frameHeader.buffer, frameHeader.byteOffset, frameHeader.byteLength)
        const plainLength = view.getUint32(0)
        const flags = view.getUint8(4)
        if (flags !== 0 && flags !== 1) {
          throw new BackupCryptoError('auth-failed', `流式分块标志位非法：${flags}`)
        }
        const isFinal = flags === 1
        if (plainLength > chunkPlaintextBytes || (!isFinal && plainLength === 0)) {
          throw new BackupCryptoError('auth-failed', `流式分块声明长度非法：${plainLength}`)
        }
        if (!(cipherAndTag instanceof Uint8Array) || cipherAndTag.length !== plainLength + BACKUP_GCM_TAG_BYTES) {
          throw new BackupCryptoError('auth-failed', '流式分块密文被截断或长度不符')
        }
        const nonce = deriveStreamChunkNonce(baseNonce, chunkIndex)
        const aad = backupStreamChunkAadOf({
          keyVersion: key.keyVersion,
          kdfVersion: params.version,
          iterations: params.iterations,
          createdAt,
          chunkPlaintextBytes,
          chunkIndex,
          isFinal,
          plainLength,
        })
        try {
          const plain = await engine.open(aes, nonce, aad, cipherAndTag)
          if (!(plain instanceof Uint8Array) || plain.length !== plainLength) {
            throw new BackupCryptoError('auth-failed', '流式分块解密长度不符（已失败关闭）')
          }
          chunkIndex += 1
          if (isFinal) {
            finished = true
          }
          return { plaintext: new Uint8Array(plain), isFinal }
        } catch {
          throw new BackupCryptoError('auth-failed', '认证失败：流式密文分块被篡改、重排或密钥错误（已失败关闭）')
        }
      },
    }
  }

  return { kdf, encrypt, decrypt, openStreamEncryptor, openStreamDecryptor }
}

// ───────────────────────────────────────────────────────── 密文容器（落盘形态）

/**
 * 文件里存的不是「裸密文」，而是一个自描述容器。**两代头都能读**：v1 是已经写出去的备份，
 * 只能继续解开（改了它 = 历史备份永久打不开）；v2 起多记一个 `createdAt`，供「容器头逐项校验」。
 *
 * v1 头（28 字节，历久不变）：
 *
 * ```
 * 偏移  长度  内容
 * 0     4     魔数 'JBK1'
 * 4     1     容器版本（1）
 * 5     1     算法码（1 = aes-256-gcm）
 * 6     4     keyVersion（uint32 BE，密钥轮换的轴）
 * 10    2     KDF 版本（uint16 BE）
 * 12    4     迭代次数（uint32 BE —— 与版本成对登记；**必须随密文走**，否则清单本身解不开：
 *             「按版本查表」只能拿到默认值，而写出时可能是该版本区间内的其它值）
 * 16    12    nonce
 * 28    ..    AES-256-GCM 密文（末 16 字节是 tag）
 * ```
 *
 * v2 头（36 字节，当前写入口径）：v1 的 16..28 之前插进一个 float64 的 `createdAt`
 *
 * ```
 * 0  4  'JBK1'   4  1  容器版本=2   5  1  算法码   6  4  keyVersion
 * 10 2  KDF 版本  12 4  迭代次数      16 8  createdAt（float64 BE，ms since epoch）
 * 24 12 nonce     36 .. 密文（末 16 字节是 tag）
 * ```
 *
 * 为什么 nonce 要进容器：解密方拿到的只有文件字节，nonce 必须随之走；它被 GCM tag 覆盖
 * （tag 依赖 IV 派生的 J0），改 nonce 等于认证失败，所以不需要额外的完整性保护。
 * `algo` / `keyVersion` / `kdf.version`（v2 起再加 `containerVersion` / `createdAt`）进 AAD，
 * 因此「换算法码」「换版本号」「改创建时间」同样过不了认证。
 *
 * 解密侧对头的处理一律「逐项校验、未知即拒」：容器版本、算法码、keyVersion、KDF 版本、
 * 迭代次数、createdAt 六项各自有独立判定，**没有一个走「取默认值」的兜底**。
 */
const CONTAINER_MAGIC = [0x4a, 0x42, 0x4b, 0x31] as const // 'JBK1'
/** 当前写入口径。读到 1 仍然能解（历史备份），读到 3+ 一律 unsupported-version。 */
export const BACKUP_CIPHER_CONTAINER_VERSION = 2
const ALGO_CODE: Readonly<Record<string, number>> = Object.freeze({ [BACKUP_CIPHER_ALGO]: 1 })
const ALGO_BY_CODE: Readonly<Record<number, string>> = Object.freeze({ 1: BACKUP_CIPHER_ALGO })
/** 各代容器的头长与 nonce 偏移：只登记已实现的版本，没登记的版本不猜布局。 */
const CONTAINER_LAYOUT: Readonly<Record<number, { readonly headerBytes: number; readonly nonceOffset: number }>> =
  Object.freeze({
    1: Object.freeze({ headerBytes: 28, nonceOffset: 16 }),
    2: Object.freeze({ headerBytes: 36, nonceOffset: 24 }),
  })
/** GCM tag 16 字节：短于这个长度的「密文」必然是被截断的。 */
const GCM_TAG_BYTES = 16

/** 这段字节是不是本仓的密文容器（明文历史备份的 ZIP 以 'PK' 开头，不会误判）。 */
export const isBackupCipherContainer = (bytes: Uint8Array): boolean =>
  bytes instanceof Uint8Array &&
  bytes.length >= CONTAINER_MAGIC.length &&
  CONTAINER_MAGIC.every((code, index) => bytes[index] === code)

/**
 * `encrypt` 的产出 → 落盘字节。
 *
 * 容器版本取自产出本身（`encrypt` 知道自己是按哪一代口径算的 AAD）；手工拼出来的产出没有
 * `createdAt` ⇒ 按 v1 头写（与 v1 的 AAD 一致），这是给向后兼容用例留的口子，不是生产路径。
 */
export const serializeBackupCipherText = (cipher: BackupEncryptResult): Uint8Array => {
  const algoCode = ALGO_CODE[cipher.algo]
  if (algoCode === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法 ${String(cipher.algo)}，无法写容器头`)
  }
  const containerVersion = assertContainerVersion(
    cipher.containerVersion ?? (cipher.createdAt === undefined ? 1 : BACKUP_CIPHER_CONTAINER_VERSION),
  )
  const layout = CONTAINER_LAYOUT[containerVersion]
  const createdAt = containerVersion >= 2 ? assertCreatedAt(cipher.createdAt) : undefined
  const nonce = assertNonce(cipher.nonce)
  const out = new Uint8Array(layout.headerBytes + cipher.cipherBytes.length)
  out.set(CONTAINER_MAGIC, 0)
  const view = new DataView(out.buffer)
  view.setUint8(4, containerVersion)
  view.setUint8(5, algoCode)
  view.setUint32(6, cipher.keyVersion)
  view.setUint16(10, cipher.kdf.version)
  view.setUint32(12, cipher.kdf.iterations)
  if (createdAt !== undefined) {
    view.setFloat64(16, createdAt)
  }
  out.set(nonce, layout.nonceOffset)
  out.set(cipher.cipherBytes, layout.headerBytes)
  return out
}

/** 落盘字节 → `decrypt` 的入参。未知容器/算法/KDF 版本一律抛，不猜。 */
export const parseBackupCipherText = (bytes: Uint8Array): BackupDecryptInput => {
  if (!(bytes instanceof Uint8Array)) {
    return invalid('容器必须是 Uint8Array')
  }
  if (!isBackupCipherContainer(bytes)) {
    return invalid('不是 JBK 密文容器（明文历史格式请走向后兼容分支）')
  }
  if (bytes.length < CONTAINER_MAGIC.length + 1) {
    return invalid(`密文容器被截断：${bytes.length} 字节`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // ① 容器版本：只认登记过布局的 1 / 2；其它一律拒（包括「比我知道的更新」——不猜）。
  const containerVersion = assertContainerVersion(view.getUint8(4))
  const layout = CONTAINER_LAYOUT[containerVersion]
  if (bytes.length < layout.headerBytes + GCM_TAG_BYTES) {
    return invalid(`密文容器被截断：${bytes.length} 字节（v${containerVersion} 头需 ${layout.headerBytes} 字节）`)
  }
  // ② 算法码。
  const algo = ALGO_BY_CODE[view.getUint8(5)]
  if (algo === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法码 ${view.getUint8(5)}`)
  }
  // ③ keyVersion / ④ KDF 版本 / ⑤ 迭代次数：逐项校验，不取默认值。
  const keyVersion = view.getUint32(6)
  const kdfVersion = view.getUint16(10)
  const registered = resolveBackupKdfParams(kdfVersion)
  // 迭代次数必须落在该版本的登记区间内：低于下限就是把暴力破解成本人为调低，一律不认。
  const iterations = assertIterations(view.getUint32(12), registered)
  // ⑥ createdAt（v2 起）：必须是个能当时间用的整数，且它进了 AAD（改它 = 认证失败）。
  const createdAt = containerVersion >= 2 ? assertCreatedAt(view.getFloat64(16)) : undefined
  return {
    cipherBytes: bytes.slice(layout.headerBytes),
    nonce: bytes.slice(layout.nonceOffset, layout.nonceOffset + BACKUP_NONCE_BYTES),
    algo,
    keyVersion,
    containerVersion,
    createdAt,
    kdf: { kdf: BACKUP_KDF, iterations, version: registered.version },
  }
}

// ───────────────────────────────────────────────────────── JBK1 v3 流式分块容器

/** 分块流式容器版本（与单块 v1/v2 共用 'JBK1' 魔数，靠版本字节 3 区分）。 */
export const BACKUP_STREAM_CONTAINER_VERSION = 3 as const
/** v3 头固定 40 字节：v2 头(36) + chunkPlaintextBytes(uint32 BE, 4)。 */
export const BACKUP_STREAM_HEADER_BYTES = 40
/** 每帧头 5 字节：plainLength(uint32 BE, 4) + flags(uint8, 0=继续 / 1=终结)。 */
export const BACKUP_STREAM_FRAME_HEADER_BYTES = 5
/** 默认分块明文上限：256 KiB（压缩、加密、读回均稳定在亚 MB 级工作集）。 */
export const DEFAULT_BACKUP_STREAM_CHUNK_BYTES = 256 * 1024
export const BACKUP_STREAM_MIN_CHUNK_BYTES = 4 * 1024
export const BACKUP_STREAM_MAX_CHUNK_BYTES = 4 * 1024 * 1024
const MAX_STREAM_CHUNK_INDEX = 0xffff_ffff

const assertStreamChunkBytes = (value: unknown): number => {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < BACKUP_STREAM_MIN_CHUNK_BYTES ||
    value > BACKUP_STREAM_MAX_CHUNK_BYTES
  ) {
    throw new BackupCryptoError(
      'invalid-input',
      `流式分块大小 ${String(value)} 超出允许范围 [${BACKUP_STREAM_MIN_CHUNK_BYTES}, ${BACKUP_STREAM_MAX_CHUNK_BYTES}]`,
    )
  }
  return value
}

/** 每块独立 96-bit nonce：`baseNonce XOR uint32_be(chunkIndex)`（单容器覆盖 >1000 TiB 不复现）。 */
const deriveStreamChunkNonce = (baseNonce: Uint8Array, chunkIndex: number): Uint8Array => {
  const out = baseNonce.slice()
  out[8] = (out[8]! ^ ((chunkIndex >>> 24) & 0xff)) & 0xff
  out[9] = (out[9]! ^ ((chunkIndex >>> 16) & 0xff)) & 0xff
  out[10] = (out[10]! ^ ((chunkIndex >>> 8) & 0xff)) & 0xff
  out[11] = (out[11]! ^ (chunkIndex & 0xff)) & 0xff
  return out
}

const backupStreamChunkAadOf = (input: {
  readonly keyVersion: number
  readonly kdfVersion: number
  readonly iterations: number
  readonly createdAt: number
  readonly chunkPlaintextBytes: number
  readonly chunkIndex: number
  readonly isFinal: boolean
  readonly plainLength: number
}): Uint8Array =>
  new TextEncoder().encode(
    `${BACKUP_CIPHER_ALGO}|cv=${BACKUP_STREAM_CONTAINER_VERSION}|kv=${input.keyVersion}|kdf=${input.kdfVersion}` +
      `|iter=${input.iterations}|created=${String(input.createdAt)}|cs=${input.chunkPlaintextBytes}` +
      `|ci=${input.chunkIndex}|fin=${input.isFinal ? 1 : 0}|len=${input.plainLength}`,
  )

/** 判断前缀字节是否为 JBK1 v3 流式分块密文容器。 */
export const isBackupStreamContainer = (bytes: Uint8Array): boolean =>
  isBackupCipherContainer(bytes) &&
  bytes.length >= CONTAINER_MAGIC.length + 1 &&
  bytes[4] === BACKUP_STREAM_CONTAINER_VERSION

export const serializeBackupStreamHeader = (header: BackupStreamHeader): Uint8Array => {
  const algoCode = ALGO_CODE[header.algo]
  if (algoCode === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法 ${String(header.algo)}，无法写流式容器头`)
  }
  const createdAt = assertCreatedAt(header.createdAt)
  const baseNonce = assertNonce(header.baseNonce)
  const chunkPlaintextBytes = assertStreamChunkBytes(header.chunkPlaintextBytes)
  const out = new Uint8Array(BACKUP_STREAM_HEADER_BYTES)
  out.set(CONTAINER_MAGIC, 0)
  const view = new DataView(out.buffer)
  view.setUint8(4, BACKUP_STREAM_CONTAINER_VERSION)
  view.setUint8(5, algoCode)
  view.setUint32(6, header.keyVersion)
  view.setUint16(10, header.kdf.version)
  view.setUint32(12, header.kdf.iterations)
  view.setFloat64(16, createdAt)
  out.set(baseNonce, 24)
  view.setUint32(36, chunkPlaintextBytes)
  return out
}

/** 解析 40 字节 JBK1 v3 流式容器头；任何字段非法/版本不认立即抛错。 */
export const parseBackupStreamHeader = (bytes: Uint8Array): BackupStreamHeader => {
  if (!(bytes instanceof Uint8Array)) {
    return invalid('流式容器头必须是 Uint8Array')
  }
  if (!isBackupCipherContainer(bytes)) {
    return invalid('不是 JBK 密文容器')
  }
  if (bytes.length < BACKUP_STREAM_HEADER_BYTES) {
    return invalid(`流式密文容器头被截断：${bytes.length} 字节（需 ${BACKUP_STREAM_HEADER_BYTES} 字节）`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint8(4)
  if (version !== BACKUP_STREAM_CONTAINER_VERSION) {
    throw new BackupCryptoError('unsupported-version', `流式容器版本不匹配：${version}`)
  }
  const algo = ALGO_BY_CODE[view.getUint8(5)]
  if (algo === undefined) {
    throw new BackupCryptoError('unsupported-version', `未知算法码 ${view.getUint8(5)}`)
  }
  const keyVersion = view.getUint32(6)
  const kdfVersion = view.getUint16(10)
  const registered = resolveBackupKdfParams(kdfVersion)
  const iterations = assertIterations(view.getUint32(12), registered)
  const createdAt = assertCreatedAt(view.getFloat64(16))
  const baseNonce = bytes.slice(24, 24 + BACKUP_NONCE_BYTES)
  const chunkPlaintextBytes = assertStreamChunkBytes(view.getUint32(36))
  return {
    algo,
    keyVersion,
    kdf: { kdf: BACKUP_KDF, iterations, version: registered.version },
    containerVersion: BACKUP_STREAM_CONTAINER_VERSION,
    createdAt,
    baseNonce,
    chunkPlaintextBytes,
  }
}
