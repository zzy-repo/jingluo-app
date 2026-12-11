/** 预览外壳：标题 + 四态切换条 + Mock 说明 + 失败展示错误原文的 ErrorBoundary。 */
import { Component, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { PreviewPageEntry } from './catalog.js'
import { PREVIEW_STATE_HINT, PREVIEW_STATE_LABEL, PREVIEW_STATES, type PreviewState } from './state.js'

const PALETTE = {
  bg: '#ffffff',
  bar: '#f6f7f9',
  border: '#d9dde3',
  text: '#16181d',
  muted: '#5c6470',
  active: '#16181d',
  activeText: '#ffffff',
  danger: '#b3261e',
} as const

class PreviewBoundary extends Component<{ readonly children: ReactNode }, { readonly error: Error | null }> {
  override state: { readonly error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { readonly error: Error } {
    return { error }
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children
    return (
      <ScrollView style={styles.body} contentContainerStyle={styles.boundaryInner}>
        <Text style={styles.boundaryTitle}>这一页在预览环境里渲染失败（原文如下）</Text>
        <Text style={styles.muted}>{this.state.error.message}</Text>
        <Text style={styles.muted}>{this.state.error.stack ?? ''}</Text>
      </ScrollView>
    )
  }
}

export const PreviewShell = ({
  page,
  state,
  onStateChange,
  onBack,
  children,
}: {
  readonly page: PreviewPageEntry
  readonly state: PreviewState
  readonly onStateChange: (next: PreviewState) => void
  readonly onBack: () => void
  readonly children: ReactNode
}): ReactNode => (
  <View style={styles.root} testID="preview-shell">
    <View style={styles.bar}>
      <Pressable accessibilityRole="button" testID="preview-back" onPress={onBack} style={styles.back}>
        <Text style={styles.backText}>‹ 页面目录</Text>
      </Pressable>
      <Text style={styles.title} testID="preview-page-title">{page.title}</Text>
      <Text style={styles.muted}>生产路由 {page.route}</Text>
      <View style={styles.chips}>
        {PREVIEW_STATES.map((item) => {
          const active = item === state
          return (
            <Pressable
              key={item}
              accessibilityRole="button"
              testID={`preview-state-${item}`}
              onPress={() => onStateChange(item)}
              style={[styles.chip, active ? styles.chipActive : null]}
            >
              <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                {PREVIEW_STATE_LABEL[item]}
                {active ? `（${item}）` : ''}
              </Text>
            </Pressable>
          )
        })}
      </View>
      <Text style={styles.muted} testID="preview-state-hint">
        当前态 {state}：{PREVIEW_STATE_HINT[state]}
      </Text>
      <Text style={styles.note} testID="preview-mock-note">{page.note}</Text>
    </View>
    <View style={styles.body}>
      <PreviewBoundary>{children}</PreviewBoundary>
    </View>
  </View>
)

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: PALETTE.bg },
  bar: { paddingHorizontal: 12, paddingVertical: 10, gap: 6, backgroundColor: PALETTE.bar, borderBottomWidth: 1, borderColor: PALETTE.border },
  back: { alignSelf: 'flex-start', paddingVertical: 2 },
  backText: { fontSize: 13, color: PALETTE.muted },
  title: { fontSize: 16, fontWeight: '600', color: PALETTE.text },
  muted: { fontSize: 12, color: PALETTE.muted },
  chips: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 2 },
  chip: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, borderColor: PALETTE.border, backgroundColor: '#ffffff' },
  chipActive: { backgroundColor: PALETTE.active, borderColor: PALETTE.active },
  chipText: { fontSize: 13, color: PALETTE.text },
  chipTextActive: { color: PALETTE.activeText },
  note: { fontSize: 12, color: PALETTE.danger },
  body: { flex: 1, minHeight: 0, backgroundColor: PALETTE.bg },
  boundaryInner: { padding: 16, gap: 8 },
  boundaryTitle: { fontSize: 14, fontWeight: '600', color: PALETTE.danger },
})
