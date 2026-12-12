/**
 * #193（P1 回归）：聊天输入框在 Web 上必须**随行数长高**，到 336px 封顶后才在框内滚动。
 *
 * 现场（8095@c88a48d，batch4 产物）与基线（8097 / 92b87a2）的差：
 *   · 8095：4 行时输入框仍 42px（内容 `scrollHeight` 108 被裁），13 行长文本同样 42px；
 *   · 8097：4 行 108px、长文本长到 336px 封顶后内部滚动。
 *
 * 根因：旧版靠一对兄弟节点 —— 隐藏的 `.mirror`（同字体/内距/换行、`max-height: 336`）参与布局把容器撑高，
 * 真正的 `.textarea` 是 `position: absolute; height: 100%`；RN 版当初只搬了 `.textarea` 那一半，
 * `react-native-web` 把它落成固定 `rows` 的 `<textarea>`，于是永远停在 `minHeight`（窄屏 42）。
 *
 * 能测到哪一层：`.tsx` 在 node 里加载不了（无 RN 运行时），所以这里按仓内既有惯例**钉源码形状 + 算几何**；
 * 真实像素级行为由 t59 的 Playwright 实测（390×844 / 360×800：空态 42、4 行 108、长文本 336 封顶 + 内部滚动）。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const COMPOSER = path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatComposer.tsx')
/** 平台判定的唯一落点（分层重构 `ee3340ad`：presentation 层不许直接读 `Platform.OS`） */
const PLATFORM_ADAPTER = path.join(ROOT, 'apps/mobile/src/presentation/chat/chatPlatformAdapter.ts')

const source = () => readFile(COMPOSER, 'utf8')
const numberAfter = (src, pattern, label) => {
  const m = pattern.exec(src)
  assert.ok(m !== null, `ChatComposer.tsx 里找不到${label}`)
  return Number(m[1])
}

test('#193 几何常量与基线一致：行高 24 / 上内距 12 / 上限 336', async () => {
  const src = await source()
  const lineHeight = numberAfter(src, /const LINE_HEIGHT_INPUT = (\d+)/, ' LINE_HEIGHT_INPUT')
  const padTop = numberAfter(src, /const INPUT_PADDING_TOP = (\d+)/, ' INPUT_PADDING_TOP')
  const maxHeight = numberAfter(src, /const TEXTAREA_MAX_HEIGHT = (\d+)/, ' TEXTAREA_MAX_HEIGHT')

  assert.equal(lineHeight, 24, '行高必须与旧版 `--line-height: 24px` 一致')
  assert.equal(padTop, 12, '上内距必须与旧版 `--input-padding-top` 一致')
  assert.equal(maxHeight, 336, '上限必须是旧版 `.mirror` 的 max-height: 336')

  // 现场基线：4 行 = 24×4 + 12 = 108；13 行短行 = 324（仍在上限内，应完全展开）；更长的内容才封顶到 336。
  assert.equal(lineHeight * 4 + padTop, 108, '4 行必须正好 108px（8097 基线实测值）')
  assert.ok(lineHeight * 13 + padTop <= maxHeight, '13 行短行（324）必须仍在上限内 ⇒ 完全展开、不出现滚动')
  assert.ok(lineHeight * 19 + padTop > maxHeight, '超过上限的内容必须被封顶到 336 后内部滚动')
})

test('#193 窄屏空态高度为一行加内距，共 36px', async () => {
  const src = await source()
  const lineHeight = numberAfter(src, /const LINE_HEIGHT_INPUT = (\d+)/, ' LINE_HEIGHT_INPUT')
  const padTop = numberAfter(src, /const INPUT_PADDING_TOP = (\d+)/, ' INPUT_PADDING_TOP')
  assert.match(src, /const textareaMinHeight = calculateComposerMinHeight\(isNarrow\)/)
  assert.equal(lineHeight + padTop, 36)
})

test('#193 Web 必须有镜像层（旧版 `.mirror` 的另一半），且原生分支不渲染它', async () => {
  const src = await source()
  // 分层重构（`ee3340ad`）：`check:ui-layers` 的 UI-PLATFORM-CAPABILITY 门禁不许 presentation 层
  // 直接拿 `Platform.OS` 代理宿主能力，平台判定收进适配器，视图只问**语义**函数。
  // 原意图（只有 Web 需要自己撑高）不变：分流点仍是 `isWeb`，判据仍是 `Platform.OS === 'web'`。
  assert.match(src, /const isWeb = multilineInputNeedsMirror\(\)/, '必须按平台分流（只有 Web 需要自己撑高）')
  assert.doesNotMatch(src, /Platform\.OS/, 'presentation 层的视图不许直接读 Platform.OS（必须经适配器）')
  const adapter = await readFile(PLATFORM_ADAPTER, 'utf8')
  assert.match(
    adapter,
    /export const usesWebChatRenderer = \(\): boolean => Platform\.OS === 'web'[\s\S]*?export const multilineInputNeedsMirror = usesWebChatRenderer/,
    '镜像层判定的平台口径必须仍落在 Platform.OS === \'web\' 上（语义没被搬空）'
  )
  assert.match(src, /\{isWeb \? \(\s*<Text/, '镜像层必须只在 Web 渲染（原生 TextInput 自己会长高）')

  const mirrorBlock = /\{isWeb \? \(\s*<Text([\s\S]*?)<\/Text>\s*\) : null\}/.exec(src)
  assert.ok(mirrorBlock !== null, '找不到 Web 镜像层的 JSX 块')
  const block = mirrorBlock[1]
  assert.match(block, /\$\{(?:props\.draft|activeDraft)\}\\n/, '镜像层必须渲染 draft（末尾补换行，与旧版 `${text}\\n` 一致）')
  assert.match(block, /styles\.mirror/, '镜像层必须带 mirror 样式（隐藏但参与布局）')
  assert.match(block, /maxHeight: TEXTAREA_MAX_HEIGHT/, '镜像层必须用同一份 336 上限')
  assert.match(block, /minHeight: textareaMinHeight/, '镜像层必须有同一份最小高度（空态 42 的来源）')

  // 镜像层必须在输入框**之前**（先撑高、后铺满），否则绝对定位的输入框没有高度可铺。
  // 只在真正的 JSX 区域内取下标（文件头与行内注释里也会出现这两个词）。
  const jsxStart = src.indexOf('<Pressable onPress={focusInput} style={styles.textareaWrapper}>')
  assert.ok(jsxStart > 0, '找不到 textareaWrapper 的 JSX 起点')
  const jsx = src.slice(jsxStart)
  const mirrorAt = jsx.indexOf('{isWeb ? (')
  const inputAt = jsx.indexOf('<TextInput')
  assert.ok(mirrorAt > 0 && inputAt > 0 && mirrorAt < inputAt, '镜像层必须排在 TextInput 之前')
})

test('#193 输入框在 Web 上绝对定位铺满镜像层；原生仍传 numberOfLines={1}', async () => {
  const src = await source()
  assert.match(src, /isWeb \? styles\.inputOverlay : null/, 'Web 必须给输入框铺满父层的覆盖样式')
  const overlay = /inputOverlay: \{([\s\S]*?)\},/.exec(src)
  assert.ok(overlay !== null, '找不到 inputOverlay 样式定义')
  for (const needle of ["position: 'absolute'", "height: '100%", 'top: 0', 'left: 0', 'right: 0', 'bottom: 0']) {
    assert.ok(overlay[1].includes(needle), `inputOverlay 缺 ${needle}（旧版 .textarea 是 position: absolute; height: 100%）`)
  }

  const mirrorStyle = /mirror: \{([^}]*)\}/.exec(src)
  assert.ok(mirrorStyle !== null, '找不到 mirror 样式定义')
  assert.match(mirrorStyle[1], /opacity: 0/, '镜像层必须不可见（RN 没有 visibility，用 opacity 0）')
  assert.ok(!mirrorStyle[1].includes('absolute'), '镜像层不能绝对定位 —— 它必须参与布局才能撑高')

  // ToggleChip 的一行标签与输入框无关。只检查实际编辑器，并忽略其历史注释。
  const input = /<TextInput\b([\s\S]*?)^\s*\/>/m.exec(src)
  assert.ok(input !== null, '找不到 TextInput 的 JSX 块')
  const inputProps = input[1].replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
  assert.match(inputProps, /\bmultiline\b/, '输入框必须启用 multiline')
  assert.deepEqual(
    Array.from(inputProps.matchAll(/\bscrollEnabled\s*=\s*\{([^}]+)\}/g), match => match[1]),
    ['isWeb ? undefined : true'],
    'Web 不能固定单行死高（由镜像层撑高）；原生开启内部滚动',
  )
})
