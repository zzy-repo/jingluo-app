// [layer: unit | 依赖: 无 | 耗时: <300ms]
// 托管 Key 领取的准入判定：**只有**托管来源（没选来源 / 目录 locked=true）才允许
// 触发一次 `/api/v1/keys`；自填渠道必须走自己的凭证槽，不许把请求带到账号 Key 接口。
//
// 被测对象是 `apps/mobile/src/shell/adapters/managedKeyPolicy.ts`（纯函数），
// 断言的是生产装配真正调用的那一份判定，不是另写一份等价逻辑。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/managed-key-policy.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const policy = await loadTsModule('apps/mobile/src/shell/adapters/managedKeyPolicy.ts')
const { isManagedModelSource, managedKeyFailureNote, MANAGED_KEY_DIAG_PREFIX } = policy

test('MKP-1 没选来源 = 内置网关，算托管（新装机用户必须能领到 Key）', () => {
  assert.equal(isManagedModelSource(null, null), true)
  assert.equal(isManagedModelSource(null, { locked: false }), true)
})

test('MKP-2 目录 locked=true（builtin / ours）算托管', () => {
  assert.equal(isManagedModelSource({ sourceId: 'builtin' }, { locked: true }), true)
  assert.equal(isManagedModelSource({ sourceId: 'ours' }, { locked: true }), true)
})

test('MKP-3 自填渠道不算托管：第三方 / 官方服务只用自己凭证槽', () => {
  assert.equal(isManagedModelSource({ sourceId: 'thirdparty' }, { locked: false }), false)
  assert.equal(isManagedModelSource({ sourceId: 'deepseek-official' }, { locked: false }), false)
})

test('MKP-4 目录查不到 fail-closed：不替身份不明的来源领 Key', () => {
  assert.equal(isManagedModelSource({ sourceId: 'unknown-source' }, null), false)
  assert.equal(isManagedModelSource({ sourceId: 'unknown-source' }, undefined), false)
})

test('MKP-5 失败诊断只由分类 + 状态码组成，不含任何密文形态', () => {
  const note = managedKeyFailureNote('claim', 'not-found', 404)
  assert.match(note, /^\[managed-key\] claim 失败 kind=not-found status=404$/)
  assert.ok(note.startsWith(MANAGED_KEY_DIAG_PREFIX))

  // 没有状态码时不补 `status=null`（免得日志里出现无意义字段）
  assert.equal(managedKeyFailureNote('persist', 'stale', null), '[managed-key] persist 失败 kind=stale')

  // 形态护栏：整行只有前缀 / 阶段 / 枚举 / 数字，没有 `=` 之外的键值对可塞进 Key
  for (const phase of ['fetch', 'claim', 'persist']) {
    const line = managedKeyFailureNote(phase, 'network', null)
    assert.equal(line.split(' ').filter((part) => part.includes('=')).length, 1)
  }
})

// 装配点真的用上了这套判定 —— 纯函数绿了不代表生产接线也改了（本仓库同类教训：
// 逻辑抽出来了，调用点仍按老样子无条件调用）。只钉两处语义锚点，不做整文件快照。
test('MKP-6 生产装配：托管 Key 读口被来源判定守住，领取前先复核来源', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../../apps/mobile/src/shell/adapters/productionAssembly.ts', import.meta.url), 'utf8')

  // ① 端点解析：自填来源连读口都不碰（否则空槽会引发一次 /api/v1/keys）
  assert.match(source, /const managedKey = managed \? await readModelApiKey\(\) : null/u)
  assert.match(source, /apiKey: managed \? managedKey : cred/u)

  // ② 领取函数内部：发起请求前必须按同一口径复核来源
  assert.match(source, /if \(!\(await isManagedSourceSelected\(\)\)\) \{/u)

  // ③ 只剩「没选来源」那一处允许无条件读（它走内置网关，是托管服务本身）
  const unconditional = source.match(/const managedKey = await readModelApiKey\(\)/gu) ?? []
  assert.equal(unconditional.length, 1, '无条件读取只允许留在「没选来源」的回落分支')
})
