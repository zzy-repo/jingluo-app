// [layer: unit | 依赖: node:sqlite（真 SQLite）+ 内存提取结果 | 耗时: <5s]
//
// C 线（5/5）：**旧设置（`chat-demo:*`）→ 原生落点**。
//
// Web 侧「设置不用迁」的理由是「新壳按同一批键从 localStorage 读」。原生没有 localStorage，
// 那条理由不成立 —— 照搬结论的后果是「设置看着迁完了、打开全是默认值」。这条用例钉住：
//
//   [1] 逐键落点：可存档的进主库 `settings` 表（键名不变，值原样）、
//       同键 KeyValue 的走 KeyValue、凭据类走安全存储、没有落点的如实报告 `unmappable`；
//   [2] 缺端口必须如实报告（`portMissing`），不许「假装写成功」；
//   [3] 端到端：迁移后 `settings` 表里能查到旧值，而 **明文 API Key 绝不进 settings 表**；
//   [4] 旧库里没设过的键（`explicit: false`）不写 —— 不替用户造一条他从没做过的选择。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNativeEnv, T0 } from '../helpers/native-migration-env.mjs'

installTsResolve()

/** 真把设置写进主库 `settings` 表（键/值/是否默认/时间/表版本）。 */
const settingsTablePort = (env) => ({
  writeSetting: async (key, value, options) => {
    // `driver.prepare` 返回 Promise（端口是异步的），必须先 await 再 run。
    const statement = await env.driver.prepare(
      'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
    )
    await statement.run([key, value, options?.isDefault === true ? 1 : 0, T0, 1])
  },
  writeKeyValue: async () => {},
  writeSecret: async () => {},
})

const rowsFor = () => [
  { key: 'chat-demo:locale', explicit: true, value: 'zh-CN', semantics: 'explicit' },
  { key: 'chat-demo:theme-preference', explicit: true, value: 'dark', semantics: 'explicit' },
  { key: 'chat-demo:thinking', explicit: true, value: 'maybe', semantics: 'explicit' },
  { key: 'chat-demo:announcement-read-v1', explicit: true, value: '1', semantics: 'explicit' },
  { key: 'chat-demo:api-key', explicit: true, value: 'sk-should-never-land-in-settings-table', semantics: 'explicit' },
  { key: 'chat-demo:location', explicit: true, value: '{"latitude":31.2}', semantics: 'explicit' },
  { key: 'chat-demo:unknown-future-key', explicit: true, value: 'v', semantics: 'explicit' },
  { key: 'chat-demo:search', explicit: false, value: null, semantics: 'default' },
]

test('[1] 逐键落点：存档 / KeyValue / 安全存储 / 不可映射', async () => {
  const env = await createNativeEnv()
  const report = await env.modules.settingsMapping.applyLegacySettingsMapping({
    rows: rowsFor(),
    port: env.settingsPort,
  })

  // 可存档的（键名与值都不改）：数据无损，但原生侧还没有消费者 —— 必须单列，不当「已生效」。
  assert.deepEqual(report.written.sort(), ['chat-demo:locale', 'chat-demo:theme-preference', 'chat-demo:thinking'].sort())
  assert.deepEqual(report.pendingConsumer.sort(), report.written.slice().sort())
  assert.equal(env.settingsWrites.settings.get('chat-demo:locale').value, 'zh-CN')
  assert.equal(env.settingsWrites.settings.get('chat-demo:theme-preference').isDefault, false)

  // 同键 KeyValue：原生读的是同一个键，可无损且立即生效。
  assert.deepEqual(report.applied, ['chat-demo:announcement-read-v1'])
  assert.equal(env.settingsWrites.kv.get('chat-demo:announcement-read-v1'), '1')

  // 凭据：只进安全存储，绝不进 settings 表。
  assert.deepEqual(report.deferredToSecret, ['chat-demo:secure:api-key'])
  assert.equal(env.settingsWrites.secrets.get('chat-demo:secure:api-key'), 'sk-should-never-land-in-settings-table')
  assert.equal(env.settingsWrites.settings.has('chat-demo:api-key'), false, '明文 API Key 不许进 settings 表')

  // 没有落点的：如实报，不猜。
  const unmappableKeys = report.unmappable.map((item) => item.key).sort()
  assert.deepEqual(unmappableKeys, ['chat-demo:location', 'chat-demo:unknown-future-key'])
  // 脏值：原样存档但标出来（`thinking` 的取值域只有 true/false）。
  assert.deepEqual(report.dirty.map((item) => item.key), ['chat-demo:thinking'])
  // 旧库没设过的不写。
  assert.equal(env.settingsWrites.settings.has('chat-demo:search'), false)
})

test('[2] 缺端口：如实报 portMissing，不假装成功', async () => {
  const env = await createNativeEnv()
  const report = await env.modules.settingsMapping.applyLegacySettingsMapping({
    rows: rowsFor(),
    port: { writeSetting: env.settingsPort.writeSetting },
  })
  assert.deepEqual(report.written.sort(), ['chat-demo:locale', 'chat-demo:theme-preference', 'chat-demo:thinking'].sort())
  assert.deepEqual(report.applied, [], '没有 KeyValue 端口就不许报「已生效」')
  assert.deepEqual(
    report.portMissing.sort(),
    ['writeKeyValue:chat-demo:announcement-read-v1', 'writeSecret:chat-demo:secure:api-key'].sort(),
  )
  assert.deepEqual(report.deferredToSecret, ['chat-demo:secure:api-key'], '没写成功也要如实记录它被推迟')
  assert.equal(env.settingsWrites.secrets.size, 0)
})

test('[3] 端到端：迁移后 settings 表能查到旧值，API Key 不在表里', async () => {
  const env = await createNativeEnv()
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(
    await env.createRuntime({ settingsTarget: settingsTablePort(env) }),
  )
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.ok(outcome.settings !== undefined, '迁移结局必须带设置报告')

  const rows = await (await env.driver.prepare('SELECT key, value, is_default FROM settings ORDER BY key')).all()
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]))
  assert.equal(byKey['chat-demo:locale'].value, 'zh-CN')
  assert.equal(byKey['chat-demo:theme-preference'].value, 'dark')
  assert.equal(byKey['chat-demo:locale'].is_default, 0, '用户显式设过的值不许标成默认')
  assert.equal(byKey['chat-demo:api-key'], undefined, '明文凭据绝不许落进 settings 表')
  assert.equal(byKey['chat-demo:location'], undefined, '没有落点的键不许硬塞进设置表')

  // 没有落点的那两类必须出现在报告里（用户/排障要知道它们没迁）。
  const unmappableKeys = outcome.settings.unmappable.map((item) => item.key)
  assert.deepEqual(unmappableKeys, ['chat-demo:location'])
  assert.equal(outcome.settings.pendingConsumer.includes('chat-demo:locale'), true)
})

test('[4] 设置写失败不否定数据迁移，但要如实记在报告里', async () => {
  const env = await createNativeEnv()
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(
    await env.createRuntime({
      settingsTarget: {
        writeSetting: async () => {
          throw new Error('设置表写不进去')
        },
      },
    }),
  )
  assert.equal(outcome.status, 'migrated', '设置不是用户内容：它的失败不该把整次迁移判死')
  assert.match(outcome.settings.failed, /设置表写不进去/)
  assert.equal(await env.countOf('sessions'), 2, '会话照旧迁完')
})
