// 设置域第 1 批（#94 #96 #125 #144）对照基准 92b87a24 的源码守卫。
// 守的是「基准里有、容易被改回去」的形状；每条断言写明基准出处。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')
const screen = read('apps/mobile/src/presentation/settings/SettingsScreen.tsx')
const sliceBetween = (src, from, to) => {
  const a = src.indexOf(from)
  assert.ok(a >= 0, `找不到：${from}`)
  const b = src.indexOf(to, a)
  assert.ok(b > a, `找不到：${to}`)
  return src.slice(a, b)
}

test('#144 数据管理：导入/导出同在第一张卡里（基准 SettingsDialog.tsx:386-448 一张卡 + 备份一张卡）', () => {
  const page = sliceBetween(screen, 'export function SettingsDataPage', 'export function SettingsAnnouncePage')
  const importAt = page.indexOf("t('historyImport')")
  assert.ok(importAt > 0)
  const firstGroupEnd = page.indexOf('</SettingsGroup>', importAt)
  const firstGroup = page.slice(importAt, firstGroupEnd)
  assert.match(firstGroup, /exportAllButton/, '导出与导入同卡')
  assert.match(page.slice(firstGroupEnd), /backupSectionTitle/, '第二张卡是「数据备份与恢复」')
})

test('#228 数据管理：ZIP 为主动作，网页端保留替代做法，链接入口仍只在原生端渲染', () => {
  const page = sliceBetween(screen, 'export function SettingsDataPage', 'export function SettingsAnnouncePage')
  const zipButton = sliceBetween(page, "testId('settings', 'importZipButton')", '/>')
  assert.match(zipButton, /label=\{t\('historyImportChooseZip'\)\}/)
  assert.match(zipButton, /variant="primary"/)
  assert.match(zipButton, /disabled=\{!data.ready \|\| (?:data.busy|anyImportBusy)\}/)
  assert.match(zipButton, /onPress=\{data.importFromFile\}/)
  assert.match(page, /!isNativeRuntime\(\) && \(\s*<AppText[^>]*>\{t\('historyImportUrlWebHint'\)\}/)
  const native = sliceBetween(page, '{isNativeRuntime() ? (', ') : null}')
  assert.match(native, /importLinkInput/)
  assert.match(native, /importLinkButton/)
  assert.match(native, /<ShareBrowserDialog/)
  assert.doesNotMatch(native, /importShareInput|importShareButton|<ShareImportRow/)
  assert.match(page, /accessibilityLiveRegion="polite"[\s\S]+\{banner.text\}/)
})

test('#228 文案：双语说明 ZIP 来源和后续选择，按钮明确文件类型', () => {
  const zh = read('src/i18n/zh.ts')
  const en = read('src/i18n/en.ts')
  assert.match(zh, /historyImport: '导入历史会话'/)
  assert.match(zh, /historyImportDescription: '选择 DeepSeek 导出的 ZIP，再决定如何处理已有会话。'/)
  assert.match(zh, /historyImportChooseZip: '选择 ZIP 文件'/)
  assert.match(en, /historyImport: 'Import past conversations'/)
  assert.match(en, /historyImportChooseZip: 'Choose ZIP file'/)
})

test('#94 默认背景：缩略图在按钮行里（44×44）、清除确认键是 danger 实心（基准 ChatBackgroundField.tsx + Settings.module.css:609-626）', () => {
  const field = sliceBetween(screen, 'const ChatBackgroundField', 'export function SettingsAppearancePage')
  assert.match(field, /styles\.backgroundActions/)
  assert.ok(field.indexOf('backgroundPreview') < field.indexOf('backgroundCancel'), '缩略图在按钮左侧')
  assert.match(field, /testId\('settings', 'backgroundConfirm'\)[\s\S]{0,120}variant="danger"/)
  assert.match(screen, /backgroundPreview: \{\s*width: 44,\s*height: 44/)
})

test('#96 流式刷新节奏：设置域不再有任何用户可见字样 / testID 残留', () => {
  for (const f of ['src/i18n/fragments/w14-05.ts', 'packages/ui-native/src/testIDs.ts', 'src/i18n/zh.ts', 'src/i18n/en.ts']) {
    const src = read(f)
    assert.equal(/刷新节奏|flush rate|streamFlushSwitch/.test(src), false, `${f} 仍有「流式刷新节奏」残留`)
  }
})

test('#125 切语言时设置外壳（标题 / 返回）跟随：路由模型与页框都订阅语言', () => {
  assert.match(read('apps/mobile/app/(main)/settings.tsx'), /const localeTranslate = useTranslate\(\)/)
  assert.match(read('apps/mobile/src/presentation/settings/SettingsPageFrame.tsx'), /\n\s*useTranslate\(\)\n/)
})
