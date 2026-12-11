// [layer: unit | 依赖: 无（纯 Node；只调纯函数，不碰文件系统 / 网络 / 渲染） | 耗时: <1s]
//
// W14-05 子项 A + C：设置页 12 个区块的**终态**、凭据只显示尾号、危险动作的二次确认门、
// 存储与迁移三态（含「数据没有丢失」与只读横幅）。
//
// 钉住六件必须成立的事：
//   §1 12 个区块，`wired` 或 `unsupported`，**没有第三个状态**：空 ports 下是 3 已接 + 9 明确不支持；
//   §2 「明确不支持」必须带具体原因（`reasonKey` 非空、非占位），文案里不许出现「未接线」这类不说话的词；
//   §3 凭据只显示尾号：≤4 位的凭据一位都不露，任何情况下 `masked !== 原文`；
//   §4 二次确认三门：没发起不能确认、没勾「不可撤销」不能确认、本版不支持的动作即使确认了也不执行；
//   §5 存储三态：读不到 ≠ 成功 ≠ 失败；被阻止 / 版本过新都要说「数据没有丢失」并可操作；
//   §6 只读模式横幅说的是「需更新后才能继续发送」，不是「出错了」。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-05-settings-vm.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const blocksMod = await loadTsModule('apps/mobile/src/presentation/settings/settingsBlocks.ts')
const maskMod = await loadTsModule('apps/mobile/src/presentation/settings/credentialMask.ts')
const dangerMod = await loadTsModule('apps/mobile/src/presentation/settings/dangerousAction.ts')
const storageMod = await loadTsModule('apps/mobile/src/presentation/settings/storageMigrationStatus.ts')
const panelsMod = await loadTsModule('apps/mobile/src/presentation/settings/settingsPanelsViewModel.ts')
const i18n = await loadTsModule('src/i18n/fragments/w14-05.ts')

const ZH = i18n.w14_05_zh
const EN = i18n.w14_05_en

/** 把一份视图里所有 i18n key（以 settings./protection. 开头的串）收集出来，逐条核对文案存在。 */
const collectKeys = (value, out = new Set()) => {
  if (typeof value === 'string') {
    if (value.startsWith('settings.') || value.startsWith('protection.')) out.add(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectKeys(item, out)
  }
  return out
}

const baseInput = (over = {}) => ({
  ports: {},
  preferences: { theme: 'system' },
  storage: { dbVersion: 15, targetVersion: 15, lastMigration: { outcome: 'succeeded', code: null, atMs: 1 }, block: 'none' },
  readOnly: { readOnly: false, reason: null, requiredVersionCode: null },
  dangerGate: dangerMod.createDangerGate(),
  credentials: { apiKey: 'sk-live-1234567890abcdef', cardNo: 'CARD-99887766' },
  ...over,
})

test('§1 12 个区块：空 ports 下 3 个已接 + 9 个明确不支持，没有第三个状态', () => {
  assert.equal(blocksMod.SETTINGS_BLOCK_COUNT, 12)
  assert.deepEqual([...blocksMod.SETTINGS_BLOCK_IDS], [
    'models',
    'accounts',
    'redeem',
    'ledger',
    'orders',
    'updates',
    'feedback',
    'appearance',
    'dataProtection',
    'storage',
    'history',
    'sessions',
  ])

  const blocks = blocksMod.resolveSettingsBlocks({})
  assert.equal(blocks.length, 12)
  const summary = blocksMod.summarizeBlocks(blocks)
  assert.deepEqual(summary, { wired: 3, unsupported: 9 })

  for (const block of blocks) {
    assert.ok(block.status === 'wired' || block.status === 'unsupported', `非法状态：${block.status}`)
    assert.equal(block.wired, block.status === 'wired')
  }

  assert.deepEqual(
    blocks.filter((b) => b.status === 'wired').map((b) => b.id),
    ['appearance', 'dataProtection', 'storage'],
  )
})

test('§2 明确不支持必须带具体原因，且不许是"未接线"这种占位', () => {
  const blocks = blocksMod.resolveSettingsBlocks({})
  assert.equal(blocksMod.hasOnlyFinalStates(blocks), true)

  for (const block of blocks) {
    if (block.status === 'wired') {
      assert.equal(block.reasonKey, null)
      continue
    }
    assert.equal(typeof block.reasonKey, 'string')
    assert.ok(block.reasonKey.length > 6)
    assert.ok(!blocksMod.FORBIDDEN_PLACEHOLDER_KEYS.includes(block.reasonKey))
    assert.ok(ZH[block.reasonKey], `zh 缺文案：${block.reasonKey}`)
    assert.ok(EN[block.reasonKey], `en 缺文案：${block.reasonKey}`)
    assert.ok(block.missingCapabilities.length > 0, '不支持却没说缺什么能力')
    // 原因文案要说明"本版不提供"之类的**事实**，不能只说「不可用」
    assert.ok(!/未接线/.test(ZH[block.reasonKey]), `占位文案仍在：${ZH[block.reasonKey]}`)
    assert.ok(/本版不提供/.test(ZH[block.reasonKey]), `原因没说清本版不做：${block.reasonKey}`)
  }
})

test('§2b 注入端口后对应区块自动变 wired（不需要改这个文件）', () => {
  const withModels = blocksMod.resolveSettingsBlocks({ models: { probe: () => {} } })
  const models = withModels.find((b) => b.id === 'models')
  assert.equal(models.status, 'wired')
  assert.equal(models.reasonKey, null)

  // redeem 需要 wallet + ids 两样：只给钱包仍是明确不支持（幂等键来源缺了就不能兑换）
  const onlyWallet = blocksMod.resolveSettingsBlocks({ wallet: {} })
  const redeem = onlyWallet.find((b) => b.id === 'redeem')
  assert.equal(redeem.status, 'unsupported')
  assert.deepEqual([...redeem.missingCapabilities], ['ids'])
  assert.equal(redeem.reasonKey, 'settings.reason.idsNotWired')

  const both = blocksMod.resolveSettingsBlocks({ wallet: {}, ids: {} })
  assert.equal(both.find((b) => b.id === 'redeem').status, 'wired')
})

test('§3 凭据只显示尾号：长串只露 4 位、短串一位不露、原文永不出现在渲染串里', () => {
  const secret = 'sk-live-1234567890abcdef'
  const masked = maskMod.maskCredential(secret)
  assert.equal(masked.hasValue, true)
  assert.equal(masked.tail, 'cdef')
  assert.equal(masked.masked, '••••cdef')
  assert.ok(!masked.masked.includes(secret))
  assert.equal(masked.labelKey, 'settings.credential.tail')

  // ≤4 位：露尾号等于露全文，所以一位都不露
  for (const short of ['ab', 'abcd', ' 123 ']) {
    const m = maskMod.maskCredential(short)
    assert.equal(m.tail, '')
    assert.equal(m.hasValue, true)
    assert.ok(!m.masked.includes(short.trim()))
  }

  // 空值：独立形态，不是"尾号为空"
  for (const empty of ['', '   ', null, undefined]) {
    const m = maskMod.maskCredential(empty)
    assert.equal(m.hasValue, false)
    assert.equal(m.masked, '')
    assert.equal(m.labelKey, 'settings.credential.none')
  }

  // 5 位：只露最后 4 位
  assert.equal(maskMod.maskCredential('12345').tail, '2345')

  assert.equal(maskMod.leaksFullCredential(`${masked.masked}`, secret), false)
  assert.equal(maskMod.leaksFullCredential(secret, secret), true)
})

test('§3b 面板视图里的凭据字段只有尾号（models 拿 Key、redeem 拿卡密）', () => {
  const view = panelsMod.selectSettingsPanels(baseInput())
  const models = view.blocks.find((b) => b.id === 'models')
  const redeem = view.blocks.find((b) => b.id === 'redeem')
  const appearance = view.blocks.find((b) => b.id === 'appearance')

  assert.equal(models.credential.tail, 'cdef')
  assert.equal(redeem.credential.tail, '7766')
  assert.equal(appearance.credential, null)
  assert.ok(view.credentialNoticeKey)
  assert.ok(ZH[view.credentialNoticeKey])
})

test('§4 二次确认三门：没发起 / 没勾选 / 本版不支持，都不执行', () => {
  const { createDangerGate, armDangerousAction, setIrreversibleAcknowledged, confirmDangerousAction, selectDangerDialog, DANGEROUS_ACTION_IDS } =
    dangerMod

  assert.deepEqual([...DANGEROUS_ACTION_IDS], ['resetKey', 'resetPreferences'])

  // 没发起就确认 → not-armed（且没有弹窗）
  const fresh = createDangerGate()
  const notArmed = confirmDangerousAction(fresh, 'resetPreferences')
  assert.equal(notArmed.ok, false)
  assert.equal(notArmed.code, 'not-armed')
  assert.equal(selectDangerDialog(fresh).visible, false)

  // 发起了但没勾「不可撤销」→ ack-required
  const armed = armDangerousAction(fresh, 'resetPreferences')
  assert.equal(selectDangerDialog(armed).visible, true)
  assert.equal(selectDangerDialog(armed).confirmEnabled, false)
  const ackMissing = confirmDangerousAction(armed, 'resetPreferences')
  assert.equal(ackMissing.ok, false)
  assert.equal(ackMissing.code, 'ack-required')

  // 勾了但动作本版不支持 → unsupported（弹窗要写清原因，不能只把按钮变灰）
  const unsupported = setIrreversibleAcknowledged(armDangerousAction(fresh, 'resetKey'), true)
  const decision = confirmDangerousAction(unsupported, 'resetKey')
  assert.equal(decision.ok, false)
  assert.equal(decision.code, 'unsupported')
  const dialog = selectDangerDialog(unsupported)
  assert.equal(dialog.confirmEnabled, false)
  assert.equal(dialog.unavailableReasonKey, 'settings.reason.modelsNotWired')
  assert.ok(ZH[dialog.unavailableReasonKey])

  // 三门齐了才 ok（且只有 resetPreferences 有这个资格）
  const ready = setIrreversibleAcknowledged(armDangerousAction(fresh, 'resetPreferences'), true)
  assert.equal(selectDangerDialog(ready).confirmEnabled, true)
  const ok = confirmDangerousAction(ready, 'resetPreferences')
  assert.equal(ok.ok, true)
  assert.equal(ok.id, 'resetPreferences')

  // 换一个动作再确认 → 仍然 not-armed（上一次的握手不能替这次作证）
  assert.equal(confirmDangerousAction(ready, 'resetKey').code, 'not-armed')
})

test('§4b 危险动作的文案必须写明"不可撤销"', () => {
  for (const spec of dangerMod.DANGEROUS_ACTIONS) {
    assert.equal(spec.irreversible, true)
    assert.ok(ZH[spec.titleKey], `zh 缺标题：${spec.titleKey}`)
    assert.ok(/不可撤销/.test(ZH[spec.bodyKey]), `正文没说不可撤销：${spec.bodyKey}`)
    assert.ok(/irreversible|cannot be undone/i.test(EN[spec.bodyKey]), `en 正文没说不可撤销：${spec.bodyKey}`)
  }
  assert.ok(/不可撤销/.test(ZH['settings.danger.irreversible']))
  assert.ok(/irreversible/i.test(EN['settings.danger.irreversible']))
  assert.ok(/不可撤销/.test(ZH['settings.danger.acknowledge']))
})

test('§5 存储三态：读不到 ≠ 成功 ≠ 失败；被阻止与版本过新都要说"数据没有丢失"', () => {
  const noReadOnly = storageMod.noReadOnly()

  const unreadable = storageMod.buildStorageStatus(
    { dbVersion: null, targetVersion: 15, lastMigration: null, block: 'none' },
    noReadOnly,
  )
  const migrationRow = unreadable.rows.find((r) => r.id === 'lastMigration')
  assert.equal(migrationRow.valueKey, 'settings.storage.version.unknown')
  assert.equal(migrationRow.valueText, null)
  assert.equal(migrationRow.detailText, null)
  assert.notEqual(migrationRow.valueKey, 'settings.storage.migration.succeeded')
  assert.notEqual(migrationRow.valueKey, 'settings.storage.migration.failed')
  assert.equal(unreadable.rows.find((r) => r.id === 'dbVersion').valueKey, 'settings.storage.version.unknown')

  const failed = storageMod.buildStorageStatus(
    {
      dbVersion: 12,
      targetVersion: 15,
      lastMigration: { outcome: 'failed', code: 'checksum-mismatch', atMs: 3 },
      block: 'none',
    },
    noReadOnly,
  )
  const failedRow = failed.rows.find((r) => r.id === 'lastMigration')
  assert.equal(failedRow.valueKey, 'settings.storage.migration.failed')
  assert.equal(failedRow.detailText, 'checksum-mismatch')
  assert.equal(failedRow.tone, 'danger')

  const never = storageMod.buildStorageStatus(
    { dbVersion: 15, targetVersion: 15, lastMigration: { outcome: 'none', code: null, atMs: null }, block: 'none' },
    noReadOnly,
  )
  assert.equal(never.rows.find((r) => r.id === 'lastMigration').valueKey, 'settings.storage.migration.none')

  for (const kind of ['blocked', 'version-too-new']) {
    const status = storageMod.buildStorageStatus(
      { dbVersion: null, targetVersion: 15, lastMigration: null, block: kind },
      noReadOnly,
    )
    assert.equal(status.needsAttention, true)
    assert.equal(status.block.kind, kind)
    assert.ok(/数据没有丢失/.test(ZH[status.block.dataNotLostKey]), `${kind} 没说数据没有丢失`)
    assert.ok(ZH[status.block.titleKey] && ZH[status.block.bodyKey])
  }
  // 两种阻断的动作不一样：占用 → 关别的标签页并重启；版本过新 → 升级 App
  assert.ok(/标签页/.test(ZH['settings.storage.blocked.body']) && /重启/.test(ZH['settings.storage.blocked.body']))
  assert.ok(/升级/.test(ZH['settings.storage.versionTooNew.body']))
})

test('§6 只读横幅说的是"需更新后才能继续发送"', () => {
  const status = storageMod.buildStorageStatus(
    { dbVersion: 15, targetVersion: 15, lastMigration: null, block: 'none' },
    { readOnly: true, reason: 'forced-update', requiredVersionCode: 42 },
  )
  assert.equal(status.readOnly.visible, true)
  assert.ok(/需更新后才能继续发送/.test(ZH[status.readOnly.bannerKey]))
  assert.equal(status.readOnly.requiredVersionCode, 42)
  assert.ok(ZH[status.readOnly.requiredVersionKey])

  const off = storageMod.buildStorageStatus(
    { dbVersion: 15, targetVersion: 15, lastMigration: null, block: 'none' },
    storageMod.noReadOnly(),
  )
  assert.equal(off.readOnly.visible, false)
  assert.equal(off.readOnly.requiredVersionKey, null)
})

test('§7 整屏视图：12 个区块全部终态，且用到的每个文案 key 在 zh / en 都存在', () => {
  const view = panelsMod.selectSettingsPanels(baseInput())
  assert.equal(view.blocks.length, 12)
  assert.equal(view.placeholdersFree, true)
  assert.deepEqual(view.summary, { wired: 3, unsupported: 9 })
  assert.equal(view.titleKey, 'settings.title')
  // #96：「流式刷新节奏」那一行已随死管道删除，偏好行只剩主题
  assert.equal(view.preferenceRows.length, 1)

  // 数据保护 / 存储两个已接区块给出真实入口
  const protection = view.blocks.find((b) => b.id === 'dataProtection')
  const storage = view.blocks.find((b) => b.id === 'storage')
  assert.equal(protection.actionKind, 'openDataProtection')
  assert.equal(storage.actionKind, 'openStorage')

  const keys = collectKeys(view)
  assert.ok(keys.size > 20)
  for (const key of keys) {
    assert.ok(ZH[key], `zh 缺文案：${key}`)
    assert.ok(EN[key], `en 缺文案：${key}`)
  }
})

test('§8 文案片段：zh / en 键集完全一致，且键名只用 settings. / protection. 前缀', () => {
  const zhKeys = Object.keys(ZH).sort()
  const enKeys = Object.keys(EN).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.deepEqual([...i18n.W14_05_KEYS].sort(), zhKeys)
  for (const key of zhKeys) {
    assert.ok(key.startsWith('settings.') || key.startsWith('protection.'), `前缀不合规：${key}`)
    assert.equal(typeof ZH[key], 'string')
    assert.ok(ZH[key].length > 0)
    assert.ok(EN[key].length > 0)
  }
})
