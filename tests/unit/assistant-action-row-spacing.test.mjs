import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { compileMessageBlocks } from '../../apps/mobile/src/presentation/chat/whalefall/compileMessageBlocks.js'
import { createMessageDocumentSource } from '../../apps/mobile/src/presentation/chat/whalefall/messageDocumentSource.js'
import { stripTrailingMarginBottom } from '../../apps/mobile/src/presentation/chat/whalefall/trimTrailingMargin.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const readRepo = (rel) => readFile(path.join(ROOT, rel), 'utf8')

const THEME = {
  mode: 'light',
  text: '#18191C',
  background: '#FFFFFF',
  muted: '#666666',
  accent: '#3964FE',
  codeBackground: '#F5F5F5',
}

test('stripTrailingMarginBottom 仅清零末尾透明容器链路 marginBottom，保留前序段落间距与 WeakMap 引用稳定', async () => {
  const { createContentSurface } = await import(
    pathToFileURL(path.join(ROOT, 'apps/mobile/node_modules/@whalefall/renderer/dist/native/index.js')).href
  )

  const compiled = compileMessageBlocks('m-space', '第一段正文。\n\n第二段结束。', { streaming: false })
  const section = compiled.sections[0]
  assert.equal(section?.kind, 'surface')

  const source = createMessageDocumentSource({
    scopeKey: 'm-space-scope',
    documentId: 'm-space-doc',
    epoch: 'epoch-1',
    initialBlocks: section.blocks,
    initialRevision: 0,
  })
  const handle = createContentSurface(
    {
      documentKey: source.key,
      epoch: 'epoch-1',
      source,
      options: {
        theme: THEME,
        fontSize: 16,
        lineHeight: 28,
        fontScale: 1,
        locale: 'zh-CN',
        selectable: true,
        enableUiActions: true,
        allowedUiActionIds: [],
        latexProfile: 'chat-beautify',
      },
      onEvent: () => {},
    },
    {
      primitives: {
        createElement(type, props) {
          return { type, props }
        },
      },
      resources: { pagingContract: 'opaque-anchor' },
    },
  )
  handle.setViewportWidth(320)
  await handle.mount()

  const blockIds = handle.getBlockIds()
  const rawNode = handle.renderBlockItem(blockIds[blockIds.length - 1], { viewport: 'host', requestAssets: true })
  assert.equal(rawNode.style.marginBottom, 12, '原始 block-shell 带有 marginBottom=12')

  const trimmed = stripTrailingMarginBottom(rawNode)
  assert.equal(rawNode.style.marginBottom, 12, '不得原地篡改原始冻结节点')
  assert.equal(trimmed.style.marginBottom, 0, '外层 block-shell 尾距应归零')

  const trimmedParagraphs = trimmed.children[0].children
  assert.equal(trimmedParagraphs.length, 2)
  assert.equal(trimmedParagraphs[0].style.marginBottom, 6, '前序段落间距应完整保留')
  assert.equal(trimmedParagraphs[1].style.marginBottom, 0, '最末段落 marginBottom 应归零')

  assert.equal(stripTrailingMarginBottom(rawNode), trimmed, '同一节点多次调用应命中 WeakMap 返回相同引用')

  handle.dispose()
})

test('stripTrailingMarginBottom 对带边框/背景/paddingBottom 的装饰容器止步不破坏内边距', () => {
  const decorated = Object.freeze({
    kind: 'container',
    nodeId: 'm:card/0',
    style: Object.freeze({ backgroundColor: '#F3F4F6', marginBottom: 10, paddingBottom: 12 }),
    children: Object.freeze([
      Object.freeze({
        kind: 'container',
        nodeId: 'm:card/inner',
        style: Object.freeze({ marginBottom: 6 }),
        children: Object.freeze([]),
      }),
    ]),
  })

  assert.equal(stripTrailingMarginBottom(decorated), decorated)
})

test('聊天消息底部间距契约：ChatBubble 不夹层 16px、ReplyArea 顶部收紧、WhaleFallRichBody 尾块独立裁剪不污染 rowCache', async () => {
  const [whaleFallBody, chatBubble, replyArea, workbench, workbenchClassic] = await Promise.all([
    readRepo('apps/mobile/src/presentation/chat/WhaleFallRichBody.tsx'),
    readRepo('packages/ui-native/src/components/ChatBubble.tsx'),
    readRepo('packages/ui-native/src/chat/ReplyArea.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    readRepo('apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx'),
  ])

  assert.match(chatBubble, /const CONTAINER_PADDING_BOTTOM = 0\b/)
  assert.match(chatBubble, /const ASSISTANT_BODY_PADDING_BOTTOM = 4\b/)
  assert.match(
    replyArea,
    /bottom:\s*\{[^}]*paddingTop:\s*metrics\.space\.xxs,\s*paddingBottom:\s*metrics\.space\.xs/,
  )
  assert.match(workbench, /messageRow:\s*\{\s*flexDirection:\s*'column',\s*paddingBottom:\s*metrics\.space\.lg\s*\}/)
  assert.match(workbenchClassic, /messageRow:\s*\{\s*flexDirection:\s*'column',\s*paddingBottom:\s*metrics\.space\.lg\s*\}/)
  assert.match(whaleFallBody, /trimTrailingMargin=\{sectionIndex === compiled\.sections\.length - 1\}/)
  assert.match(whaleFallBody, /!isTrimmedTailBlock && inputBlock !== undefined && blockRows\.length > 0/)
})
