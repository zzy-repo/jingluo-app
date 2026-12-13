import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { liquidGlassRimStyle, useTokens, useUiTheme } from '@jingluo/ui-native'
import { COMPACTION_IDS, compactionSectionId } from '@jingluo/ui-native/testIDs'
import type { CompactionBarActionId, CompactionBarView } from './compactionVisibleState.js'

export interface CompactionBarProps {
  readonly view: CompactionBarView
  readonly onToggleExpanded: () => void
  readonly onAction: (id: CompactionBarActionId) => void
}

export function CompactionBar(props: CompactionBarProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const view = props.view
  if (!view.visible) {
    return null
  }
  const labelColor = isLiquidGlass ? tokens.color.text : LABEL
  const subColor = isLiquidGlass ? tokens.color.textSecondary : SUB
  const accentColor = isLiquidGlass ? tokens.color.text : ACCENT
  const borderColor = isLiquidGlass ? (isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.09)') : BORDER
  return (
    <View
      testID={COMPACTION_IDS.bar}
      style={[
        styles.bar,
        isLiquidGlass
          ? {
              borderRadius: 16,
              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.88)',
              ...liquidGlassRimStyle(isDark, 'card'),
            }
          : null,
      ]}
    >
      <Pressable
        testID={COMPACTION_IDS.toggle}
        accessibilityRole="button"
        accessibilityLabel={view.headline}
        onPress={props.onToggleExpanded}
        style={styles.header}
      >
        <Text style={[styles.headline, { color: labelColor }]} numberOfLines={1}>
          {view.headline}
        </Text>
        <Text style={[styles.toggle, { color: accentColor }]}>{view.toggleLabel}</Text>
      </Pressable>
      {view.expanded ? (
        <View style={[styles.body, { borderTopColor: borderColor }]}>
          <Text style={[styles.disclosure, { color: subColor }]}>{view.disclosure}</Text>
          {view.technical === null ? null : (
            <Text testID={COMPACTION_IDS.technical} style={[styles.technical, { color: subColor }]} numberOfLines={2}>
              {view.technical.label}
            </Text>
          )}
          {view.sections.map((section) => (
            <View key={section.id} testID={compactionSectionId(section.id)} style={styles.section}>
              <Text style={[styles.sectionTitle, { color: labelColor }]}>{section.title}</Text>
              {section.empty ? (
                <Text style={[styles.itemEmpty, { color: subColor }]}>{section.emptyHint}</Text>
              ) : (
                section.items.map((item, index) => (
                  <Text key={`${section.id}-${index}`} style={[styles.item, { color: labelColor }]}>
                    {item}
                  </Text>
                ))
              )}
            </View>
          ))}
          <Text style={[styles.correctionHint, { color: subColor }]}>{view.correctionHint}</Text>
          <View style={styles.actions}>
            {view.actions.map((action) => (
              <Pressable
                key={action.id}
                testID={action.id === 'recompact' ? COMPACTION_IDS.recompact : COMPACTION_IDS.correct}
                accessibilityRole="button"
                accessibilityState={{ disabled: action.disabled }}
                disabled={action.disabled}
                onPress={() => props.onAction(action.id)}
                style={[
                  styles.action,
                  isLiquidGlass
                    ? {
                        borderRadius: 999,
                        borderColor,
                        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.05)',
                      }
                    : null,
                  action.disabled ? styles.actionDisabled : null,
                ]}
              >
                <Text style={[styles.actionLabel, { color: accentColor }]}>{action.label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  )
}

const BORDER = '#d9dee5'
const LABEL = '#1d2129'
const SUB = '#6b7280'
const ACCENT = '#2b6cf6'

const styles = StyleSheet.create({
  bar: {
    borderColor: BORDER,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: 12,
    marginVertical: 6,
    overflow: 'hidden',
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  headline: { color: LABEL, flexShrink: 1, fontSize: 13 },
  toggle: { color: ACCENT, fontSize: 13, marginLeft: 8 },
  body: { borderTopColor: BORDER, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10 },
  disclosure: { color: SUB, fontSize: 12, lineHeight: 18 },
  technical: { color: SUB, fontVariant: ['tabular-nums'], fontSize: 11, lineHeight: 16, marginTop: 4 },
  section: { marginTop: 10 },
  sectionTitle: { color: LABEL, fontSize: 13, fontWeight: '600', marginBottom: 4 },
  item: { color: LABEL, fontSize: 13, lineHeight: 20 },
  itemEmpty: { color: SUB, fontSize: 13, lineHeight: 20 },
  correctionHint: { color: SUB, fontSize: 12, lineHeight: 18, marginTop: 12 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 10 },
  action: {
    borderColor: BORDER,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  actionDisabled: { opacity: 0.45 },
  actionLabel: { color: ACCENT, fontSize: 13 },
})
