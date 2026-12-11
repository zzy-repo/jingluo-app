import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// React Native is not booted by the Node layer; the real layout and panel visibility
// at 360/390 are checked separately by the chat-home visual case.
const source = () => readFile(new URL('../../apps/mobile/src/presentation/chat/ChatComposer.tsx', import.meta.url), 'utf8')

test('#206 renders the old file button only in the no-panel fallback branch', async () => {
  const src = await source()
  assert.match(src, /attachmentPanel === undefined \? \([\s\S]*?testId\('chat', 'composerAttach'\)[\s\S]*?pickerRef\?\.current[\s\S]*?pickFile\(\)[\s\S]*?onNotice\?\.\(props\.attachUnavailableHint\)[\s\S]*?\) : null\s*\) : \(\s*<CircleIconButton\s+testID=\{CHAT_TOOL_IDS\.chatToolAttachmentPanel\}/)
})

test('#206 renders the full thinking label without a collapse path', async () => {
  const src = await source()
  assert.match(src, /<ToggleChip\s+testID=\{THINKING_CHIP_ID\}/)
  assert.match(src, /<Text[^>]*>\s*\{props\.label\}\s*<\/Text>/)
  assert.doesNotMatch(src, /labelHidden/)
})

test('#211 only offers search when the caller provides a supported toggle', async () => {
  const src = await source()
  assert.match(src, /props\.onToggleSearch === undefined \? null : \(\s*<ToggleChip[\s\S]*?composerSearch[\s\S]*?props\.onToggleSearch\?\.\(props\.searchOn !== true\)/)
})

test('#206 forwards distinct album and file actions to the attached panel', async () => {
  const src = await source()
  assert.match(src, /<AttachmentPanel\s+visible=\{attachmentPanelVisible\}\s+onPickFromLibrary=\{attachmentPanel\.onPickFromLibrary\}\s+onPickFile=\{attachmentPanel\.onPickFile\}/)
})
