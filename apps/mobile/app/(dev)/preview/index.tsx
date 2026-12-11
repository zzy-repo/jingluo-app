/** 预览目录页 `/preview`。 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { PREVIEW_PAGES } from '../../../src/dev/preview/catalog.js'
import { PREVIEW_STATE_LABEL, PREVIEW_STATES } from '../../../src/dev/preview/state.js'

export default function PreviewCatalogRoute(): ReactNode {
  const router = useRouter()
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.inner} testID="preview-catalog">
      <Text style={styles.title} testID="preview-catalog-title">页面预览目录（UI 预览 / Mock 调试）</Text>
      <Text style={styles.lead}>
        共 {PREVIEW_PAGES.length} 个页面可独立打开。不连后端、不需要登录态、不打开 expo-sqlite：所有数据来自 `apps/mobile/src/dev/mock/**`。
      </Text>
      <Text style={styles.lead}>
        每页都能切四态：{PREVIEW_STATES.map((s) => `${PREVIEW_STATE_LABEL[s]}（${s}）`).join(' / ')}。
      </Text>

      {PREVIEW_PAGES.map((page) => (
        <Pressable
          key={page.id}
          testID={`preview-catalog-item-${page.id}`}
          accessibilityRole="button"
          style={styles.card}
          onPress={() => router.push(`/preview/${page.id}`)}
        >
          <Text style={styles.cardTitle}>
            {page.title}　<Text style={styles.cardMuted}>{page.id}</Text>
          </Text>
          <Text style={styles.cardMuted}>生产路由 {page.route}</Text>
          <Text style={styles.cardLabel}>替代的真实依赖：</Text>
          {page.replaced.map((item) => (
            <Text key={item} style={styles.cardMuted}>· {item}</Text>
          ))}
          <Text style={styles.cardNote}>{page.note}</Text>
        </Pressable>
      ))}

      <View style={styles.footnote}>
        <Text style={styles.cardMuted}>预览是**只读渲染**：所有动作都是空实现，不写盘、不发请求、不改任何既有页面与 ViewModel。</Text>
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#ffffff' },
  inner: { padding: 20, gap: 12, maxWidth: 860, width: '100%', alignSelf: 'center' },
  title: { fontSize: 20, fontWeight: '700' },
  lead: { fontSize: 13, lineHeight: 19, color: '#5c6470' },
  card: { padding: 14, gap: 4, borderRadius: 12, borderWidth: 1, borderColor: '#d9dde3', backgroundColor: '#f6f7f9' },
  cardTitle: { fontSize: 15, fontWeight: '600' },
  cardLabel: { fontSize: 12, marginTop: 4, color: '#16181d' },
  cardMuted: { fontSize: 12, color: '#5c6470' },
  cardNote: { fontSize: 12, marginTop: 6, color: '#b3261e' },
  footnote: { marginTop: 8, paddingTop: 12, borderTopWidth: 1, borderColor: '#d9dde3' },
})
