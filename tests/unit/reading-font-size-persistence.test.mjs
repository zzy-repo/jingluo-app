// [layer: unit | 依赖: node:sqlite（模拟 Android/iOS 无 localStorage 冷启动） | 耗时: <3s]
//
// 字号（readingFontSize）与阅读/常规偏好跨冷启动持久化专项回归测试：
//   1. 原生宿主（localStorage = undefined）调整字号（如 xlarge）、字重、行高与常规偏好后关闭重开 App，
//      即使不打开设置页（不加载 usePreferenceSettings / SettingsScreen），冷启动 hydrateSettingsPersistenceFromContainer
//      后 useSettings 与 @jingluo/ui-native 的 getReadingSelection() / pickTokens().type.body.fontSize 均立即恢复到已存字号；
//   2. 点击字号面板「恢复默认」（setReadingFontSize('standard')）或全局 resetSettingsToDefault() 后重启不反弹旧字号；
//   3. 兼容 2.0.2 升级存档行（chat-demo:reading-font-size 等）的只读回退继承，且冷启动读回不产生冗余 SQLite 回写；
//   4. 读盘并发期用户拖动字号不被磁盘旧值回滚（INV-10），退后台 flushBackgroundPersistenceFromContainer 先冲刷在途设置写入再跑 WAL 检查点。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()

const {
  flushBackgroundPersistenceFromContainer,
  hydrateSettingsPersistenceFromContainer,
  registerWalCheckpointer,
} = await loadTsModule('apps/mobile/src/shell/rootLayoutWiring.ts')
const { createSqlSettingsStore } = await loadTsModule('apps/mobile/src/shell/adapters/settingsDeps.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const {
  SETTINGS_ENTER_KEY_MODE_KEY,
  SETTINGS_LOCALE_KEY,
  SETTINGS_READING_FONT_SIZE_KEY,
  SETTINGS_READING_FONT_WEIGHT_KEY,
  SETTINGS_READING_LINE_HEIGHT_KEY,
  SETTINGS_THINKING_DISPLAY_KEY,
  SETTINGS_TTS_VOICE_KEY,
  attachSettingsPersistence,
  flushSettingsPersistence,
  resetSettingsToDefault,
} = await loadTsModule('apps/mobile/src/presentation/settings/settingsStore.ts')
const {
  setEnterKeyMode,
  setLocale,
  setReadingFontSize,
  setReadingFontWeight,
  setReadingLineHeight,
  setThinkingDisplay,
  setTtsVoice,
  useSettings,
} = await loadTsModule('src/services/settings.ts')
const { getReadingSelection } = await loadTsModule('packages/ui-native/src/theme/readingPreference.ts')
const { pickTokens } = await loadTsModule('packages/ui-native/src/theme/tokens.ts')

const now = () => 1_760_000_000_000

const useNoLocalStorage = (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
}

const simulateFreshColdStartMemory = async () => {
  // 先解绑上一次进程挂载的原生写端口，再把内存状态重置为全新 JS 进程初值（standard / regular / standard），不触碰 SQLite 数据行
  await hydrateSettingsPersistenceFromContainer({
    platform: 'web',
    ports: { features: { settings: { store: { read: async () => null, write: async () => {} } } } },
  })
  useSettings.setState({
    locale: 'zh-CN',
    ttsVoice: 'stella',
    thinkingDisplay: 'collapsed',
    enterKeyMode: 'button-only',
    readingFontSize: 'standard',
    readingFontWeight: 'regular',
    readingLineHeight: 'standard',
  })
  assert.equal(useSettings.getState().readingFontSize, 'standard')
  assert.equal(getReadingSelection().size, 'standard')
  assert.equal(pickTokens('light', getReadingSelection()).type.body.fontSize, 16)
}

test('1. Android/iOS 关闭重开 App 后字号/字重/行高与常规偏好完整恢复，且无需先点开设置页即同步至 UI Kit tokens', async (t) => {
  useNoLocalStorage(t)
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now })

  await simulateFreshColdStartMemory()

  // 第一次启动：挂载原生 SQLite 设置存储，用户在设置页把字号调为 xlarge（19px）、字重 medium、行高 relaxed
  const boot1Store = createSqlSettingsStore(driver, now)
  await hydrateSettingsPersistenceFromContainer({
    platform: 'android',
    ports: { features: { settings: { store: boot1Store } } },
  })

  setReadingFontSize('xlarge')
  setReadingFontWeight('medium')
  setReadingLineHeight('relaxed')
  setThinkingDisplay('expanded')
  setTtsVoice('tide')
  setEnterKeyMode('enter-send')
  setLocale('en-US')
  await flushSettingsPersistence()

  assert.equal(await boot1Store.read(SETTINGS_READING_FONT_SIZE_KEY), 'xlarge')
  assert.equal(await boot1Store.read(SETTINGS_READING_FONT_WEIGHT_KEY), 'medium')
  assert.equal(await boot1Store.read(SETTINGS_READING_LINE_HEIGHT_KEY), 'relaxed')
  assert.equal(await boot1Store.read(SETTINGS_THINKING_DISPLAY_KEY), 'expanded')
  assert.equal(await boot1Store.read(SETTINGS_TTS_VOICE_KEY), 'tide')
  assert.equal(await boot1Store.read(SETTINGS_ENTER_KEY_MODE_KEY), 'enter-send')
  assert.equal(await boot1Store.read(SETTINGS_LOCALE_KEY), 'en-US')

  // 模拟彻底杀掉 App 进程后二次冷启动（此时未打开 SettingsScreen，仅走根布局 hydrateSettingsPersistenceFromContainer）
  await simulateFreshColdStartMemory()
  const boot2Store = createSqlSettingsStore(driver, () => now() + 5000)
  await hydrateSettingsPersistenceFromContainer({
    platform: 'android',
    ports: { features: { settings: { store: boot2Store } } },
  })

  assert.equal(useSettings.getState().readingFontSize, 'xlarge')
  assert.equal(useSettings.getState().readingFontWeight, 'medium')
  assert.equal(useSettings.getState().readingLineHeight, 'relaxed')
  assert.equal(useSettings.getState().thinkingDisplay, 'expanded')
  assert.equal(useSettings.getState().ttsVoice, 'tide')
  assert.equal(useSettings.getState().enterKeyMode, 'enter-send')
  assert.equal(useSettings.getState().locale, 'en-US')

  // 验证 UI Kit readingPreference 与最终消息气泡字号 token 同步到位（standard 16 -> xlarge > 16），且读回期零回写（updated_at 不变）
  assert.deepEqual(getReadingSelection(), { size: 'xlarge', weight: 'medium', line: 'relaxed' })
  assert.ok(
    pickTokens('light', getReadingSelection()).type.body.fontSize >
      pickTokens('light', { size: 'standard', weight: 'regular', line: 'standard' }).type.body.fontSize,
  )
  const row = await (
    await driver.prepare('SELECT value, updated_at FROM settings WHERE key = ?')
  ).get([SETTINGS_READING_FONT_SIZE_KEY])
  assert.deepEqual(row, { value: 'xlarge', updated_at: now() }, '冷启动读回不得触发冗余回写改写 updated_at')
})

test('2. 兼容 2.0.2 历史迁移键（chat-demo:reading-font-size），且点击「恢复默认」或全局重置后重启不反弹旧字号', async (t) => {
  useNoLocalStorage(t)
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now })

  await simulateFreshColdStartMemory()
  const store = createSqlSettingsStore(driver, now)
  // 模拟 2.0.2 升级存档在 settings 表里的旧键
  await store.write('chat-demo:reading-font-size', 'xxlarge')
  await store.write('chat-demo:reading-font-weight', 'bold')

  await hydrateSettingsPersistenceFromContainer({
    platform: 'android',
    ports: { features: { settings: { store } } },
  })
  assert.equal(useSettings.getState().readingFontSize, 'xxlarge')
  assert.equal(getReadingSelection().size, 'xxlarge')
  assert.equal(getReadingSelection().weight, 'bold')

  // 用户在字号面板点击「恢复默认」（setReadingFontSize('standard')），关闭重开后应保持 standard，不被旧键 xxlarge 反弹覆盖
  setReadingFontSize('standard')
  await flushSettingsPersistence()
  await simulateFreshColdStartMemory()
  await hydrateSettingsPersistenceFromContainer({
    platform: 'android',
    ports: { features: { settings: { store: createSqlSettingsStore(driver, () => now() + 1) } } },
  })
  assert.equal(useSettings.getState().readingFontSize, 'standard')
  assert.equal(getReadingSelection().size, 'standard')

  // 全局 resetSettingsToDefault 清理新旧阅读设置键并回到默认
  await resetSettingsToDefault()
  assert.equal(await store.read(SETTINGS_READING_FONT_SIZE_KEY), null)
  assert.equal(await store.read('chat-demo:reading-font-size'), null)
  assert.deepEqual(getReadingSelection(), { size: 'standard', weight: 'regular', line: 'standard' })
})

test('3. 并发读盘期修改字号不被旧值覆盖（INV-10），且退后台先冲刷在途字号写入再触发 WAL 检查点', async (t) => {
  useNoLocalStorage(t)
  await simulateFreshColdStartMemory()

  const backing = new Map([[SETTINGS_READING_FONT_SIZE_KEY, 'small']])
  let releaseRead
  let releaseWrite
  const events = []
  const slowPort = {
    async read(key) {
      if (key === SETTINGS_READING_FONT_SIZE_KEY) {
        await new Promise((resolve) => {
          releaseRead = resolve
        })
      }
      return backing.get(key) ?? null
    },
    async write(key, raw) {
      await new Promise((resolve) => {
        releaseWrite = resolve
      })
      backing.set(key, raw)
      events.push(`write:${key}=${raw}`)
    },
  }

  const hydrating = attachSettingsPersistence(slowPort, 'native-store')
  await new Promise(setImmediate)
  // 读盘尚未返回时用户把字号拖到 xxlarge
  setReadingFontSize('xxlarge')
  releaseRead?.()
  setImmediate(() => releaseWrite?.())
  await hydrating
  await flushSettingsPersistence()

  assert.equal(useSettings.getState().readingFontSize, 'xxlarge', '迟到的磁盘旧值 small 不得回滚用户新选的 xxlarge')
  assert.equal(getReadingSelection().size, 'xxlarge')
  assert.equal(backing.get(SETTINGS_READING_FONT_SIZE_KEY), 'xxlarge')

  // 验证退后台时 flushBackgroundPersistenceFromContainer 严格等待在途字号写入落盘后再调用 WAL checkpointer
  events.length = 0
  registerWalCheckpointer(async () => {
    events.push('wal_checkpoint')
  })
  t.after(() => registerWalCheckpointer(null))

  setReadingFontSize('large')
  const bgFlush = flushBackgroundPersistenceFromContainer(null)
  await new Promise(setImmediate)
  assert.deepEqual(events, [], '在途字号写入未完成前 WAL 检查点应等待')
  releaseWrite?.()
  await bgFlush
  assert.deepEqual(events, [`write:${SETTINGS_READING_FONT_SIZE_KEY}=large`, 'wal_checkpoint'])
})
