// [layer: unit | 依赖: fake-indexeddb + 内存驱动 | 耗时: <10s]
//
// #171/#172/#175：Web 非安全上下文（http 非 localhost → 没有 `crypto.subtle`）。
//   · Web：主界面能装配起来，备份加密标「不可用」+ onDegraded 提示，所有备份读写抛/返回 unavailable，不写明文；
//   · Native：自检不过仍整体抛错（fail-closed 不变）；
//   · 附件 SHA：无 subtle 时是标准 SHA-256（纯 TS），不是弱 hash。
//
// #171 P0 回归（本文件末尾那组）：Web **刷新 / 二次访问**不能掉进救援页。
//   根因：本壳自己的会话库就叫 `chat-demo@15`（与线上 2.0.2 同名同版本），首访建库后，
//   旧实现只看「库名在不在」⇒ 刷新即自证「有旧库」⇒ F15 判 unknown ⇒ 救援页（t14 实测 6/6）。
//   修法：`probeWebLegacyAbsence` 用**本壳写进库里的归属回执**区分「旧库」与「本壳自己的库」。
//   本组用例覆盖：首访 → 刷新 → 二次刷新都 `absent`；旧库存在但无回执 → 一律拒绝且**不许盖回执**；
//   探测不了 → 拒绝；半截库 → 不盖回执；并用「只看库名」的旧逻辑做负向对照证明断言有分辨力。
//   node --import ./tests/helpers/injected.mjs --test tests/unit/v1-web-insecure-context.test.mjs
import assert from 'node:assert/strict'
import nodeCrypto from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()
await import('fake-indexeddb/auto')
const { readPersistedTombstones } = await loadTsModule('src/services/chat/protection/tombstoneStore.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { FilePortError } = await import('@jingluo/contracts/files')
const { assembleFullMobileEnvironment, createAbsentLegacyIdbSlotPorts } = await loadTsModule(
  'apps/mobile/src/shell/adapters/productionAssembly.ts',
)
const { createUnavailableBackupCrypto, UNAVAILABLE_BACKUP_KEY_REF } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)
const { webCryptoSha256 } = await loadTsModule('src/services/chat/protection/canonical.ts')
const { webCryptoSha256: migrationSha } = await loadTsModule('packages/infrastructure/src/migration/canonical.ts')
const { zh } = await loadTsModule('src/i18n/zh.ts')
// 本次补强的两层（S1.2 P0 / Refs #171）：
//   · 适配器层 `createPrivateDirBackupAdapter` 的「加密失败 ⇒ 零字节落盘」——此前无独立断言（t17 §4-W2）；
//   · 引擎层 `createWebCryptoPort` 的「无 subtle ⇒ 调用即拒」，以及恢复 subtle 后的往返与认证标签。
const { createPrivateDirBackupAdapter } = await loadTsModule(
  'packages/infrastructure/src/backup/private-dir-adapter.ts',
)
const { BackupCryptoError } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const { createWebCryptoPort } = await loadTsModule('packages/infrastructure/src/archive/encryptedArchiveWebCrypto.ts')

const realSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle') ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(globalThis.crypto), 'subtle')
const withoutSubtle = async (fn) => {
  Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
  try {
    return await fn()
  } finally {
    delete globalThis.crypto.subtle
    assert.notEqual(globalThis.crypto.subtle, undefined, '测试后必须还原 subtle')
  }
}
void realSubtle

const secureStore = () => {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k), keys: async () => [...m.keys()] }
}
const filePort = () => {
  const m = new Map()
  return {
    map: m,
    readBytes: async (p) => {
      if (!m.has(p)) throw new FilePortError('not_found', `not found ${p}`)
      return m.get(p).slice()
    },
    writeBytes: async (p, b) => void m.set(p, b.slice()),
    exists: async (p) => m.has(p),
    remove: async (p) => void m.delete(p),
    list: async (prefix = '') => [...m.keys()].filter((k) => prefix === '' || k.startsWith(prefix)).sort(),
  }
}
const cap = () => ({ status: 'available', reason: 'supported', detail: '' })
const platformAdapters = () => ({
  lifecycle: { capability: cap, snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: 1 }), subscribe: () => () => {} },
  clipboardAudio: { capability: () => ({ clipboard: cap(), audio: cap() }), writeText: async () => {}, readText: async () => '', playCue: async () => {} },
  checkout: { capability: cap, openPayPage: async () => ({ status: 'opened' }), verifyPayment: async () => ({ status: 'verified' }) },
  deviceIdentity: { capability: cap, read: async () => ({ deviceId: 'd', createdAt: 1 }), rotate: async () => ({ deviceId: 'd', createdAt: 1 }) },
  appUpdate: { capability: cap, installed: async () => ({ version: '1', versionCode: 1 }), check: async () => ({ kind: 'up-to-date', installed: { version: '1', versionCode: 1 } }), apply: async () => ({ installed: true, versionCode: 2 }) },
})
const network = { fetchJson: async () => ({ status: 200, headers: {}, data: { ok: true } }), fetchStream: async () => { throw new Error('no stream') } }

const assemble = async (platform, extra = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => Date.now() })
  const files = filePort()
  const store = secureStore()
  const degraded = []
  const env = await assembleFullMobileEnvironment({
    platform,
    legacySource: createAbsentLegacyIdbSlotPorts(12),
    readTombstones: () => readPersistedTombstones(),
    driver,
    network,
    secureStore: store,
    files,
    adapters: platformAdapters(),
    baseUrl: 'https://x.example.com',
    onDegraded: (key) => degraded.push(key),
    ...extra,
  })
  return { env, files, store, degraded }
}

test('正向：Web 无 subtle 主界面可装配，备份标不可用并提示，且不写密钥槽', async () => {
  await withoutSubtle(async () => {
    const { env, store, degraded } = await assemble('web')
    assert.notEqual(env, null)
    assert.deepEqual(degraded, ['backupCryptoUnavailableInsecureContext'])
    assert.equal(typeof zh.backupCryptoUnavailableInsecureContext, 'string')
    assert.deepEqual(await store.keys(), [], '不可用路径不得生成/写入备份密钥')
  })
})

test('反向：Web 无 subtle 时备份创建失败关闭，文件端口里没有任何备份产物（无明文）', async () => {
  await withoutSubtle(async () => {
    const { env, files } = await assemble('web')
    const { composeRoot } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
    const container = composeRoot(env)
    const before = new Set(files.map.keys())
    let res
    let thrown
    try {
      res = await container.features.dataProtection.backup()
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown !== undefined || res?.ok === false, `备份必须失败关闭，实际：${JSON.stringify(res)}`)
    assert.match(`${JSON.stringify(res)}${String(thrown)}`, /crypto-unavailable|unavailable/, '失败原因必须是加密不可用')
    const added = [...files.map.keys()].filter((k) => !before.has(k))
    const sawPlain = added.filter((k) => /manifest|\.zip|\.json/.test(k) && !k.includes('journal'))
    assert.deepEqual(sawPlain, [], `不得落下明文备份产物：${added.join(',')}`)
    await container.dispose()
  })
})

test('反向：不可用端口 encrypt/decrypt 一律抛 unavailable（不返回假密文）', async () => {
  const port = createUnavailableBackupCrypto({ available: false, reason: 'no-subtle', detail: 'x' })
  await assert.rejects(() => port.encrypt(new Uint8Array([1, 2, 3]), UNAVAILABLE_BACKUP_KEY_REF), (e) => e.kind === 'unavailable')
  await assert.rejects(() => port.decrypt({}, UNAVAILABLE_BACKUP_KEY_REF), (e) => e.kind === 'unavailable')
})

test('反向：Native（android/ios）无 subtle 仍整体抛错，fail-closed 不变', async () => {
  await withoutSubtle(async () => {
    for (const platform of ['android', 'ios']) {
      await assert.rejects(() => assemble(platform), /备份加密能力自检未通过/)
    }
  })
})

test('反向：Web 但密钥槽/注入密钥路径不被绕过：有 subtle 时照常走真自检（不触发降级）', async () => {
  const { degraded } = await assemble('web')
  assert.deepEqual(degraded, [])
})

test('附件/校验 SHA：无 subtle 时 canonical 与迁移两处默认摘要等于标准 SHA-256', async () => {
  await withoutSubtle(async () => {
    for (const n of [0, 1, 55, 56, 64, 1000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff)
      const expected = nodeCrypto.createHash('sha256').update(bytes).digest('hex')
      assert.equal(await webCryptoSha256(bytes), expected, `canonical n=${n}`)
      assert.equal(await migrationSha(bytes), expected, `migration n=${n}`)
    }
  })
})

test('附件 SHA：SQLite 仓储默认 hasher 在无 subtle 时写入的 file_objects.sha256 是标准 SHA-256', async () => {
  const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 13 + 5) & 0xff)
  const expected = nodeCrypto.createHash('sha256').update(bytes).digest('hex')
  await withoutSubtle(async () => {
    const driver = createMemorySqliteDriver()
    await applySqliteSchema(driver, { now: () => 1 })
    const repo = createSqliteSessionRepository(driver, { now: () => 1 })
    await repo.saveSession(
      {
        id: 's1', title: 's1', createdAt: 1, updatedAt: 1, pinned: false,
        messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1, files: [{ id: 'f1', serverId: '', name: 'a.bin', size: 300, isImage: false, mimeType: 'text/plain' }] }],
      },
      [{ id: 'f1', blob: new Blob([bytes], { type: 'text/plain' }) }],
    )
    const rows = await (await driver.prepare('SELECT sha256 FROM file_objects')).all([])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sha256, expected)
  })
})

// ─────────────────────────────────────── #171 P0：Web 刷新/二次访问不得掉进救援页

const web = await loadTsModule('apps/mobile/src/shell/adapters/webPlatformPorts.ts')
const { openDB: idbOpenDB } = await import('idb')

/** 删掉会话库（= 浏览器里清掉 chat-demo），让每条用例从"这个浏览器从没见过旧库"开始。 */
const wipeChatDb = () =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(web.LEGACY_IDB_NAME)
    request.onsuccess = resolve
    request.onerror = resolve
    request.onblocked = resolve
  })

/** 造一份"本壳的" chat-demo@15（走同一份 upgradeChatDB，与生产建库完全同源）。 */
const openOwnChatDb = async () => {
  const { upgradeChatDB } = await loadTsModule(
    'packages/infrastructure/src/storage/idb/idbSessionRepository.ts',
  )
  return idbOpenDB(web.LEGACY_IDB_NAME, web.OWN_CHAT_DB_VERSION, { upgrade: upgradeChatDB })
}

/** 造一份"半截库"：只有 appAssets，缺本壳其它 store —— 不许被盖回执。 */
const openPartialChatDb = () =>
  idbOpenDB(web.LEGACY_IDB_NAME, 15, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('appAssets')) {
        db.createObjectStore('appAssets', { keyPath: 'key' })
      }
    },
  })

/** 旧实现的判据（只看库名在不在）——负向对照用，证明本组断言能抓住这类回归。 */
const nameOnlyAbsent = async () =>
  !(await indexedDB.databases()).map((db) => db.name).includes(web.LEGACY_IDB_NAME)

test('#171 正向：首访（无库）→ 刷新 → 二次刷新，三次都判 absent，且回执写在库里', async () => {
  await wipeChatDb()

  // ① 首访：本源下没有 chat-demo ⇒ 正面结论，装配层可以给 legacySource。
  const first = await web.probeWebLegacyAbsence(indexedDB)
  assert.equal(first.absent, true, `首访必须放行：${JSON.stringify(first)}`)
  assert.equal(first.evidence, 'name-absent')

  // ② 启动装配成功 → 落归属回执（生产在 assembleWebEnvironment 末尾调它）。
  assert.equal(await web.stampWebBootstrapReceipt(indexedDB, first), true, '首访启动成功后必须写进回执')

  // ③ 刷新：本壳已经把 chat-demo@15 建出来了，但库里有回执 ⇒ 仍然 absent（这就是 P0 回归点）。
  const reload = await web.probeWebLegacyAbsence(indexedDB)
  assert.equal(reload.absent, true, `刷新必须仍可进主界面：${JSON.stringify(reload)}`)
  assert.equal(reload.evidence, 'own-bootstrap-receipt')

  // ④ 二次刷新：结论稳定（回执是持久的，不靠内存态）。
  const again = await web.probeWebLegacyAbsence(indexedDB)
  assert.equal(again.absent, true, `二次刷新必须仍可进主界面：${JSON.stringify(again)}`)
  assert.equal(again.evidence, 'own-bootstrap-receipt')

  // ⑤ 负向对照：旧实现（只看库名）在同一时刻会判"有旧库" ⇒ 证明上面的绿不是恒真。
  assert.equal(await nameOnlyAbsent(), false, '负向对照：只看库名的旧逻辑此时必须判成「有旧库」')
})

test('#171 反向：库存在但没有回执（旧库/来源不明）⇒ 一律拒绝，且绝不许盖回执把它洗成 absent', async () => {
  await wipeChatDb()
  // 模拟"旧库真的在"：同名的 chat-demo 存在，但没有本壳回执。
  const db = await openOwnChatDb()
  await db.put('sessions', { id: 'legacy-s1', title: '旧会话' })
  db.close()

  const probe = await web.probeWebLegacyAbsence(indexedDB)
  assert.equal(probe.absent, false, `无回执必须失败关闭：${JSON.stringify(probe)}`)
  assert.equal(probe.evidence, 'name-present-unproven')

  // 关键：这次探测结论不是 name-absent ⇒ 盖回执必须被拒（否则下一轮就会把旧库洗成"自己的库"）。
  assert.equal(await web.stampWebBootstrapReceipt(indexedDB, probe), false, '结论不正面时不许写回执')
  const after = await web.probeWebLegacyAbsence(indexedDB)
  assert.equal(after.absent, false, '盖回执被拒后，下一轮必须仍然拒绝（旧库不许被洗成 absent）')
  assert.equal(after.evidence, 'name-present-unproven')

  // 反向对照：把回执硬塞进去之后，同一套探测才会转为放行 —— 说明"放行"确实由回执决定（不是恒 false）。
  const forced = await web.stampWebBootstrapReceipt(indexedDB, { absent: true, evidence: 'name-absent' })
  assert.equal(forced, true)
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).evidence, 'own-bootstrap-receipt')
})

test('#171 反向：探测不了（没有 databases() / 没有 IDB / 调用抛错）⇒ 拒绝，不猜', async () => {
  await wipeChatDb()
  const noDatabases = {}
  const unavailable = await web.probeWebLegacyAbsence(noDatabases)
  assert.equal(unavailable.absent, false)
  assert.equal(unavailable.evidence, 'probe-unavailable')

  const noIdb = await web.probeWebLegacyAbsence(null)
  assert.equal(noIdb.absent, false)
  assert.equal(noIdb.evidence, 'probe-unavailable')

  const throwing = { databases: async () => { throw new Error('boom') } }
  const failed = await web.probeWebLegacyAbsence(throwing)
  assert.equal(failed.absent, false)
  assert.equal(failed.evidence, 'probe-failed')

  // 这三种结论都不许盖回执（拿不到正面证据就不写归属）。
  assert.equal(await web.stampWebBootstrapReceipt(indexedDB, unavailable), false)
  assert.equal(await web.stampWebBootstrapReceipt(indexedDB, failed), false)
})

test('#171 反向：库形状不像本壳（半截库）⇒ 不盖回执，下次启动继续拒绝', async () => {
  await wipeChatDb()
  const db = await openPartialChatDb()
  db.close()

  // 探测：有库、无回执 ⇒ 拒绝。
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).absent, false)
  // 即使探测结论是 name-absent（例如首访后本壳只建了一半结构），也不许给半截库盖章。
  assert.equal(
    await web.stampWebBootstrapReceipt(indexedDB, { absent: true, evidence: 'name-absent' }),
    false,
    '缺 store 的库不许被盖成「本壳所有」',
  )
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).absent, false, '没盖成 ⇒ 仍拒绝')
})

test('#171 反向：回执被清（用户清了库）后不能靠 localStorage 之类残留继续放行', async () => {
  await wipeChatDb()
  assert.equal(await web.stampWebBootstrapReceipt(indexedDB, { absent: true, evidence: 'name-absent' }), true)
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).absent, true)

  // 清库 = 回执一起消失（回执在库里，不在 localStorage）。此时探测回到"没有库"⇒ 仍放行，但
  // 若旧库随后出现（下面用「无回执的真库」模拟），必须立刻回到拒绝。
  await wipeChatDb()
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).evidence, 'name-absent')
  const legacy = await openOwnChatDb()
  await legacy.put('sessions', { id: 'legacy-s2', title: '旧会话 2' })
  legacy.close()
  assert.equal((await web.probeWebLegacyAbsence(indexedDB)).absent, false, '旧库出现即拒绝')
})

// ───────────────────── 适配器层 / 引擎层：fail-closed 各自有断言（Refs #171）─────────────────────
//
// 为什么必须补这两层：反向变异（t17 §3 M2-a/M2-b）显示，把 `crypto.ts` 的 ensureAvailable 改成
// 明文直通、或把 `private-dir-adapter.ts` 的「归档加密失败」改成明文落盘，`v1-web-insecure-context`
// **仍然 7/7 绿** —— 上一条用例打的是「注入的 unavailable port + 整机装配」这一层，另外两层各自
// 还有独立的 fail-closed（crypto.ts 的 ensureAvailable、adapter 的 sealBytes catch、清单加密），
// 改掉一层不足以让明文落地，所以整机用例看不出来。下面把它们**逐层直接钉住**。

/** 会记账的 FilePort：`writeBytes` 次数是关键 —— fail-closed 的正确语义是「一个字节都不写」。 */
const countingFilePort = () => {
  const m = new Map()
  const stats = { writes: 0, removes: 0, lists: 0 }
  const port = {
    map: m,
    stats,
    readBytes: async (p) => {
      if (!m.has(p)) throw new FilePortError('not_found', `not found ${p}`)
      return m.get(p).slice()
    },
    writeBytes: async (p, b) => {
      stats.writes += 1
      m.set(p, b.slice())
    },
    exists: async (p) => m.has(p),
    remove: async (p) => {
      stats.removes += 1
      m.delete(p)
    },
    list: async (prefix = '') => {
      stats.lists += 1
      return [...m.keys()].filter((k) => prefix === '' || k.startsWith(prefix)).sort()
    },
  }
  return port
}

const sha256HexOf = async (bytes) => nodeCrypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex')

/**
 * 造一个**只到适配器层**的备份适配器：不经整机装配，直接注入 files / crypto / keyRef。
 * 这样「加密失败 ⇒ 零字节落盘」这条契约才是被直接断言的，而不是靠上层顺手兜住。
 */
const backupAdapterWith = (cryptoPort, keyRef) => {
  const files = countingFilePort()
  const adapter = createPrivateDirBackupAdapter({
    files,
    checksum: { sha256Hex: sha256HexOf },
    now: () => 1_764_500_000_000,
    rename: {
      rename: async (from, to) => {
        if (!files.map.has(from)) throw Object.assign(new Error(`not found ${from}`), { code: 'not_found' })
        files.map.set(to, files.map.get(from))
        files.map.delete(from)
      },
    },
    crypto: cryptoPort,
    keyRef,
    tombstones: { listDeletedSessionIds: async () => new Set() },
  })
  return { adapter, files }
}

const BACKUP_INPUT = { documents: [{ id: 'doc-1', body: '归档正文（含明文：这份内容绝不许落到盘上）' }] }
const REAL_KEY_REF = Object.freeze({ keyVersion: 1, passphrase: 'jbk1-test-passphrase', salt: new Uint8Array(16) })

test('反向（适配器层）：加密端口不可用 → createBackupSet 失败关闭 crypto-unavailable，且 FilePort 写调用次数为 0、目录零产物', async () => {
  const port = createUnavailableBackupCrypto({ available: false, reason: 'no-subtle', detail: 'insecure context' })
  const { adapter, files } = backupAdapterWith(port, UNAVAILABLE_BACKUP_KEY_REF)

  const res = await adapter.createBackupSet(BACKUP_INPUT)

  assert.equal(res.ok, false, `不可用端口下备份必须失败关闭，实际：${JSON.stringify(res)}`)
  assert.equal(res.reason, 'crypto-unavailable', '失败原因必须是加密不可用（不是 write-failed 之类）')
  assert.match(String(res.detail), /未写任何字节/, '必须如实说明一个字节都没写')
  assert.equal(files.stats.writes, 0, 'FilePort 的写调用次数必须是 0（fail-closed 不允许先写后报错）')
  assert.deepEqual([...files.map.keys()], [], '备份目录里不得有任何产物（明文 / 密文 / 半截 tmp 都不行）')
})

test('反向（适配器层）：加密引擎在加密瞬间抛错（能力漂移）→ 同样零字节落盘，不降级成明文', async () => {
  // 关键：这里注入的是**真实 keyRef**，失败只可能来自「加密这一刻引擎不可用」，不是占位 keyRef 挡下来的。
  const { kdf } = createUnavailableBackupCrypto({ available: false, reason: 'no-subtle', detail: 'x' })
  let encryptCalls = 0
  const driftingPort = {
    kdf,
    encrypt: async () => {
      encryptCalls += 1
      throw new BackupCryptoError('unavailable', '引擎在加密瞬间不可用（模拟能力漂移 / 引擎故障）')
    },
    decrypt: async () => {
      throw new BackupCryptoError('unavailable', '引擎在解密瞬间不可用')
    },
  }
  const { adapter, files } = backupAdapterWith(driftingPort, REAL_KEY_REF)

  const res = await adapter.createBackupSet(BACKUP_INPUT)

  assert.equal(encryptCalls, 1, '前提：适配器确实调了加密端口（否则这条用例证明不了 fail-closed）')
  assert.equal(res.ok, false, `加密抛错时备份必须失败关闭，实际：${JSON.stringify(res)}`)
  assert.equal(res.reason, 'crypto-unavailable')
  assert.equal(files.stats.writes, 0, '加密失败后一个字节都不许写（改成明文落盘时这条会红）')
  assert.deepEqual(
    [...files.map.keys()].filter((k) => /\.zip|manifest|\.json/.test(k)),
    [],
    `不得出现任何归档/清单产物：${[...files.map.keys()].join(',')}`,
  )
  // 明文正文绝不能出现在任何落盘内容里（即使将来有人加了临时文件）
  for (const [, bytes] of files.map) {
    assert.equal(Buffer.from(bytes).includes(Buffer.from('含明文')), false, '落盘内容里不得出现明文正文')
  }
})

test('正向：createUnavailableBackupCrypto 的 encrypt/decrypt 抛 BackupCryptoError(unavailable)（不是泛化 Error、不返回假密文）', async () => {
  const port = createUnavailableBackupCrypto({ available: false, reason: 'no-subtle', detail: 'x' })
  const check = (label) => (error) => {
    assert.ok(error instanceof BackupCryptoError, `${label} 必须抛 BackupCryptoError，实际：${error?.constructor?.name}`)
    assert.equal(error.kind, 'unavailable', `${label} 的 kind 必须是 unavailable`)
    assert.match(error.message, /拒绝降级为明文/, `${label} 的说明必须讲清「拒绝降级」`)
    return true
  }
  await assert.rejects(() => port.encrypt(new Uint8Array([1, 2, 3]), UNAVAILABLE_BACKUP_KEY_REF), check('encrypt'))
  await assert.rejects(() => port.decrypt({}, UNAVAILABLE_BACKUP_KEY_REF), check('decrypt'))
})

test('反向（引擎层）：无 subtle 时 createWebCryptoPort 的 encrypt/decrypt 直接调用一律拒绝，不返回明文也不返回假密文', async () => {
  const port = createWebCryptoPort()
  const key = new Uint8Array(32)
  const nonce = new Uint8Array(12)
  const plain = new TextEncoder().encode('不该被加密的正文')
  await withoutSubtle(async () => {
    // 每个入口都必须「调用时抛」，不许降级成纯 JS 假实现、也不许把明文原样返回
    await assert.rejects(() => port.aesGcmEncrypt(key, nonce, plain, new Uint8Array(0)), /WebCrypto is not available/)
    await assert.rejects(() => port.aesGcmDecrypt(key, nonce, plain, new Uint8Array(0)), /WebCrypto is not available/)
    await assert.rejects(() => port.pbkdf2Sha256(new TextEncoder().encode('p'), nonce, 1_000, 32), /WebCrypto is not available/)
    await assert.rejects(() => port.sha256(plain), /WebCrypto is not available/)
    // `getRandomBytes` 是同步入口：同步抛（不是返回全零数组）才算失败关闭
    assert.throws(() => port.getRandomBytes(8), /WebCrypto is not available/, '同步入口必须同步抛，不得返回假随机数')
  })
  assert.notEqual(globalThis.crypto.subtle, undefined, '用例结束后 subtle 必须已恢复')
})

test('正向+负向（引擎层）：恢复 subtle 后往返一致；篡改密文/认证标签、AAD 不符、错密钥必须认证失败', async () => {
  const port = createWebCryptoPort()
  const key = await port.getRandomBytes(32)
  const nonce = await port.getRandomBytes(12)
  const aad = new TextEncoder().encode('jbk1-manifest')
  const plain = new TextEncoder().encode('归档正文 plaintext 往返')

  const cipher = await port.aesGcmEncrypt(key, nonce, plain, aad)
  assert.equal(cipher.byteLength, plain.byteLength + 16, 'GCM 密文 = 明文 + 16 字节认证标签')
  assert.equal(Buffer.from(cipher).includes(Buffer.from(plain)), false, '密文里不得出现明文（不是「原样返回」）')
  const back = await port.aesGcmDecrypt(key, nonce, cipher, aad)
  assert.deepEqual([...back], [...plain], '恢复 subtle 后必须能正确往返')

  const flip = (index) => {
    const copy = cipher.slice()
    copy[index] ^= 0xff
    return copy
  }
  // 认证标签（最后 1 字节）/ 密文体中部 / 首字节：任一字节被改都必须认证失败
  for (const [label, mutated] of [
    ['认证标签末字节', flip(cipher.byteLength - 1)],
    ['密文体中部', flip(Math.floor(cipher.byteLength / 2))],
    ['密文首字节', flip(0)],
  ]) {
    await assert.rejects(
      () => port.aesGcmDecrypt(key, nonce, mutated, aad),
      (error) => error instanceof Error,
      `${label}被篡改后必须拒绝，不得返回半截明文`,
    )
  }
  await assert.rejects(() => port.aesGcmDecrypt(key, nonce, cipher, new TextEncoder().encode('other-aad')), Error, 'AAD 不符必须拒绝')
  const otherKey = await port.getRandomBytes(32)
  await assert.rejects(() => port.aesGcmDecrypt(otherKey, nonce, cipher, aad), Error, '错密钥必须拒绝')
  // nonce 变了同样必须拒绝（IV 参与认证）
  const otherNonce = await port.getRandomBytes(12)
  await assert.rejects(() => port.aesGcmDecrypt(key, otherNonce, cipher, aad), Error, '错 nonce 必须拒绝')
})
