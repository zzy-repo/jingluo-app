// [layer: unit | 依赖: 内存 SQLite 替身 + 内存 FilePort / DurableFilePort（不碰 RN / Expo / 网络 / 真时钟） | 耗时: <20s]
//
// 装配接线（本轮）：把**四个已写好但生产没调用**的模块真正接进装配，并逐条钉住接线口径。
//
//   ① S05 `runFileObjectsMigration`：`applySqliteSchema` 之后、任何 session repository 读路径之前跑；
//      保护点先于读 BLOB；`remaining > 0` 才跑下一轮；**同一次启动不清 BLOB**。
//   ② S07-L3 `createBackupScheduler` + `createBackupSchedulerExecutor`：有已确认落盘的新写入才触发；
//      失败不推进 `coveredWriteSeq`；错过窗口必须上报（不静默）。
//   ③ S07-L2 `operationLogJournal.appendWithMainWrite`：日志与主记录**同事务**（回滚一起消失）。
//   ④ L1 `readConsistent`：快照采集跑在同一个读事务里，不再靠事务外前后 revision 比对。
//   ⑤ 缺 store / driver / schema / 墓碑读口（`readTombstones`）时**装配失败关闭**并给真实原因（不静默跳过）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/wire-assembly-*.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { cancellation } from '../helpers/responses-test-bits.mjs'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const assembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { createOperationLog } = await loadTsModule(
  'packages/infrastructure/src/storage/outbox/operationLogJournal.ts',
)
const { createContentAddressedStore } = await loadTsModule(
  'packages/infrastructure/src/filesystem/content-store.ts',
)
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const NOW = 1_760_000_000_000
const DAY = 24 * 60 * 60 * 1000
const SCOPE = 'device-global'
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const sha256Text = async (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

// ───────────────────────────── 内存宿主端口

/**
 * 普通 `FilePort`（备份目录 / 暂存区）。`writeAtomic` / `stat` / `renameAtomic` 都有 ——
 * 因为真实装配里同一个端口既当 FilePort 又当 DurableFilePort（内容寻址仓要原子发布）。
 */
const createMemoryFilePort = () => {
  const map = new Map()
  const put = (path, bytes) => {
    map.set(path, new Uint8Array(bytes))
    return path
  }
  return {
    map,
    paths: () => [...map.keys()].sort(),
    async readBytes(path) {
      const bytes = map.get(path)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${path}`)
      }
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      put(path, bytes)
    },
    async exists(path) {
      return map.has(path)
    },
    async remove(path) {
      map.delete(path)
    },
    async list(prefix = '') {
      return [...map.keys()].filter((key) => prefix === '' || key.startsWith(prefix)).sort()
    },
    async writeAtomic(targetPath, bytes) {
      return { path: put(targetPath, bytes), byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
    async renameAtomic(fromPath, toPath) {
      const bytes = map.get(fromPath)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${fromPath}`)
      }
      map.delete(fromPath)
      put(toPath, bytes)
    },
    async stat(path) {
      const bytes = map.get(path)
      return bytes === undefined ? null : { byteLength: bytes.length, mtimeMs: NOW }
    },
    async copyStream(fromPath, toPath, onProgress) {
      const bytes = map.get(fromPath)
      if (bytes === undefined) {
        throw new FilePortError('not_found', `缺少文件 ${fromPath}`)
      }
      put(toPath, bytes)
      onProgress?.({ writtenBytes: bytes.length, totalBytes: bytes.length })
      return { byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
  }
}

const createMemoryNetworkPort = () => ({
  fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
  fetchStream: async () => {
    throw new Error('wire-assembly：本用例不发流式请求')
  },
})

const createMemorySecureStore = () => {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const createMemoryPlatformAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: {
      capability,
      snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: NOW }),
      subscribe: () => () => {},
    },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: async () => {},
      readText: async () => '',
      playCue: async () => {},
    },
    checkout: {
      capability,
      openPayPage: async () => ({ status: 'opened' }),
      verifyPayment: async () => ({ status: 'verified' }),
    },
    deviceIdentity: {
      capability,
      read: async () => ({ deviceId: 'dev-wire', createdAt: NOW }),
      rotate: async () => ({ deviceId: 'dev-wire-2', createdAt: NOW + 1 }),
    },
    appUpdate: {
      capability,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

/**
 * 旧墓碑读口（P0-03 / S06）：装配的**必填能力**，真机由宿主注入。
 * 「这台机一条都没删过」也要**显式**声明成空集 —— 不许让「没注入」顺带等于「没删过」；
 * 真缺了必须失败关闭并点名它（见 ① S05「缺 readTombstones ⇒ 拒绝装配」那条负向用例）。
 */
const noTombstones = async () => []

/** 造一份「已 applySqliteSchema 的宿主环境」—— 与真机启动时装配拿到的入参同形。 */
const createHost = async (driver = createMemorySqliteDriver()) => {
  await applySqliteSchema(driver, { now: () => NOW })
  const files = createMemoryFilePort()
  return {
    driver,
    files,
    base: {
      platform: 'ios',
      driver,
      durableFiles: files,
      network: createMemoryNetworkPort(),
      secureStore: createMemorySecureStore(),
      files,
      adapters: createMemoryPlatformAdapters(),
      baseUrl: 'https://consume.example.com',
      // 宿主注入的墓碑读口（必填能力，不是可选装饰）
      readTombstones: noTombstones,
    },
  }
}

/** 往老库里塞一行「还没迁出的原件」（`storage_path IS NULL` + 真 BLOB）。 */
const seedLegacyFileObject = async (driver, id, bytes) => {
  await (
    await driver.prepare(
      'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
  ).run([id, `${id}.txt`, bytes.length, 0, 'text/plain', null, 1, '{}'])
  await (
    await driver.prepare(
      'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
  ).run([id, await sha256Hex(bytes), bytes.length, 'text/plain', bytes, NOW])
}

const countRows = async (driver, sql, params = []) => {
  const rows = await (await driver.prepare(sql)).all(params)
  return rows.length
}

test('production append commits through isolated revision, ownership and operation log', async () => {
  const { base, driver } = await createHost()
  const env = await assembly.assembleFullMobileEnvironment({ ...base, platform: 'android' })
  const { history } = env.ports.features
  const input = {
    document: { formatVersion: 1, requiredFeatures: [], sessions: [{
      id: 'official-append', title: 'Synthetic', rootMessageId: null, createdAt: NOW, updatedAt: NOW, messages: [],
    }] },
    originals: new Map(),
  }
  assert.deepEqual(await history.append(input), { added: 1, skipped: 0, attachments: 0 })
  assert.deepEqual(await history.append(input), { added: 0, skipped: 1, attachments: 0 })
  assert.equal(await countRows(driver, 'SELECT id FROM sessions WHERE id = ?', ['official-append']), 1)
})

test('#259 production assembly shares device history and originals across guest and accounts', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  const { base } = await createHost(driver)
  const network = {
    ...base.network,
    async fetchJson({ url, method, body }) {
      const path = new URL(url).pathname
      assert.equal(method, 'POST')
      if (path === '/api/v1/auth/logout') {
        return { status: 200, headers: {}, data: { code: 0, data: {} } }
      }
      assert.equal(path, '/api/v1/auth/login')
      const { email } = JSON.parse(body)
      const id = { 'a@example.com': 'acct-a', 'b@example.com': 'acct-b' }[email]
      assert.ok(id, `fixture account for ${email}`)
      return { status: 200, headers: {}, data: { code: 0, data: {
        access_token: `fixture-token-${id}`,
        refresh_token: `fixture-refresh-${id}`,
        expires_in: 3600,
        user: { id, email, username: id },
      } } }
    },
  }
  const { ports: { features } } = await assembly.assembleFullMobileEnvironment({
    ...base, platform: 'android', network,
    legacySource: assembly.createAbsentLegacyIdbSlotPorts(12),
  })
  const { accounts, attachments, history, sessions: { store } } = features
  const login = async (account) => {
    const result = await accounts.service.login({ email: `${account}@example.com`, password: 'fixture-password' })
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  const assertCredentials = async (account, key) => {
    assert.equal(accounts.sessionProvider.getAccountId(), account)
    assert.equal(accounts.sessionProvider.getAccessToken(), account === null ? null : `fixture-token-${account}`)
    assert.equal(await accounts.sessionProvider.getModelApiKey(), key)
  }

  const session = (id) => ({ id, title: id, createdAt: NOW, updatedAt: NOW, messages: [] })
  const makeArchive = async (id) => {
    const bytes = utf8(`${id} original bytes`)
    const sha256 = await sha256Hex(bytes)
    const attachment = {
      id: `att:${sha256}`, name: `${id}.txt`, mimeType: 'text/plain',
      size: bytes.length, sha256, originalPath: `originals/${id}.txt`,
    }
    const messageId = `${id}-message`
    return { bytes, attachment, input: {
      document: { formatVersion: 1, requiredFeatures: [], sessions: [{
        ...session(id), rootMessageId: messageId, messages: [{
          id: messageId, role: 'user', parentId: null, content: `${id} message`, createdAt: NOW,
          attachments: [attachment],
        }],
      }] },
      originals: new Map([[attachment.id, bytes]]),
    } }
  }
  const old = await makeArchive('old-history')
  const imported = await makeArchive('b-imported')
  const append = async ({ input }) => {
    assert.deepEqual(await history.append(input), { added: 1, skipped: 0, attachments: 1 })
  }
  const assertVisible = async (viewer, ids, archives) => {
    assert.deepEqual((await store.loadSessionSummaries()).map(({ id }) => id).sort(), [...ids].sort(), viewer)
    for (const { attachment, bytes, input } of archives) {
      const [{ id }] = input.document.sessions
      const [exported] = await history.export.readSessions([id])
      assert.equal(exported?.messages[0]?.content, `${id} message`, `${viewer} reads ${id}`)
      assert.equal(exported.messages[0].attachments[0]?.id, attachment.id, `${viewer} reads attachment reference`)
      assert.equal((await attachments.port.readMeta(attachment.id))?.name, attachment.name, `${viewer} reads attachment metadata`)
      assert.deepEqual(await attachments.port.readOriginal(attachment.id), bytes, `${viewer} reads original bytes`)
    }
  }

  await assertCredentials(null, null)
  await append(old)
  // Reproduce a pre-upgrade ownership record without changing the history or the original.
  const ownership = await driver.prepare(
    'SELECT scope_id FROM account_object_ownership WHERE object_kind = ? AND object_id = ?',
  )
  const previousOwner = 'acct-a'
  const oldId = 'old-history'
  const ownerParams = ['session', oldId]
  assert.ok(await ownership.get(ownerParams))
  await (await driver.prepare(
    'UPDATE account_object_ownership SET scope_id = ? WHERE object_kind = ? AND object_id = ?',
  )).run([previousOwner, ...ownerParams])
  await assertVisible('guest', [oldId], [old])

  await login('a')
  await accounts.store.writeModelKey('acct-a', 'fixture-model-key-a')
  await assertCredentials('acct-a', 'fixture-model-key-a')
  await assertVisible('A', [oldId], [old])

  await accounts.service.logout()
  await assertCredentials(null, null)
  await login('b')
  await assertCredentials('acct-b', null)
  await accounts.store.writeModelKey('acct-b', 'fixture-model-key-b')
  await assertCredentials('acct-b', 'fixture-model-key-b')
  await assertVisible('B', [oldId], [old])
  await store.saveSession(session('b-created'))
  await append(imported)
  const allIds = [oldId, 'b-created', 'b-imported']
  await assertVisible('B after save and import', allIds, [old, imported])

  await accounts.service.logout()
  await assertCredentials(null, null)
  await assertVisible('guest after B logout', allIds, [old, imported])
  await login('a')
  await assertCredentials('acct-a', 'fixture-model-key-a')
  await assertVisible('A after B save and import', allIds, [old, imported])
  assert.equal((await store.loadSession('b-created'))?.title, 'b-created')
  assert.deepEqual(await ownership.get(ownerParams), { scope_id: previousOwner })
})

test('Android model selection uses durable SQLite across environment reassembly', async () => {
  const { base } = await createHost()
  const build = () => assembly.assembleFullMobileEnvironment({ ...base, platform: 'android' })
  const selection = {
    sourceId: 'thirdparty',
    baseUrl: 'http://127.0.0.1:9001',
    model: 'vllm-sr/auto',
    explicitModel: true,
  }

  const before = await build()
  await before.ports.features.models.selection.save(selection)
  const after = await build()

  assert.deepEqual(await after.ports.features.models.selection.read(), selection)
})

// #206: Inspect both real entrypoints without importing the Expo root (which starts host work).
const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
const { parseDualSdkLab, restrictDualSdkLabNetwork } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dualSdkLab.ts',
)
const labOrigin = 'http://127.0.0.1:8999'
const offOrigin = 'https://ordinary.invalid'

for (const name of ['Web', 'Native']) {
  test(`#207 ${name} production entrypoint never selects chat transport with a lab switch`, () => {
    const entry = layout.split(`const assemble${name}Environment = async `)[1]?.split('\nconst ')[0]
    assert.ok(entry)
    assert.match(entry, /assembleFullMobileEnvironment\(/)
    assert.doesNotMatch(entry, /setResponsesSdkEnabled|lab\?\.responses|dualSdkLab:/)
  })
}

test('#219 Web and Android production use the primary and fallback announcement feeds', () => {
  for (const name of ['Web', 'Native']) {
    const entry = layout.split(`const assemble${name}Environment = async `)[1]?.split('\nconst ')[0]
    assert.ok(entry, name)
    assert.match(entry, /announcementBaseUrls:\s*\[endpointsConfig\.download\.primaryBase, endpointsConfig\.download\.fallbackBase\]/, name)
  }
})

const assembleGateway = async ({
  platform, endpoint, lab,
  sourceId = 'thirdparty', key = 'synthetic-fixture-only', status = 200,
  routeResponder,
}) => {
  const { base } = await createHost()
  const calls = []
  const network = {
    async fetchJson({ url, method }) {
      if (method === 'POST' && new URL(url).pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              access_token: 'jwt-fixture',
              refresh_token: 'rt-fixture',
              expires_in: 3600,
              user: { id: 'acct-fixture', email: 'f@example.com', username: 'Fixture' },
            },
          },
        }
      }
      throw new Error('Unexpected JSON request in gateway fixture')
    },
    async fetchStream({ url, method, headers, body }) {
      calls.push({
        url,
        method,
        authorization: headers.authorization,
        xApiKey: headers['x-api-key'],
        anthropicVersion: headers['anthropic-version'],
        body: JSON.parse(body),
      })
      if (typeof routeResponder === 'function') {
        return routeResponder({ url, method, headers, body })
      }
      const sse = url.endsWith('/messages')
        ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_syn","type":"message","role":"assistant","model":"fixture-model","content":[],"usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"saved reply"}}\n\n' +
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        : 'data: {"type":"response.output_text.delta","delta":"saved reply"}\n\n' +
          'data: {"type":"response.completed","response":{"id":"synthetic","usage":{}}}\n\n'
      return {
        status, headers: { 'content-type': 'text/event-stream' }, hadBody: true,
        body: new ReadableStream({ start(stream) { stream.enqueue(utf8(sse)); stream.close() } }),
      }
    },
  }
  const { ports } = await assembly.assembleFullMobileEnvironment({
    ...base, platform, baseUrl: lab?.origin ?? offOrigin,
    legacySource: assembly.createAbsentLegacyIdbSlotPorts(12),
    network: lab === undefined ? network : restrictDualSdkLabNetwork(network, lab.origin),
  })
  const { features } = ports
  if (key !== null) {
    if (sourceId === 'builtin' || sourceId === 'ours') {
      await features.accounts.service.login({ email: 'f@example.com', password: 'pw' })
      await features.accounts.store.writeModelKey('acct-fixture', key)
    } else {
      await features.models.credentials.write(sourceId, key)
    }
  }
  await features.models.selection.save({
    sourceId, baseUrl: endpoint, model: 'fixture-model', explicitModel: true,
  })
  return {
    calls,
    run: async ({ history = [], question = { id: 'fixture-message', role: 'user', content: 'synthetic' } } = {}) => {
      const stream = features.chat.transport.stream({
        context: { history, sessionId: 'fixture-session', question },
        switches: { model: 'fixture-model', thinking: false, search: false },
      }, cancellation())
      const types = []
      for await (const event of stream) types.push(event.type)
      assert.ok(types.includes('message_stop'), 'synthetic stream completes through the selected transport')
      // Exercise the same post-persistence hook as production, if the transport exposes it.
      await stream.settleTerminal?.({ persisted: true, status: 'done' })
    },
  }
}

for (const platform of ['web', 'android']) {
  test(`#207 ${platform} chat is stateless Responses on every round`, async () => {
    const { calls, run } = await assembleGateway({ platform, endpoint: `${offOrigin}/v1/` })
    const firstQuestion = { id: 'first', role: 'user', content: 'first question' }
    const answer = { id: 'answer', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: 'saved reply' }] }
    const nextQuestion = { id: 'next', role: 'user', content: 'follow-up question' }
    await run({ question: firstQuestion })
    await run({ history: [firstQuestion, answer], question: nextQuestion })
    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.equal(call.url, `${offOrigin}/v1/responses`)
      assert.equal(call.method, 'POST')
      assert.equal(call.authorization, 'Bearer synthetic-fixture-only')
      assert.equal(call.body.store, false)
      assert.equal(call.body.stream, true)
      assert.equal(call.body.model, 'fixture-model')
      assert.ok(Array.isArray(call.body.input))
      assert.ok(!('previous_response_id' in call.body))
      assert.ok(!('messages' in call.body))
    }
    assert.deepEqual(calls[0].body.input, [{ role: 'user', content: 'first question' }])
    assert.deepEqual(calls[1].body.input, [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'saved reply' },
      { role: 'user', content: 'follow-up question' },
    ])
  })
}

test('#207 missing-credential or malformed-url sources fail without an outbound request, while third-party anthropic streams via /v1/messages', async () => {
  const anthropicChannel = await assembleGateway({ platform: 'android', endpoint: offOrigin, sourceId: 'anthropic' })
  await anthropicChannel.run()
  assert.equal(anthropicChannel.calls.length, 1)
  assert.equal(anthropicChannel.calls[0].url, `${offOrigin}/v1/messages`)
  assert.equal(anthropicChannel.calls[0].xApiKey, 'synthetic-fixture-only')

  const missing = await assembleGateway({ platform: 'android', endpoint: offOrigin, key: null })
  await assert.rejects(missing.run, (error) => error.kind === 'http')
  assert.deepEqual(missing.calls, [])

  const malformed = await assembleGateway({ platform: 'web', endpoint: `${offOrigin}/?redirect=true` })
  await assert.rejects(malformed.run, /responses-endpoint-unavailable/)
  assert.deepEqual(malformed.calls, [])
})

test('#207 managed builtin Responses 404 is surfaced directly without fallback, while third-party OpenAI auto-falls back to /v1/chat/completions and caches the base', async () => {
  const managed = await assembleGateway({ platform: 'android', endpoint: offOrigin, sourceId: 'builtin', status: 404 })
  await assert.rejects(managed.run, (error) => error.kind === 'http' && error.status === 404)
  assert.deepEqual(managed.calls.map(({ url }) => url), [`${offOrigin}/v1/responses`])

  const both404 = await assembleGateway({ platform: 'android', endpoint: offOrigin, sourceId: 'thirdparty', status: 404 })
  await assert.rejects(both404.run, (error) => error.kind === 'http' && error.status === 404)
  assert.deepEqual(both404.calls.map(({ url }) => url), [
    `${offOrigin}/v1/responses`,
    `${offOrigin}/v1/chat/completions`,
  ])

  const relay = await assembleGateway({
    platform: 'android',
    endpoint: 'https://relay-chat-only.invalid',
    sourceId: 'thirdparty',
    routeResponder: async ({ url }) => {
      if (url.endsWith('/v1/responses')) {
        return {
          status: 404,
          headers: { 'content-type': 'application/json' },
          hadBody: true,
          body: new ReadableStream({
            start(s) {
              s.enqueue(utf8('{"error":{"message":"Not Found"}}'))
              s.close()
            },
          }),
        }
      }
      const chatSse =
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"relay reply"},"finish_reason":null}]}\n\n' +
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":2}}\n\n' +
        'data: [DONE]\n\n'
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        hadBody: true,
        body: new ReadableStream({
          start(s) {
            s.enqueue(utf8(chatSse))
            s.close()
          },
        }),
      }
    },
  })
  await relay.run()
  await relay.run()
  assert.deepEqual(relay.calls.map(({ url }) => url), [
    'https://relay-chat-only.invalid/v1/responses',
    'https://relay-chat-only.invalid/v1/chat/completions',
    'https://relay-chat-only.invalid/v1/chat/completions',
  ])
})

test('#207 the isolated lab still rejects off-origin requests independently of production assembly', async () => {
  for (const enabled of [false, true]) {
    const lab = parseDualSdkLab('1', labOrigin, enabled ? '1' : '0', '1')
    const matching = await assembleGateway({ platform: 'android', endpoint: labOrigin, lab })
    await matching.run()
    assert.deepEqual(matching.calls.map(({ url }) => url), [`${labOrigin}/v1/responses`])

    const mismatched = await assembleGateway({ platform: 'android', endpoint: offOrigin, lab })
    await assert.rejects(mismatched.run)
    assert.deepEqual(mismatched.calls, [])
  }
})

// ═════════════════════════ ① S05：迁移接在哪、顺序、不清 BLOB

test('① S05 迁移：保护点先于读 BLOB，阶段顺序单调，remaining=0 收口（调用计数 > 0）', async () => {
  const { driver, files } = await createHost()
  await seedLegacyFileObject(driver, 'att-1', utf8('老用户的原件字节'))
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  const stages = []
  let createCalls = 0
  let verifyCalls = 0
  const protection = {
    async create() {
      createCalls += 1
      return { checkpointId: 'cp-1' }
    },
    async verify(checkpointId) {
      verifyCalls += 1
      return checkpointId === 'cp-1'
    },
  }

  const result = await assembly.wireBootFileObjectsMigration({
    driver,
    store,
    files,
    protection,
    scopeId: SCOPE,
    now: () => NOW,
    onStage: (stage) => stages.push(stage),
  })

  assert.ok(createCalls > 0, '操作前保护点必须被真实创建（计数 > 0）')
  assert.ok(verifyCalls > 0, '保护点必须被独立校验')
  assert.deepEqual(
    stages.slice(0, 3),
    ['detect-pending', 'protection-checkpoint', 'read-legacy-bytes'],
    '顺序硬约束：先数待迁行 → 建并经校验保护点 → 才读旧 BLOB',
  )
  assert.equal(result.pendingBefore, 1)
  assert.equal(result.migrated, 1)
  assert.equal(result.remaining, 0, 'remaining=0 ⇒ 不再下一轮')
  assert.equal(result.rounds, 1)
  assert.equal(result.legacyBytesCleared, 0, '迁移本身绝不清 BLOB')
})

test('① S05 迁移：同一次启动不清 BLOB（旧 bytes 一个字节没动、storage_path 已写）', async () => {
  const { driver, files } = await createHost()
  const original = utf8('兼容窗口内的唯一副本')
  await seedLegacyFileObject(driver, 'att-keep', original)
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  const result = await assembly.wireBootFileObjectsMigration({
    driver,
    store,
    files,
    protection: { create: async () => ({ checkpointId: 'cp-2' }), verify: async () => true },
    scopeId: SCOPE,
    now: () => NOW,
  })
  assert.equal(result.legacyBytesCleared, 0)

  const row = await (
    await driver.prepare('SELECT bytes, storage_path FROM file_objects WHERE attachment_id = ?')
  ).get(['att-keep'])
  assert.ok(row.storage_path !== null && row.storage_path !== undefined, '迁出后必须写上 storage_path')
  assert.ok(row.bytes instanceof Uint8Array, '旧 BLOB 列必须还在（兼容窗口内不许删）')
  assert.deepEqual(Buffer.from(row.bytes), Buffer.from(original), '旧 BLOB 必须逐字节不变')
})

test('① S05 顺序守卫：schema 之前调用 ⇒ 装配失败关闭（schema-not-applied）', async () => {
  const driver = createMemorySqliteDriver() // 故意不 applySqliteSchema
  const files = createMemoryFilePort()
  const store = createContentAddressedStore({ files, now: () => NOW, hash: sha256Hex })

  await assert.rejects(
    () =>
      assembly.wireBootFileObjectsMigration({
        driver,
        store,
        files,
        protection: { create: async () => ({ checkpointId: 'cp' }), verify: async () => true },
        scopeId: SCOPE,
      }),
    (error) => {
      assert.equal(error.name, 'WireAssemblyError')
      assert.equal(error.reason, 'schema-not-applied', '必须报「schema 还没跑」，不是含糊的启动失败')
      return true
    },
  )
})

test('① S05 失败关闭：有旧 BLOB 待迁但缺 store ⇒ 拒绝启动并给真实原因', async () => {
  const { driver, files } = await createHost()
  await seedLegacyFileObject(driver, 'att-nostore', utf8('没人接的内容寻址仓'))

  await assert.rejects(
    () =>
      assembly.wireBootFileObjectsMigration({
        driver,
        store: undefined,
        files,
        protection: { create: async () => ({ checkpointId: 'cp' }), verify: async () => true },
        scopeId: SCOPE,
      }),
    (error) => {
      assert.equal(error.reason, 'assembly-unavailable')
      assert.match(error.message, /内容寻址仓/)
      assert.match(error.message, /1 行/)
      return true
    },
  )

  // 装配入口同样失败关闭：同一份库里还有待迁行、却没注入 durableFiles。
  const host = await createHost()
  await seedLegacyFileObject(host.driver, 'att-nostore-2', utf8('同上'))
  await assert.rejects(
    () => assembly.assembleFullMobileEnvironment({ ...host.base, durableFiles: undefined }),
    /内容寻址仓|durableFiles/,
  )
})

test('① S05 装配顺序：迁移排在所有 session repository 读路径之前（真装配 · 真 SQL 序）', { timeout: 10000 }, async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  const sqlLog = []
  /** 记录每一条 prepare 的 SQL，用来证明「谁先跑」不是靠注释相信。 */
  const instrumented = {
    exec: async (sql) => {
      sqlLog.push(sql)
      return await driver.exec(sql)
    },
    prepare: async (sql) => {
      sqlLog.push(sql)
      return await driver.prepare(sql)
    },
    transaction: (work) => driver.transaction(work),
    close: () => driver.close(),
  }
  const files = createMemoryFilePort()
  await seedLegacyFileObject(driver, 'att-boot', utf8('启动时就该被迁出的原件'))

  const events = []
  const listing = Promise.withResolvers()
  const releaseListing = Promise.withResolvers()
  const schedulerStarted = Promise.withResolvers()
  let timerRegistered = false
  const list = files.list
  files.list = async (prefix) => {
    if (timerRegistered) {
      listing.resolve()
      await releaseListing.promise
    }
    return list(prefix)
  }
  let env
  const assembled = assembly.assembleFullMobileEnvironment({
    platform: 'ios',
    driver: instrumented,
    durableFiles: files,
    network: createMemoryNetworkPort(),
    secureStore: createMemorySecureStore(),
    files,
    adapters: createMemoryPlatformAdapters(),
    baseUrl: 'https://consume.example.com',
    // 墓碑读口是装配的必填能力：不传就不是「本机没删过什么」，而是「读不出来」（失败关闭）
    readTombstones: noTombstones,
    schedulerTimer: { every() { timerRegistered = true; return () => {} } },
    onWireEvent: (event) => {
      events.push(event)
      if (event === 'scheduler:started') schedulerStarted.resolve()
    },
  }).then((environment) => { env = environment })
  try {
    await Promise.race([
      assembled.then(() => listing.promise),
      listing.promise,
      schedulerStarted.promise.then(() => assert.fail('scheduler finished before reaching the blocked listing')),
    ])
    // The repository listing stays blocked while the environment promise settles.
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(env?.ports, 'backup listing must not block boot')
    assert.ok(!events.includes('scheduler:started'), 'scheduler startup still awaits its initial check')
    const row = await (
      await driver.prepare('SELECT storage_path FROM file_objects WHERE attachment_id = ?')
    ).get(['att-boot'])
    assert.ok(row.storage_path != null, 'boot must await file migration before starting the scheduler')
  } finally {
    releaseListing.resolve()
    await assembled
  }
  await schedulerStarted.promise

  const firstFileObjects = sqlLog.findIndex((sql) => /file_objects/i.test(sql))
  const firstSessions = sqlLog.findIndex((sql) => /\bsessions\b/i.test(sql))
  assert.ok(firstFileObjects >= 0, '迁移必须真的访问 file_objects')
  assert.ok(firstSessions >= 0, '装配里总会有读 sessions 的路径')
  assert.ok(
    firstFileObjects < firstSessions,
    `迁移（file_objects）必须排在读 sessions 之前：file_objects@${firstFileObjects} / sessions@${firstSessions}`,
  )
  assert.ok(events.includes('migration:pending'), '迁移的探测阶段必须被上报')
  assert.ok(events.includes('scheduler:started'), '释放备份目录读取后调度器必须完成启动')
})

test('#280 scheduler registration failure is logged while boot succeeds', { timeout: 10000 }, async (t) => {
  const { base } = await createHost()
  const warned = Promise.withResolvers()
  const warn = console.warn
  t.mock.method(console, 'warn', (message, fields) => {
    if (message === '[boot] 自动备份调度启动失败') {
      warned.resolve(fields)
    } else {
      warn(message, fields)
    }
  })
  const env = await assembly.assembleFullMobileEnvironment({
    ...base,
    schedulerTimer: { every() { throw new Error('timer registration failed') } },
  })
  assert.ok(env.ports)
  assert.deepEqual(await warned.promise, { reason: 'timer registration failed' })
})

test('① S05 装配失败关闭：没注入墓碑读口（readTombstones）⇒ 拒绝装配并点名它', async () => {
  // 负向对照（本用例就是负向的那一半）：
  //   「没注入读口」曾被当成「本机一条都没删过」—— 于是恢复判定照空集继续跑，
  //   删除过的记录被迁回来、用户以为删掉的东西复活。正确的做法是**拒绝启动**：
  //   没有墓碑读口就没有「谁被删过」的事实来源，失败关闭比猜一个空集安全。
  const { base } = await createHost()
  // 主库里有待迁旧 BLOB ⇒ 装配期一定会走「操作前保护点」（保护点要覆盖墓碑快照）。
  await seedLegacyFileObject(base.driver, 'att-no-tombstones', utf8('有旧数据就必须过保护点'))

  let thrown
  await assert.rejects(
    () =>
      assembly.assembleFullMobileEnvironment({
        platform: base.platform,
        driver: base.driver,
        durableFiles: base.durableFiles,
        network: base.network,
        secureStore: base.secureStore,
        files: base.files,
        adapters: base.adapters,
        baseUrl: base.baseUrl,
        // 故意不传 readTombstones
      }),
    (error) => {
      thrown = error
      return true
    },
    '缺墓碑读口时装配必须失败关闭，不许装配出一套「读不到删除记录」的运行环境',
  )

  // ① 失败档位要有分类码，不是一句含糊的「启动失败」
  assert.equal(thrown.code, 'protection-unavailable', `必须是保护点不可得，实际：${thrown.code}`)
  // ② 原因必须**点名**缺的那件能力（grep readTombstones 就能定位到注入点）
  assert.match(thrown.message, /readTombstones/, '原因必须点名 readTombstones')
  assert.match(thrown.message, /旧墓碑/, '原因必须说清是墓碑读不出来，而不是「没有删除」')
})

// ═════════════════════════ ② S07-L3：调度器 + 执行器

const manifestOf = (id, generation = 1) => ({
  formatVersion: 1,
  schemaVersion: 1,
  backupId: id,
  parentBackupId: null,
  generation,
  scopeId: SCOPE,
  snapshotRevision: 1,
  lastDurableSequence: 2,
  recordCounts: { documents: 1, attachments: 0, bytes: 12 },
  objects: [{ id: 'doc-1', sha256: 'a'.repeat(64), dependsOn: [] }],
  dependencies: [],
  counts: { documents: 1, attachments: 0 },
  encrypted: true,
  encryption: { keyVersion: 1 },
  id,
})

const createFakeBackupAdapter = ({ failCreate = false } = {}) => {
  const state = { createCalls: 0, listCalls: 0, created: [] }
  return {
    state,
    adapter: {
      async createBackupSet(input) {
        state.createCalls += 1
        if (failCreate) {
          return { ok: false, reason: 'write-failed', detail: '磁盘满（用例造的失败）' }
        }
        const id = `bk-${state.createCalls}`
        const manifest = manifestOf(id, state.createCalls)
        state.created.push({ id, manifest, documents: input.documents.length })
        return {
          ok: true,
          id,
          manifest,
          encrypted: true,
          paths: { main: '', attachments: null, manifest: '', status: '' },
        }
      },
      async listBackupSets() {
        state.listCalls += 1
        return {
          ok: true,
          sets: state.created.map((created) => ({
            id: created.id,
            createdAt: NOW,
            manifestPath: `backups/${created.id}/manifest.json`,
            encrypted: true,
            documents: 1,
            attachments: 0,
            bytes: 12,
            complete: true,
            problems: [],
          })),
          rejected: [],
        }
      },
      async pruneByRetention() {
        return { ok: true, removed: [] }
      },
    },
  }
}

const createSchedulerHarness = ({ failCreate = false } = {}) => {
  const { adapter, state } = createFakeBackupAdapter({ failCreate })
  const facts = { durableSeq: 0, revision: 1 }
  const memory = { state: null }
  const ticks = []
  const events = []
  const active = new Set()
  const wired = assembly.createProductionBackupScheduler({
    adapter,
    readScopeId: () => SCOPE,
    readRevision: async () => facts.revision,
    journalFor: () => ({
      scopeId: SCOPE,
      durableResumePoint: async () =>
        facts.durableSeq === 0
          ? null
          : { seq: facts.durableSeq, revision: 1, opId: 'op-1', objectId: 'session:s-1', at: NOW },
      appendWithMainWrite: async () => {
        throw new Error('调度用例不写 L2 日志')
      },
      append: async () => {
        throw new Error('调度用例不写 L2 日志')
      },
      replay: async () => [],
    }),
    buildInput: async () => ({ documents: [{ id: 'doc-1', body: '{"sessions":[]}' }] }),
    lifecycle: {
      onActive: (run) => {
        active.add(run)
        run() // 真实端口订阅时会立刻回调一次当前快照
        return () => active.delete(run)
      },
      onInactive: () => () => {},
    },
    timer: {
      every: (ms, run) => {
        ticks.push({ ms, run })
        return () => {}
      },
    },
    readState: async () => memory.state,
    writeState: async (next) => {
      memory.state = next
    },
    now: () => NOW,
    onEvent: (event, fields) => events.push({ event, fields }),
  })
  return { wired, adapterState: state, facts, memory, ticks, events }
}

test('② S07-L3：有已确认落盘的新写入才触发；写一次只备一次（调度器 + 执行器都被真调用）', async () => {
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const harness = createSchedulerHarness()
    await harness.wired.scheduler.start() // 第一次 tick：durableSeq=0 ⇒ 不触发
    assert.equal(harness.adapterState.createCalls, 0, '没有已确认落盘的写入时不许备份（不备空数据）')
    assert.equal(harness.memory.state, null, '没跑就不该写成功状态')

    harness.facts.durableSeq = 3
    const first = await harness.wired.scheduler.tick()
    assert.equal(first.decision.reason, 'first-backup')
    assert.equal(first.ran, true)
    assert.equal(harness.adapterState.createCalls, 1, '执行器必须真的落下一次备份')
    assert.equal(harness.memory.state.coveredWriteSeq, 3, '成功才推进 coveredWriteSeq')

    const second = await harness.wired.scheduler.tick()
    assert.equal(second.ran, false, '没有新写入就不再备第二份')
    assert.equal(second.decision.reason, 'no-new-writes')
    assert.equal(harness.adapterState.createCalls, 1)
    assert.equal(harness.ticks.length, 1, '定时器端口被注册一次（前端活跃期靠它 tick）')
  } finally {
    console.warn = realWarn
  }
})

test('② S07-L3：备份失败不推进 coveredWriteSeq（只记 lastFailure）', async () => {
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const harness = createSchedulerHarness({ failCreate: true })
    await harness.wired.scheduler.start()
    harness.facts.durableSeq = 2
    const result = await harness.wired.scheduler.tick()
    assert.equal(result.ran, true)
    assert.equal(result.run.ok, false)
    assert.equal(harness.memory.state.coveredWriteSeq, null, '失败绝不许推进「覆盖到哪」')
    assert.equal(harness.memory.state.lastSuccessAt, null)
    assert.match(String(harness.memory.state.lastFailure?.reason), /create-write-failed/)
    assert.ok(
      harness.events.some((entry) => entry.event === 'backup-scheduler-run-failed'),
      '失败必须上报（事件出口）',
    )
  } finally {
    console.warn = realWarn
  }
})

test('② S07-L3：错过窗口必须上报（不静默）', async () => {
  const realWarn = console.warn
  const warned = []
  console.warn = (...args) => warned.push(args)
  try {
    const harness = createSchedulerHarness()
    harness.memory.state = {
      lastSuccessAt: NOW - 3 * DAY, // 三天没成功过 —— 进程被杀后定时器不会补跑
      coveredWriteSeq: 1,
      lastAttemptAt: NOW - 3 * DAY,
      lastFailure: null,
    }
    await harness.wired.scheduler.start()
    const missed = harness.events.filter((entry) => entry.event === 'backup-scheduler-missed-window')
    assert.equal(missed.length, 1, '错过窗口必须在启动时被识别并上报')
    assert.ok(missed[0].fields.windows >= 1, '要报「错过几个窗口」，不是一句「已开启」')
    assert.ok(
      warned.some((args) => String(args[0]).includes('missed-window')),
      '同时要留一条可 grep 的日志',
    )
  } finally {
    console.warn = realWarn
  }
})

test('#262 production scheduler writes a restorable full snapshot', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  const { base } = await createHost(driver)
  let tick
  const { ports: { features } } = await assembly.assembleFullMobileEnvironment({
    ...base, platform: 'android', legacySource: assembly.createAbsentLegacyIdbSlotPorts(12),
    adapters: {
      ...base.adapters,
      lifecycle: {
        ...base.adapters.lifecycle,
        subscribe: (listener) => { listener({ visibility: 'foreground', at: NOW }); return () => {} },
      },
    },
    schedulerTimer: { every: (_interval, run) => { tick = run; return () => {} } },
  })
  const { history, dataProtection, attachments } = features
  const originals = utf8('scheduled original')
  const assetBytes = utf8('scheduled asset')
  const sha256 = await sha256Hex(originals)
  const attachment = {
    id: `att:${sha256}`, name: 'scheduled.txt', mimeType: 'text/plain',
    size: originals.length, sha256, originalPath: 'originals/scheduled.txt',
  }
  const sessionId = 'scheduled-session'
  await history.append({
    document: { formatVersion: 1, requiredFeatures: [], sessions: [{
      id: sessionId, title: 'Scheduled', rootMessageId: 'scheduled-message', createdAt: NOW, updatedAt: NOW,
      messages: [{ id: 'scheduled-message', role: 'user', parentId: null, content: 'Scheduled',
        createdAt: NOW, attachments: [attachment] }],
    }] },
    originals: new Map([[attachment.id, originals]]),
  })
  const session = await features.sessions.store.loadSession(sessionId)
  await features.sessions.store.saveSession({ ...session, title: 'Scheduled edited' })
  const run = async (sql, params = []) => (await driver.prepare(sql)).run(params)
  const get = async (sql, params = []) => (await driver.prepare(sql)).get(params)
  await run('INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
    ['scheduled-draft', sessionId, 'draft contents', '[]', NOW, 1])
  await run('INSERT INTO session_memory (session_id, memory_key, content, derived_summary, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
    [sessionId, 'scheduled-memory', 'memory contents', null, NOW, 1])
  await run('INSERT INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
    ['scheduled-asset', assetBytes, 'text/plain', NOW, 1])

  const existing = new Set((await dataProtection.catalog.list()).map(({ id }) => id))
  assert.equal(typeof tick, 'function')
  tick()
  const deadline = Date.now() + 5000
  let point
  while (Date.now() < deadline) {
    point = (await dataProtection.catalog.list()).find(({ id, valid }) => valid && !existing.has(id))
    if (point !== undefined) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(point, 'scheduler must commit a recovery point')
  assert.equal((await dataProtection.catalog.preview(point.id)).counts.sessions, 1)

  await run('DELETE FROM drafts WHERE draft_key = ?', ['scheduled-draft'])
  await run('DELETE FROM session_memory WHERE session_id = ?', [sessionId])
  await run('DELETE FROM app_assets WHERE key = ?', ['scheduled-asset'])
  const restored = await dataProtection.restore.restore(point.id)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal((await get('SELECT text FROM drafts WHERE draft_key = ?', ['scheduled-draft'])).text, 'draft contents')
  assert.equal((await get('SELECT content FROM session_memory WHERE session_id = ?', [sessionId])).content, 'memory contents')
  assert.deepEqual(new Uint8Array((await get('SELECT bytes FROM app_assets WHERE key = ?', ['scheduled-asset'])).bytes), assetBytes)
  assert.deepEqual(await attachments.port.readOriginal(attachment.id), originals)
})

// ═════════════════════════ ③ S07-L2：日志与主记录同事务

test('③ S07-L2：saveSession 走 appendWithMainWrite —— 日志写不进去时主记录一起回滚', async () => {
  const { driver } = await createHost()
  // 与生产同一份口径：会话仓储与日志事务都走 **revision 包装驱动**（同连接、可重入事务）。
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  const db = revision.driver
  const baseStore = createMobileSessionStore(db, { now: () => NOW })
  const realLogStore = assembly.createSqlOperationLogStore(db, () => NOW)
  let failWrite = false
  let opSeq = 0
  const logStore = {
    read: (key) => realLogStore.read(key),
    write: async (key, value) => {
      if (failWrite) {
        throw new Error('日志写失败（用例）')
      }
      await realLogStore.write(key, value)
    },
  }
  const log = createOperationLog(SCOPE, {
    store: logStore,
    checksum: sha256Text,
    transaction: async (run) => await db.transaction(async () => await run()),
  })
  const journaled = assembly.createJournaledSessionStore({
    store: baseStore,
    journalFor: () => log,
    readScopeId: () => SCOPE,
    readRevision: async () => 1,
    newOpId: () => (opSeq += 1) && `op-${opSeq}`,
    now: () => NOW,
  })

  // ① 日志写失败 ⇒ 主记录必须一起回滚（同事务，不是「先写主记录再补日志」）。
  failWrite = true
  await assert.rejects(
    () => journaled.saveSession({ id: 's-1', title: 't', createdAt: 1, updatedAt: 2, messages: [] }),
    /日志写失败/,
  )
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 0, '主记录必须回滚')
  assert.deepEqual(await log.replay(), [], '日志里不许留下任何已提交条目')

  // ② 日志写得进去 ⇒ 两者一起可见，且能从日志恢复到「最近确认持久化的位置」。
  failWrite = false
  await journaled.saveSession({ id: 's-1', title: 't', createdAt: 1, updatedAt: 2, messages: [] })
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 1)
  const replayed = await log.replay()
  assert.equal(replayed.length, 1, '一次核心写入 = 一条 L2 条目')
  assert.equal(replayed[0].objectId, 'session:s-1')
  assert.equal(replayed[0].seq, 1)
  const resume = await log.durableResumePoint()
  assert.equal(resume.seq, 1, 'durableResumePoint 就是备份的 lastDurableSequence 来源')

  // ③ deleteSession 同一条路（不是只有 save 走日志）。
  await journaled.deleteSession('s-1')
  assert.equal(await countRows(db, 'SELECT id FROM sessions WHERE id = ?', ['s-1']), 0)
  assert.equal((await log.replay()).length, 2)

  const interrupted = {
    id: 'recovery-race', title: 'Recovery', createdAt: 1, updatedAt: 2,
    messages: [{ id: 'reply', role: 'assistant', status: 'streaming', blocks: [], createdAt: 2 }],
  }
  await journaled.saveSession(interrupted)
  await (await db.prepare('UPDATE messages SET status = ? WHERE session_id = ?')).run(['done', interrupted.id])
  assert.deepEqual(await journaled.loadInterruptedReplySessionIds(), [interrupted.id])
  const snapshot = await journaled.loadSession(interrupted.id)
  const recovered = { ...snapshot, messages: [{ ...snapshot.messages[0], status: 'stopped' }] }
  const terminal = { ...snapshot, messages: [{ ...snapshot.messages[0], status: 'done' }] }
  await journaled.saveSession(terminal)
  assert.equal(await journaled.saveRecoveredSession(snapshot, recovered, () => true), false)
  assert.deepEqual(await journaled.loadSession(interrupted.id), terminal)
  await journaled.deleteSession(interrupted.id)
  assert.equal(await journaled.saveRecoveredSession(snapshot, recovered, () => true), false)
  assert.equal(await journaled.loadSession(interrupted.id), undefined)
  assert.equal((await log.replay()).length, 5, 'stale recovery must roll back its journal entry')

  await journaled.saveSession(interrupted)
  assert.equal(await journaled.saveRecoveredSession(snapshot, recovered, () => false), false)
  assert.equal((await log.replay()).length, 6, 'active streams must not be journaled as recovered')
  assert.equal(await journaled.saveRecoveredSession(snapshot, recovered, () => true), true)
  assert.deepEqual(await journaled.loadSession(interrupted.id), recovered)
  assert.equal((await log.replay()).length, 7)
})

test('Expo Web production session store commits through persistent SQLite without waiting on itself', async () => {
  const { base } = await createHost()
  let snapshot = null
  let writes = 0
  let hold = false
  let monitored = false
  let failJournalWrite = false
  let journalWriteFailures = 0
  const driver = createPersistentSqliteDriver({
    async load() { return snapshot },
    async save(text) { snapshot = text; writes += 1 },
  }, {
    // Probe ownership only; real localTail serialization remains in the production driver.
    locks: { async request(_name, _options, work) {
      assert.equal(hold, false, 'persistent driver must serialize same-connection work')
      hold = true
      try { return await work() } finally { hold = false }
    } },
  })
  const underTest = {
    ...driver,
    exec(sql) {
      assert.ok(!monitored || !hold, `production session save attempted guarded base exec (${sql.startsWith('CREATE TABLE') ? 'create-table' : sql.startsWith('CREATE INDEX') ? 'create-index' : 'other'})`)
      return driver.exec(sql)
    },
    transaction(work) {
      // Turn the same-connection raw nested-write deadlock into a deterministic
      // error in this single-caller test, before putting anything in the queue.
      // Real concurrent access is exercised separately without this probe.
      assert.ok(!monitored || !hold, 'production session save attempted nested base transaction')
      return driver.transaction(async (tx) => work({
        ...tx,
        async prepare(sql) {
          const stmt = await tx.prepare(sql)
          if (!/^INSERT\s.+\bINTO\s+settings\b/i.test(sql)) return stmt
          return {
            ...stmt,
            async run(params) {
              if (failJournalWrite && String(params?.[0] ?? '').includes(':oplog:')) {
                journalWriteFailures += 1
                throw new Error('fixture journal write failed')
              }
              return await stmt.run(params)
            },
          }
        },
      }))
    },
  }
  await applySqliteSchema(underTest, { now: () => NOW })
  const env = await assembly.assembleFullMobileEnvironment({
    ...base,
    legacySource: assembly.createAbsentLegacyIdbSlotPorts(1),
    driver: underTest,
  })
  const store = env.ports.features.sessions.store
  const session = { id: 'web-journal-round', title: 'Web journal round', createdAt: NOW, updatedAt: NOW, messages: [] }
  const before = writes
  monitored = true
  let deadline
  try {
    await Promise.race([
      store.saveSession(session),
      new Promise((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error(`Web production session save hung (snapshotWriteHeld=${hold})`)), 2000)
      }),
    ])
  } finally {
    clearTimeout(deadline)
    monitored = false
  }
  assert.equal(hold, false)
  assert.equal(writes - before, 1, 'session and journal must share a single durable snapshot write')
  assert.equal((await store.loadSession(session.id))?.title, session.title)
  const durableBeforeFailure = snapshot
  const rejected = { ...session, id: 'web-journal-rejected', title: 'Not committed' }
  failJournalWrite = true
  await assert.rejects(() => store.saveSession(rejected), /fixture journal write failed/)
  assert.equal(journalWriteFailures, 1)
  assert.equal(hold, false)
  assert.equal(snapshot, durableBeforeFailure, 'journal failure must not alter the durable snapshot')
  assert.equal(await store.loadSession(rejected.id), undefined, 'rollback must also discard the in-memory session')
  const reopened = createPersistentSqliteDriver({ async load() { return snapshot }, async save() { assert.fail('unexpected reopened write') } }, { locks: null })
  const persisted = await (await reopened.prepare('SELECT id FROM sessions WHERE id = ?')).get([session.id])
  assert.equal(persisted?.id, session.id)
  const ownership = await (await reopened.prepare('SELECT scope_id FROM account_object_ownership WHERE object_id = ?')).all([session.id])
  assert.equal(ownership.length, 1, 'ownership must share the persisted snapshot')
  assert.ok(ownership[0]?.scope_id)
  const rejectedOwnership = await (await reopened.prepare('SELECT scope_id FROM account_object_ownership WHERE object_id = ?')).all([rejected.id])
  assert.deepEqual(rejectedOwnership, [], 'failed journal must also roll back ownership claim')
  // settings is the real SQL operation-log store; assert the durable state rather than cached replay.
  const settings = await (await reopened.prepare('SELECT * FROM settings')).all()
  assert.ok(settings.some((row) => JSON.stringify(row).includes(`session:${session.id}`)), 'journal entry must share the persisted snapshot')
})

// ═════════════════════════ ④ L1：一致性读

test('④ L1：快照采集走 readConsistent（同一个读事务），不再在事务外读 revision', async () => {
  const { driver } = await createHost()
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  let consistentCalls = 0
  let plainReadCalls = 0
  const spyRevision = {
    ...revision,
    readConsistent: async (work) => {
      consistentCalls += 1
      return await revision.readConsistent(work)
    },
    read: async () => {
      plainReadCalls += 1
      return await revision.read()
    },
  }

  let guardRanInsideTransaction = false
  const snapshot = assembly.createConsistentSnapshotPort({
    revision: spyRevision,
    guard: async (run) => {
      // 采集动作必须发生在**读事务里**（驱动自己知道「当前在事务中」）。
      assert.equal(revision.inTransaction(), true, '采集必须跑在 readConsistent 的读事务里')
      guardRanInsideTransaction = true
      await run()
    },
    listPoints: async () => [{ id: 'pt-1' }],
    now: () => NOW,
  })

  const captured = await snapshot.capture('before-restore')
  assert.equal(consistentCalls, 1, '采集必须走 readConsistent')
  assert.equal(guardRanInsideTransaction, true)
  assert.equal(plainReadCalls, 0, '装配层不再在事务外单独读一次 revision 当判据')
  assert.equal(captured.snapshotId, 'pt-1')
})

test('⑤ built-in multi-turn continuation keeps X-Jingluo-Context-Version and Branch-ID stable across turns and auto_title rename', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  const { base } = await createHost(driver)
  const consumeOrigin = new URL(globalThis.__ENDPOINTS__.consume.baseUrl).origin
  const calls = []
  const nodeOwners = new Map()
  let responseSeq = 0

  const network = {
    async fetchJson({ url, method }) {
      const pathname = new URL(url).pathname
      if (method === 'POST' && pathname === '/api/v1/auth/login') {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              access_token: 'jwt-cont-user',
              refresh_token: 'rt-cont-user',
              expires_in: 3600,
              user: { id: 'acct-cont-1', email: 'cont@example.com', username: 'ContUser' },
            },
          },
        }
      }
      if (method === 'GET' && pathname === '/v1/models') {
        return {
          status: 200,
          headers: {},
          data: { data: [{ id: 'deepseek-v4.1-flash', object: 'model' }] },
        }
      }
      if (method === 'GET' && pathname.startsWith('/api/v1/usage')) {
        return { status: 200, headers: {}, data: { code: 0, data: null } }
      }
      throw new Error(`Unexpected JSON request: ${method} ${url}`)
    },
    async fetchStream({ url, method, headers, body }) {
      const parsed = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body))
      const convId = headers['X-Jingluo-Conversation-ID']
      const branchId = headers['X-Jingluo-Branch-ID']
      const ctxVer = headers['X-Jingluo-Context-Version']
      const ownerHash = await sha256Text(`acct-cont-1:grp-1:${convId}:${branchId}:${ctxVer}`)
      calls.push({ url, method, headers: { ...headers }, body: parsed, ownerHash })

      if (parsed.previous_response_id !== undefined) {
        const expectedOwner = nodeOwners.get(parsed.previous_response_id)
        if (expectedOwner !== ownerHash) {
          return {
            status: 403,
            headers: { 'content-type': 'application/json' },
            hadBody: true,
            body: new ReadableStream({
              start(stream) {
                stream.enqueue(utf8(JSON.stringify({
                  error: { type: 'permission_error', message: 'incremental context belongs to another user' },
                })))
                stream.close()
              },
            }),
          }
        }
      }

      const responseId = `resp-${++responseSeq}`
      nodeOwners.set(responseId, ownerHash)
      const sse =
        `data: ${JSON.stringify({ type: 'response.created', response: { id: responseId } })}\n\n` +
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: `reply-${responseSeq}` })}\n\n` +
        `data: ${JSON.stringify({ type: 'response.completed', response: { id: responseId, usage: {} } })}\n\n`
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        hadBody: true,
        body: new ReadableStream({
          start(stream) {
            stream.enqueue(utf8(sse))
            stream.close()
          },
        }),
      }
    },
  }

  const env = await assembly.assembleFullMobileEnvironment({
    ...base,
    platform: 'android',
    baseUrl: consumeOrigin,
    network,
    legacySource: assembly.createAbsentLegacyIdbSlotPorts(12),
  })
  const { accounts, models, sessions: { store }, chat } = env.ports.features
  const loginRes = await accounts.service.login({ email: 'cont@example.com', password: 'pw' })
  assert.equal(loginRes.ok, true)
  await accounts.store.writeModelKey('acct-cont-1', 'sk-cont-managed-1')
  await models.selection.save({
    sourceId: 'builtin',
    baseUrl: `${consumeOrigin}/v1`,
    model: 'deepseek-v4.1-flash',
    explicitModel: true,
  })

  const sessionId = 'session-cont-403-check'
  const u1 = { id: 'u1', role: 'user', content: 'Turn 1 question' }
  const a1 = { id: 'a1', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: 'reply-1' }] }
  const u2 = { id: 'u2', role: 'user', content: 'Turn 2 follow-up' }
  const a2 = { id: 'a2', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: 'reply-2' }] }
  const u3 = { id: 'u3', role: 'user', content: 'Turn 3 follow-up' }

  const runTurn = async (history, question, replyId) => {
    const stream = chat.transport.stream({
      context: { history, sessionId, question, replyId },
      switches: { model: 'deepseek-v4.1-flash', thinking: false, search: false },
    }, cancellation())
    const events = []
    for await (const event of stream) events.push(event)
    assert.ok(events.some((e) => e.type === 'message_stop'), `round ${replyId} should complete without 403`)
    await stream.settleTerminal?.({ persisted: true, status: 'done' })
  }

  await store.saveSession({
    id: sessionId, title: '新对话', createdAt: NOW, updatedAt: NOW, rootMessageId: u1.id, messages: [],
  })
  await runTurn([], u1, a1.id)
  // Simulate auto_title renaming the session right after Turn 1 completes.
  await store.renameSession(sessionId, '自动生成的标题')
  await runTurn([u1, a1], u2, a2.id)
  await runTurn([u1, a1, u2, a2], u3, 'a3')

  assert.equal(calls.length, 3)
  assert.equal(calls[0].body.previous_response_id, undefined)
  assert.equal(calls[1].body.previous_response_id, 'resp-1')
  assert.equal(calls[2].body.previous_response_id, 'resp-2')
  assert.equal(calls[1].body.input.length, 1, 'Turn 2 sends incremental input only')
  assert.equal(calls[2].body.input.length, 1, 'Turn 3 sends incremental input only')
  for (const call of calls) {
    assert.equal(call.headers['X-Jingluo-Conversation-ID'], sessionId)
    assert.equal(call.headers['X-Jingluo-Branch-ID'], a1.id)
    assert.equal(call.headers['X-Jingluo-Context-Version'], '1')
    assert.equal(call.ownerHash, calls[0].ownerHash)
  }
})

test('⑥ S05 迁移保护点：老库含缺原件/脏摘要历史附件时不锁死启动，仍创建并校验真实保护点且完成 BLOB 迁出', async () => {
  const { base, driver } = await createHost()
  const originalBytes = utf8('2.0.2 legacy attachment bytes with stale meta')
  const realSha256 = await sha256Hex(originalBytes)

  // 1) 写入一条带两个附件引用的历史会话：
  //    - att-dirty：file_objects.storage_path IS NULL 且 attachment_meta 的 size/sha256 与真实原件不符；
  //    - att-missing：消息引用存在，但旧版隔离/缺失导致无 meta 且无 file_objects 原件。
  const seedStore = createMobileSessionStore(driver)
  await seedStore.saveSession({
    id: 's-legacy-att',
    title: '旧版带附件会话',
    rootMessageId: 'm-u1',
    createdAt: NOW,
    updatedAt: NOW,
    messages: [
      {
        id: 'm-u1',
        role: 'user',
        content: '查看附件',
        createdAt: NOW,
        files: [
          { id: 'att-dirty', name: 'dirty.txt', size: 999999, isImage: false, mimeType: 'text/plain' },
          { id: 'att-missing', name: 'quarantined.pdf', size: 1234, isImage: false, mimeType: 'application/pdf' },
        ],
      },
    ],
  })
  await (
    await driver.prepare('UPDATE attachment_meta SET size = ?, payload = ? WHERE id = ?')
  ).run([999999, JSON.stringify({ sha256: '0'.repeat(64) }), 'att-dirty'])
  await (
    await driver.prepare(
      'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
  ).run(['att-dirty', '0'.repeat(64), 999999, 'text/plain', originalBytes, NOW])

  const events = []
  const env = await assembly.assembleFullMobileEnvironment({
    ...base,
    platform: 'android',
    onWireEvent: (event, fields) => events.push({ event, fields }),
  })

  // 启动必须成功，并真实创建并校验保护点
  const protectionEvent = events.find((e) => e.event === 'migration:protection')
  assert.ok(protectionEvent?.fields?.checkpointId, '必须真实创建保护点并产出 checkpointId')
  const points = await env.ports.features.dataProtection.catalog.list()
  const verified = points.find((p) => p.id === protectionEvent.fields.checkpointId)
  assert.ok(verified && verified.valid === true && verified.state === 'committed', '保护点必须独立校验通过')

  // att-dirty 必须完成 CAS 迁出并纠正投影列，且旧 BLOB 保持不变
  const row = await (
    await driver.prepare('SELECT storage_path, sha256, byte_length, bytes FROM file_objects WHERE attachment_id = ?')
  ).get(['att-dirty'])
  assert.ok(typeof row.storage_path === 'string' && row.storage_path.length > 0, 'storage_path 必须已落库')
  assert.equal(row.sha256, realSha256, 'sha256 必须以真实原件为准纠正')
  assert.equal(row.byte_length, originalBytes.byteLength, 'byte_length 必须以真实原件为准纠正')
  assert.deepEqual(Buffer.from(row.bytes), Buffer.from(originalBytes), '旧 BLOB 兼容期内绝不动一个字节')

  // 对照：普通全量备份 guard 仍保持严格校验（缺原件时继续拒绝生成不完整常规备份）
  await assert.rejects(
    () => env.ports.features.dataProtection.guard(async () => 'should-not-run'),
    /快照缺项|没有元数据|原件字节缺失/,
  )
})

test('⑦ operation-log 事务内自动分配 seq + 失步/pending 尾行/校验和损坏单调自愈 + 备份还原不覆盖本机 oplog', async (t) => {
  const { driver } = await createHost()
  const revision = createRevisionStore({ driver })
  await revision.ensure()
  const db = revision.driver
  const baseStore = createMobileSessionStore(db, { now: () => NOW })
  const logStore = assembly.createSqlOperationLogStore(db, () => NOW)
  const log = createOperationLog(SCOPE, {
    store: logStore,
    checksum: sha256Text,
    transaction: async (run) => await db.transaction(async () => await run()),
  })
  let opSeq = 0
  let coveredWriteSeq = 12
  const events = []
  const journaled = assembly.createJournaledSessionStore({
    store: baseStore,
    journalFor: () => log,
    readScopeId: () => SCOPE,
    readRevision: async () => 1,
    readMinSeq: async () => coveredWriteSeq,
    newOpId: () => `op-heal-${++opSeq}`,
    now: () => NOW,
    onEvent: (event, fields) => events.push({ event, fields }),
  })

  // 1) 构造 1..9 committed + 10 pending（老逻辑下 durableResumePoint 返回 9 而 commit 看 10，必死于 seq-regress:10）
  for (let i = 1; i <= 9; i += 1) {
    await log.append({
      opId: `seed-${i}`,
      scopeId: SCOPE,
      objectId: 'session:seed',
      revision: 1,
      seq: i,
      at: NOW + i,
    })
  }
  await log.append({
    opId: 'seed-10-pending',
    scopeId: SCOPE,
    objectId: 'session:seed',
    revision: 1,
    seq: 10,
    commitState: 'pending',
    at: NOW + 10,
  })
  assert.equal((await log.durableResumePoint())?.seq, 9, '对照：pending 尾行存在时 durableResumePoint 仅见 committed=9')

  // 不预先冻结 seq，且直接发起新会话写入与增量 saveRoundChanges：应直接推进至 11 而非撞 seq-regress:10
  const s = {
    id: 's-heal-1',
    title: '新会话',
    rootMessageId: 'u1',
    createdAt: NOW,
    updatedAt: NOW,
    messages: [
      { id: 'u1', role: 'user', content: 'hi', files: [], createdAt: NOW, parentId: null, selectedChildId: 'a1' },
      { id: 'a1', role: 'assistant', status: 'streaming', blocks: [], createdAt: NOW + 1, parentId: 'u1', selectedChildId: null },
    ],
  }
  await journaled.saveSession(s)
  assert.equal((await log.durableResumePoint())?.seq, 11)

  // 模拟独立写入者（如后台导入/恢复）中途写入 seq 12 后再做 saveRoundChanges：不能发生 TOCTOU seq-regress
  await log.append({
    opId: 'external-12',
    scopeId: SCOPE,
    objectId: 'session:external',
    revision: 1,
    at: NOW + 12,
  })
  assert.equal((await log.durableResumePoint())?.seq, 12)
  await journaled.saveRoundChanges(
    {
      ...s,
      updatedAt: NOW + 20,
      messages: [
        s.messages[0],
        { ...s.messages[1], status: 'done', blocks: [{ type: 'text', text: '嘿，在呢。' }] },
      ],
    },
    'a1',
  )
  assert.equal((await log.durableResumePoint())?.seq, 13)

  // 2) 注入校验和损坏（checksum-mismatch）：触发自愈，保留安全基线（不低于 coveredWriteSeq）并让本次落盘成功
  const oplogKey = `operation-log/${SCOPE}.jsonl`
  const currentText = await logStore.read(oplogKey)
  await logStore.write(oplogKey, `${currentText}{"opId":"corrupt","scopeId":"${SCOPE}","objectId":"session:x","revision":1,"seq":14,"checksum":"deadbeef","commitState":"committed","at":1}\n`)
  coveredWriteSeq = 15
  await journaled.saveSession({ ...s, id: 's-heal-2', title: '损坏自愈会话' })
  const afterHeal = await log.durableResumePoint()
  assert.ok(afterHeal && afterHeal.seq >= 16, `自愈后序号必须 >= coveredWriteSeq+1 (实际=${afterHeal?.seq})`)
  assert.ok(events.some((e) => e.event === 'journal:self-healed'), '自愈后必须发出 journal:self-healed 诊断事件')

  // 3) 完整生产装配下，备份设置快照与恢复还原绝不覆盖当前设备的 oplog 流水
  const host = await createHost()
  const nodeDb = createNodeSqliteDriver()
  t.after(() => nodeDb.close())
  await applySqliteSchema(nodeDb, { now: () => NOW })
  const env = await assembly.assembleFullMobileEnvironment({
    ...host.base,
    driver: nodeDb,
    legacySource: assembly.createAbsentLegacyIdbSlotPorts(1),
  })
  const readNodeDurableSeq = async () => {
    const nodeLog = createOperationLog(SCOPE, {
      store: assembly.createSqlOperationLogStore(nodeDb),
      checksum: sha256Text,
      transaction: (run) => run(),
    })
    return (await nodeLog.durableResumePoint())?.seq ?? 0
  }
  await env.ports.features.sessions.store.saveSession({ id: 'live-1', title: '备份前', createdAt: NOW, updatedAt: NOW, messages: [] })
  const backup = await env.ports.features.dataProtection.guard(async () => 'ok')
  assert.ok(backup)
  // 备份后再推进 2 次本地写入（oplog seq 来到 3）
  await env.ports.features.sessions.store.saveSession({ id: 'live-2', title: '备份后1', createdAt: NOW, updatedAt: NOW + 1, messages: [] })
  await env.ports.features.sessions.store.saveSession({ id: 'live-3', title: '备份后2', createdAt: NOW, updatedAt: NOW + 2, messages: [] })
  const seqBeforeRestore = await readNodeDurableSeq()
  assert.equal(seqBeforeRestore, 3)

  const points = await env.ports.features.dataProtection.catalog.list()
  assert.ok(points.length >= 1)
  const restored = await env.ports.features.dataProtection.restore.restore(points[0].id)
  assert.equal(restored.ok, true)
  const seqAfterRestore = await readNodeDurableSeq()
  assert.equal(seqAfterRestore, 4, '恢复备份后本地 oplog seq 必须单调递增为 4，绝不被备份里的旧 oplog 覆写倒退')
  await env.ports.features.sessions.store.saveSession({ id: 'live-4', title: '恢复后新消息', createdAt: NOW, updatedAt: NOW + 3, messages: [] })
  assert.equal(await readNodeDurableSeq(), 5)
})
