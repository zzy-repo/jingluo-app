import { useEffect, useState, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { useTokens } from '@jingluo/ui-native'
import { creativeBranchLabels, creativeBranchSourceLabel } from './chatRichViewModel.js'
import type { ChatDrawerPorts } from './chatDrawerPorts.js'

export function CreativeBranchSource(props: {
  readonly sourceId: string
  readonly ports: Pick<ChatDrawerPorts, 'listSummaries'>
  readonly summaries?: readonly { readonly id: string; readonly title: string }[] | null
  readonly onReturn: (id: string) => void
}): ReactNode {
  const { sourceId, ports, summaries, onReturn } = props
  const tokens = useTokens()
  const [fetchedTitle, setFetchedTitle] = useState<string | null | undefined>()
  const hasMemorySummaries = summaries !== undefined && summaries !== null
  const cachedTitle = hasMemorySummaries
    ? (summaries.find((session) => session.id === sourceId)?.title ?? null)
    : undefined

  useEffect(() => {
    if (hasMemorySummaries) return
    let active = true
    void ports.listSummaries().then((list) => {
      if (active) setFetchedTitle(list.find((session) => session.id === sourceId)?.title ?? null)
    }).catch(() => {
      if (active) setFetchedTitle(null)
    })
    return () => { active = false }
  }, [hasMemorySummaries, ports, sourceId])

  const title = hasMemorySummaries ? cachedTitle : fetchedTitle
  if (title === undefined) return null
  return (
    <View style={{ paddingHorizontal: tokens.space.md }}>
      <Text style={[tokens.type.caption, { color: tokens.color.textMuted }]}>
        {creativeBranchSourceLabel(title)}
      </Text>
      {title !== null ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => onReturn(sourceId)}
          style={{ alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44 }}
        >
          <Text style={[tokens.type.ui, { color: tokens.color.text }]}>
            {creativeBranchLabels().returnToSource}
          </Text>
        </Pressable>
      ) : null}
    </View>
  )
}
