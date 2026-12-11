/** 单页预览 `/preview/<page>?state=<normal|error|loading|empty>`。 */
import { useLocalSearchParams, useRouter } from 'expo-router'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { findPreviewPage } from '../../../src/dev/preview/catalog.js'
import { PreviewScreen } from '../../../src/dev/preview/PreviewScreen.js'
import { PreviewShell } from '../../../src/dev/preview/PreviewShell.js'
import { parsePreviewState, type PreviewState } from '../../../src/dev/preview/state.js'

export default function PreviewPageRoute(): ReactNode {
  const params = useLocalSearchParams<{ page?: string; state?: string }>()
  const router = useRouter()
  const rawPage = typeof params.page === 'string' ? params.page : ''
  const page = findPreviewPage(rawPage)
  const routeState = parsePreviewState(params.state)
  const [state, setState] = useState<PreviewState>(routeState)

  useEffect(() => {
    setState(routeState)
  }, [routeState])

  const changeState = useCallback(
    (next: PreviewState) => {
      setState(next)
      router.setParams({ state: next })
    },
    [router],
  )

  if (page === null) {
    return (
      <View style={styles.missing}>
        <Text style={styles.missingTitle}>没有这个预览页：{rawPage === '' ? '（空）' : rawPage}</Text>
        <Text style={styles.missingText}>可用：login / wallet / chat / settings。回目录看完整清单。</Text>
      </View>
    )
  }

  return (
    <PreviewShell page={page} state={state} onStateChange={changeState} onBack={() => router.push('/preview')}>
      <PreviewScreen page={page.id} state={state} />
    </PreviewShell>
  )
}

const styles = StyleSheet.create({
  missing: { flex: 1, padding: 24, gap: 8, backgroundColor: '#ffffff' },
  missingTitle: { fontSize: 16, fontWeight: '600' },
  missingText: { fontSize: 13, color: '#5c6470' },
})
