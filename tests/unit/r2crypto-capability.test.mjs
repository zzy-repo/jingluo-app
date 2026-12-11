// [layer: unit | 依赖: 无（纯 Node：WebCrypto + 内存存储端口；不连网络 / IndexedDB） | 耗时: <3s]
//
// 第二轮审查 P0-04：**加密能力必须显式探测（真实自检），不可用就失败关闭**，密钥引用必须带版本、
// 坏了不许重建。钉住七件必须成立的事：
//
//   §1 正常宿主：`probeBackupCryptoCapability()` 返回 available:true，且往返自检真的跑通（本地加解密一致）；
//   §2 移除 `subtle` → available:false / reason='no-subtle'，**所有加密入口抛 unavailable**（不返回明文）；
//   §3 缺 `getRandomValues` → 'no-getrandomvalues'，同样失败关闭；
//   §4 自检结果不一致（AES-GCM 返回错明文 / 返回明文冒充密文 / 不拒篡改）→ 'selftest-mismatch'；
//   §5 未知 keyVersion / kdfVersion / 容器版本 → 失败关闭（不猜参数、不回退默认值）；
//   §6 密钥记录损坏 / 读失败 → 拒绝，**且绝不重建**（写入次数必须为 0）；
//   §7 同一明文两次加密：nonce 与密文都不同（nonce 只来自 CSPRNG）。
//
// 额外钉住：容器头逐项记录 createdAt / keyVersion / kdfVersion 并在解密时校验；v1 头（历史备份）仍可解。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/r2crypto-capability.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const {
  BACKUP_CIPHER_ALGO,
  BACKUP_KDF_VERSIONS,
  probeBackupCryptoCapability,
  refreshBackupCryptoCapability,
  readCachedBackupCryptoCapability,
  resetBackupCryptoCapabilityCache,
  createBackupCrypto,
  isBackupCipherContainer,
  parseBackupCipherText,
  serializeBackupCipherText,
} = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')

const keyStore = await loadTsModule('packages/infrastructure/src/backup/key-store.ts')
const { BACKUP_KEY_RECORD_VERSION } = keyStore

const T0 = 1_760_000_000_000
/** 测试用迭代次数：取登记区间下限，生产默认仍是 600k（只为让用例几秒内跑完）。 */
const TEST_ITERATIONS = BACKUP_KDF_VERSIONS[1].minIterations
const utf8 = (text) => new TextEncoder().encode(text)
const bytesEqual = (a, b) => a.length === b.length && a.every((value, index) => value === b[index])
const SALT = Uint8Array.from({ length: 16 }, (_, index) => (index * 37 + 11) & 0xff)
const keyRef = (overrides = {}) => ({
  keyVersion: 1,
  passphrase: 'correct horse battery staple',
  salt: SALT,
  ...overrides,
})
const newCrypto = (options = {}) =>
  createBackupCrypto({ iterations: TEST_ITERATIONS, now: () => T0, ...options })

const REAL = globalThis.crypto

/** 换掉进程里的 `crypto`（模拟宿主能力缺失 / 实现有缺陷），返回还原函数。 */
const withCrypto = (value) => {
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true })
  return () => {
    Object.defineProperty(globalThis, 'crypto', { value: REAL, configurable: true, writable: true })
  }
}

/** 用真的 `getRandomValues` + 可打补丁的 `subtle`（其余方法转发给真实现）。 */
const withSubtle = (overrides = {}) => {
  const real = REAL.subtle
  return withCrypto({
    getRandomValues: REAL.getRandomValues.bind(REAL),
    subtle: {
      importKey: (...args) => real.importKey(...args),
      deriveKey: (...args) => real.deriveKey(...args),
      encrypt: (...args) => real.encrypt(...args),
      decrypt: (...args) => real.decrypt(...args),
      ...overrides,
    },
  })
}

const rejectsAs = async (promise, kind, label) => {
  await assert.rejects(
    promise,
    (error) => {
      assert.equal(error.name, 'BackupCryptoError', `${label}：必须是 BackupCryptoError`)
      assert.equal(error.kind, kind, `${label}：kind 应为 ${kind}`)
      return true
    },
    label,
  )
}

/** 还原真宿主并把自检缓存刷成「真环境」的结论（缓存是进程级的，用例之间必须显式重置）。 */
const backToRealHost = async () => {
  Object.defineProperty(globalThis, 'crypto', { value: REAL, configurable: true, writable: true })
  resetBackupCryptoCapabilityCache()
  return refreshBackupCryptoCapability()
}

// ───────────────────────────────────────────────────────── §1 正常宿主

test('§1 正常宿主：自检 available:true（真实往返，不是存在性）且加解密一致', async () => {
  const capability = await backToRealHost()
  assert.equal(capability.available, true, '真 Node WebCrypto 必须判定可用')
  assert.equal(capability.algorithm, BACKUP_CIPHER_ALGO)
  assert.equal(capability.kdf, 'pbkdf2-sha256')
  assert.equal(capability.reason, undefined, '可用时不该带 reason')
  assert.equal(typeof capability.probeIterations, 'number')
  assert.equal(readCachedBackupCryptoCapability()?.available, true, '探测结果应进缓存')

  const port = newCrypto()
  const plain = utf8('账号 A 的会话正文 · 自检往返')
  const sealed = await port.encrypt(plain, keyRef())
  const opened = await port.decrypt(sealed, keyRef())
  assert.deepEqual(opened, plain, '派生密钥 → 加密 → 解密必须逐字节还原')
})

test('§1b 自检结果被缓存：连续两次加密只多付一次自检的 PBKDF2', async () => {
  let deriveCalls = 0
  const restore = withSubtle({
    deriveKey: (...args) => {
      deriveCalls += 1
      return REAL.subtle.deriveKey(...args)
    },
  })
  try {
    await refreshBackupCryptoCapability()
    const afterProbe = deriveCalls
    assert.equal(afterProbe, 1, '自检本身只派生一次密钥')
    const port = newCrypto()
    await port.encrypt(utf8('a'), keyRef())
    await port.encrypt(utf8('b'), keyRef())
    assert.equal(deriveCalls - afterProbe, 2, '两次加密各自派生一次，自检没有重复跑')
  } finally {
    restore()
  }
})

// ───────────────────────────────────────────────────────── §2 / §3 能力缺失

test('§2 移除 subtle：reason=no-subtle，加密入口一律 unavailable 且不返回明文', async () => {
  const restore = withCrypto({ getRandomValues: REAL.getRandomValues.bind(REAL) })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'no-subtle')
    assert.match(String(capability.detail), /subtle/)

    const port = newCrypto()
    const sentinel = 'PLAINTEXT-SENTINEL-绝不许被写出去'
    await assert.rejects(
      port.encrypt(utf8(sentinel), keyRef()),
      (error) => {
        assert.equal(error.kind, 'unavailable', '缺 subtle 必须是 unavailable')
        assert.equal(error.message.includes(sentinel), false, '错误里不许夹带明文')
        return true
      },
      '宿主无 subtle ⇒ 加密失败关闭',
    )
    await rejectsAs(port.decrypt({ ...(await fakeSealed()), kdf: { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: 1 } }, keyRef()), 'unavailable', '解密同样失败关闭')
  } finally {
    restore()
    await backToRealHost()
  }
})

/** 造一份形状合法、内容不可解的密文入参（用于「能力缺失时解密也要失败关闭」的用例）。 */
const fakeSealed = () => {
  const cipherBytes = new Uint8Array(64)
  cipherBytes[0] = 0xff
  return {
    cipherBytes,
    nonce: new Uint8Array(12),
    algo: BACKUP_CIPHER_ALGO,
    keyVersion: 1,
    kdf: { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: 1 },
    containerVersion: 1,
  }
}

test('§3 缺 getRandomValues：reason=no-getrandomvalues，失败关闭', async () => {
  const restore = withCrypto({ subtle: REAL.subtle })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'no-getrandomvalues')

    const port = newCrypto()
    await rejectsAs(port.encrypt(utf8('x'), keyRef()), 'unavailable', '没有 CSPRNG ⇒ 造不出 nonce')
  } finally {
    restore()
    await backToRealHost()
  }
})

// ───────────────────────────────────────────────────────── §4 自检不一致

test('§4 自检不一致：AES-GCM 返回错明文 / 返回明文冒充密文 / 不拒篡改 ⇒ selftest-mismatch', async () => {
  // ① 解密回一致的形状但内容是错的（宿主实现有缺陷的典型形态）。
  const restoreWrongPlain = withSubtle({
    decrypt: async (algorithm, key, data) => {
      const real = new Uint8Array(await REAL.subtle.decrypt(algorithm, key, data))
      real[0] ^= 0xff
      return real.buffer
    },
  })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'selftest-mismatch', '往返不一致必须报 selftest-mismatch')
    await rejectsAs(newCrypto().encrypt(utf8('x'), keyRef()), 'unavailable', '自检不一致 ⇒ 加密失败关闭')
  } finally {
    restoreWrongPlain()
  }

  // ② 「加密」只是把明文原样返回（假实现 / 桩 polyfill）。
  const restoreIdentity = withSubtle({
    encrypt: async (algorithm, key, data) => new Uint8Array(data).buffer,
  })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'selftest-mismatch', '密文等于明文必须报 selftest-mismatch')
  } finally {
    restoreIdentity()
  }

  // ③ 篡改没被拒 ⇒ 没有认证性（等价于无认证加密）。
  //    自检里第 2 次 decrypt 就是「篡改必须被拒」那一步，让它假装成功即可。
  let seen = 0
  const restoreTamper = withSubtle({
    decrypt: async (algorithm, key, data) => {
      seen += 1
      if (seen === 2) {
        return new Uint8Array(16).buffer
      }
      return REAL.subtle.decrypt(algorithm, key, data)
    },
  })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'selftest-mismatch', '不拒篡改必须报 selftest-mismatch')
  } finally {
    restoreTamper()
    await backToRealHost()
  }
})

test('§4b pbkdf2 / aes-gcm 单独失败时分类上报（不是一律 no-subtle）', async () => {
  const restorePbkdf2 = withSubtle({
    deriveKey: async () => {
      throw new Error('NotSupportedError: PBKDF2 未实现')
    },
  })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'pbkdf2-unavailable')
  } finally {
    restorePbkdf2()
  }

  const restoreGcm = withSubtle({
    encrypt: async () => {
      throw new Error('OperationError: AES-GCM 不可用')
    },
  })
  try {
    const capability = await refreshBackupCryptoCapability()
    assert.equal(capability.available, false)
    assert.equal(capability.reason, 'aes-gcm-unavailable')
  } finally {
    restoreGcm()
    await backToRealHost()
  }
})

// ───────────────────────────────────────────────────────── §5 未知版本

test('§5 未知 keyVersion / kdfVersion / 容器版本 ⇒ 失败关闭（不猜、不回退默认）', async () => {
  await backToRealHost()
  const port = newCrypto()
  const sealed = await port.encrypt(utf8('版本门'), keyRef())

  // 密文头声明了未登记的 KDF 版本。
  await rejectsAs(
    port.decrypt({ ...sealed, kdf: { kdf: 'pbkdf2-sha256', iterations: TEST_ITERATIONS, version: 99 } }, keyRef()),
    'unsupported-version',
    '未登记的 KDF 版本',
  )
  // 密钥引用自己声明了未登记的 KDF 版本（写入侧就不许开始）。
  await rejectsAs(
    port.encrypt(utf8('x'), keyRef({ kdfVersion: 99 })),
    'unsupported-version',
    '密钥引用的 KDF 版本未登记',
  )
  // 密钥版本不符（不做密钥预言机，与错口令同类）。
  await rejectsAs(port.decrypt(sealed, keyRef({ keyVersion: 2 })), 'auth-failed', '密钥版本不符')

  // 容器版本未登记（v3 及以后不猜布局）。
  const container = serializeBackupCipherText(sealed)
  const future = container.slice()
  new DataView(future.buffer, future.byteOffset).setUint8(4, 3)
  assert.throws(
    () => parseBackupCipherText(future),
    (error) => error.kind === 'unsupported-version',
    '未登记的容器版本必须拒',
  )

  // 密钥记录里的 version / kdfVersion 未登记同样失败关闭。
  const record = {
    schema: 'jingluo.backup.keyRef',
    version: 9,
    keyVersion: 1,
    kdfVersion: 1,
    passphrase: 'p',
    saltHex: 'aa'.repeat(16),
    createdAt: T0,
  }
  const badVersion = keyStore.parseBackupKeyRecord(record)
  assert.equal(badVersion.ok, false)
  assert.equal(badVersion.issue.code, 'unsupported-version')
  const badKdf = keyStore.parseBackupKeyRecord({ ...record, version: BACKUP_KEY_RECORD_VERSION, kdfVersion: 99 })
  assert.equal(badKdf.ok, false)
  assert.equal(badKdf.issue.code, 'unsupported-version')
  // 缺 version 不许按 1 补齐。
  const { version, ...withoutVersion } = record
  assert.equal(version, 9)
  const missingVersion = keyStore.parseBackupKeyRecord(withoutVersion)
  assert.equal(missingVersion.ok, false)
  assert.equal(missingVersion.issue.code, 'corrupted')
})

// ───────────────────────────────────────────────────────── §6 密钥损坏不重建

test('§6 密钥记录损坏 / 读失败 ⇒ 拒绝且绝不重建（写入次数必须为 0）', async () => {
  const writes = []
  const corrupted = keyStore.createBackupKeyStore({
    read: async () => '{"schema":"jingluo.backup.keyRef","version":1,"keyVersion":',
    write: async (value) => writes.push(value),
    now: () => T0,
  })
  const loaded = await corrupted.load()
  assert.equal(loaded.ok, false)
  assert.equal(loaded.issue.code, 'corrupted')
  assert.equal(loaded.issue.rebuildForbidden, true, '损坏态的语义就是「不许重建」')
  assert.match(loaded.issue.remedy, /不要删除|重建/, '必须给出能照着做的提示')
  await rejectsAs(corrupted.resolveKey(1), 'unavailable', '损坏时取密钥失败关闭')

  const provisioned = await corrupted.provisionFirstRun({
    passphrase: 'new',
    salt: SALT,
    keyVersion: 1,
  })
  assert.equal(provisioned.ok, false, '已有（损坏的）记录时首次生成也必须拒绝')
  assert.equal(writes.length, 0, '**绝不重建**：一次写入都不许发生')

  // 读不出来（SecureStore 故障）≠ 没有：不许被当成「可以新建」。
  const unreadable = keyStore.createBackupKeyStore({
    read: async () => {
      throw new Error('secure store unavailable')
    },
    write: async (value) => writes.push(value),
    now: () => T0,
  })
  const failed = await unreadable.load()
  assert.equal(failed.ok, false)
  assert.equal(failed.issue.code, 'read-failed')
  const notProvisioned = await unreadable.provisionFirstRun({ passphrase: 'new', salt: SALT, keyVersion: 1 })
  assert.equal(notProvisioned.ok, false)
  assert.equal(writes.length, 0, '读失败时同样不许覆盖写入')

  // 真正为空才算首次运行：写一次，之后再有值就拒绝覆盖（存储是有状态的，就像 SecureStore）。
  let stored = null
  const empty = keyStore.createBackupKeyStore({
    read: async () => stored,
    write: async (value) => {
      writes.push(value)
      stored = value
    },
    now: () => T0,
  })
  const firstRun = await empty.provisionFirstRun({
    passphrase: 'first-run-passphrase',
    salt: SALT,
    keyVersion: 1,
  })
  assert.equal(firstRun.ok, true)
  assert.equal(writes.length, 1, '空存储首次运行写一次')
  const third = await empty.provisionFirstRun({ passphrase: 'another', salt: SALT, keyVersion: 1 })
  assert.equal(third.ok, false, '第二次不许覆盖')
  assert.equal(writes.length, 1)
})

// ───────────────────────────────────────────────────────── §7 nonce 唯一

test('§7 同一明文两次加密：nonce 与密文都不同（nonce 只来自 CSPRNG）', async () => {
  await backToRealHost()
  const port = newCrypto()
  const plain = utf8('同样的明文，两次加密必须长得不一样')
  const first = await port.encrypt(plain, keyRef())
  const second = await port.encrypt(plain, keyRef())
  assert.equal(first.nonce.length, 12)
  assert.equal(bytesEqual(first.nonce, second.nonce), false, 'nonce 不许复用')
  assert.equal(bytesEqual(first.cipherBytes, second.cipherBytes), false, '密文不许相同')
  assert.deepEqual(await port.decrypt(second, keyRef()), plain)
})

// ───────────────────────────────────────────────────────── 容器头：记三项 + 逐项校验

test('容器头记录 createdAt / keyVersion / kdfVersion，解密时逐项校验', async () => {
  await backToRealHost()
  const port = newCrypto({ now: () => T0 })
  const sealed = await port.encrypt(utf8('容器头校验'), keyRef())
  const container = serializeBackupCipherText(sealed)
  assert.equal(isBackupCipherContainer(container), true)
  const parsed = parseBackupCipherText(container)
  assert.equal(parsed.containerVersion, 2, '新写入是 v2 头')
  assert.equal(parsed.keyVersion, 1)
  assert.equal(parsed.kdf.version, 1)
  assert.equal(parsed.createdAt, T0, 'createdAt 必须落进容器头')
  assert.deepEqual(await port.decrypt(parsed, keyRef()), utf8('容器头校验'))

  // 改容器头的 createdAt ⇒ 它进了 AAD，必须认证失败。
  const tampered = container.slice()
  new DataView(tampered.buffer, tampered.byteOffset).setFloat64(16, T0 + 1)
  await rejectsAs(port.decrypt(parseBackupCipherText(tampered), keyRef()), 'auth-failed', '容器头 createdAt 被改')
  // 「v2 头但没有 createdAt」= 头被削过，直接拒。
  await rejectsAs(port.decrypt({ ...sealed, createdAt: undefined }, keyRef()), 'invalid-input', 'v2 缺 createdAt')
})

test('v1 头（历史备份）仍能解：兼容旧备份，不因为加了 createdAt 就把老备份锁死', async () => {
  await backToRealHost()
  const legacyPort = newCrypto({ containerVersion: 1 })
  const sealedV1 = await legacyPort.encrypt(utf8('历史 v1 容器'), keyRef())
  assert.equal(sealedV1.containerVersion, 1)
  assert.equal(sealedV1.createdAt, undefined, 'v1 口径不写 createdAt')
  const container = serializeBackupCipherText(sealedV1)
  assert.equal(String.fromCharCode(...container.slice(0, 4)), 'JBK1', '魔数不变（旧备份的识别口径）')
  assert.equal(container[4], 1, '头的版本字节仍是 1')
  const parsed = parseBackupCipherText(container)
  assert.equal(parsed.containerVersion, 1)
  assert.equal(parsed.createdAt, undefined)
  // 用**当前**（v2 写入）端口去解历史 v1 容器：必须解得开。
  const currentPort = newCrypto()
  assert.deepEqual(await currentPort.decrypt(parsed, keyRef()), utf8('历史 v1 容器'))
})
