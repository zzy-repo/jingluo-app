import { memo, useState, type ReactNode } from 'react'
import { CodeBlockCard } from '@jingluo/ui-native'
import {
  chatRichText,
  codeBlockView,
  DEFAULT_CODE_TOOLBAR_STATE,
  toggleCodeToolbar,
  type CodeToolbarKey,
  type CodeToolbarState,
} from '../chatRichViewModel.js'

export interface CodeBlockFallbackProps {
  readonly source: string
  readonly language?: string | null
  readonly onCopy?: (text: string) => void
  readonly onDownloadCode?: (payload: { readonly fileName: string; readonly text: string }) => void
  readonly testID?: string
}

/**
 * 生产客户端统一代码块卡片包装：
 * 用于普通 Markdown 代码块、受控 HTML「源码」模式、以及 HTML / Mermaid 渲染异常时的无感降级。
 */
export const CodeBlockFallback = memo(function CodeBlockFallback(props: CodeBlockFallbackProps): ReactNode {
  const [toolbar, setToolbar] = useState<CodeToolbarState>(DEFAULT_CODE_TOOLBAR_STATE)
  const view = codeBlockView({
    source: props.source,
    language: props.language ?? null,
    toolbar,
  })
  const toggle = (key: CodeToolbarKey) => {
    setToolbar((prev) => toggleCodeToolbar(prev, key))
  }
  return (
    <CodeBlockCard
      testID={props.testID}
      languageLabel={view.languageLabel}
      lines={view.lines}
      gutterWidth={view.gutterWidth}
      showLineNumbers={view.toolbar.showLineNumbers}
      wrap={view.toolbar.wrap}
      labels={{
        lineNumbers: chatRichText('chat.code.toolbar.lineNumbers'),
        wrap: chatRichText('chat.code.toolbar.wrap'),
        copy: chatRichText('chat.code.toolbar.copy'),
        download: chatRichText('chat.code.toolbar.download'),
      }}
      onToggleLineNumbers={() => toggle('lineNumbers')}
      onToggleWrap={() => toggle('wrap')}
      onCopy={() => props.onCopy?.(view.copyText)}
      onDownload={() => props.onDownloadCode?.({ fileName: view.downloadFileName, text: view.copyText })}
    />
  )
})
