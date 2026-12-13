import type { ReactNode } from 'react'
import { Pressable, StyleSheet, TextInput, View } from 'react-native'

import { AppText, COMPACTION_MOUNT_IDS, compactionCorrectionSectionId, liquidGlassRimStyle, useTokens, useUiTheme } from '@jingluo/ui-native'

import { CompactionBar } from './CompactionBar.js'
import { CHAT_COMPACTION_MOUNT_COPY } from './chatCompactionCopy.js'
import { useCompactionBar, type CompactionBarPorts } from './useCompactionBar.js'

export { COMPACTION_MOUNT_IDS, compactionCorrectionSectionId }

export interface ChatCompactionBarHostProps {
  readonly ports: CompactionBarPorts | null
}

export function ChatCompactionBarHost(props: ChatCompactionBarHostProps): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const bar = useCompactionBar(props.ports)
  const editor = bar.correction.editor
  if (!bar.view.visible && !editor.visible && bar.status === null) {
    return null
  }
  return (
    <View>
      <CompactionBar view={bar.view} onToggleExpanded={bar.onToggleExpanded} onAction={bar.onAction} />

      {bar.status === null ? null : (
        <View testID={COMPACTION_MOUNT_IDS.status} style={styles.statusRow}>
          <AppText variant="caption" tone={bar.status.tone === 'ok' ? 'secondary' : 'warning'}>
            {bar.status.text}
          </AppText>
        </View>
      )}

      {editor.visible ? (
        <View
          testID={COMPACTION_MOUNT_IDS.correction}
          accessibilityLabel={CHAT_COMPACTION_MOUNT_COPY.a11y.correctionDialog}
          style={[styles.correction, { backgroundColor: tokens.color.bgElevated, borderColor: tokens.color.border }]}
        >
          <AppText variant="caption" tone="secondary" numberOfLines={2}>
            {CHAT_COMPACTION_MOUNT_COPY.correction.title}
          </AppText>
          <AppText variant="caption" tone="muted" numberOfLines={3}>
            {CHAT_COMPACTION_MOUNT_COPY.correction.hint}
          </AppText>

          <AppText variant="caption" tone="muted">
            {CHAT_COMPACTION_MOUNT_COPY.correction.sectionLabel}
          </AppText>
          <View style={styles.sectionRow} accessibilityRole="radiogroup">
            {bar.correction.sections.map((section) => {
              const selected = section.id === editor.section
              return (
                <Pressable
                  key={section.id}
                  testID={compactionCorrectionSectionId(section.id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected, disabled: editor.busy }}
                  accessibilityLabel={`${CHAT_COMPACTION_MOUNT_COPY.a11y.sectionOption}${section.title}`}
                  disabled={editor.busy}
                  onPress={() => bar.correction.onSelectSection(section.id)}
                  style={[
                    styles.sectionChip,
                    isLiquidGlass
                      ? [
                          {
                            backgroundColor: selected
                              ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.085)')
                              : (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.038)'),
                          },
                          liquidGlassRimStyle(tokens.scheme === 'dark', selected ? 'active' : 'control'),
                        ]
                      : {
                          backgroundColor: selected ? tokens.color.accentSoft : 'transparent',
                          borderColor: selected ? tokens.color.accent : tokens.color.border,
                        },
                  ]}
                >
                  <AppText variant="caption" tone={selected ? 'primary' : 'secondary'} numberOfLines={1}>
                    {section.title}
                  </AppText>
                </Pressable>
              )
            })}
          </View>

          <TextInput
            testID={COMPACTION_MOUNT_IDS.correctionInput}
            accessibilityLabel={CHAT_COMPACTION_MOUNT_COPY.a11y.correctionField}
            multiline
            editable={!editor.busy}
            value={editor.draft}
            onChangeText={bar.correction.onChangeDraft}
            placeholder={CHAT_COMPACTION_MOUNT_COPY.correction.placeholder}
            placeholderTextColor={tokens.color.labelCaption}
            maxLength={500}
            style={[styles.input, { color: tokens.color.text, borderColor: tokens.color.border }]}
          />

          {editor.error === null ? null : (
            <AppText variant="caption" tone="warning" numberOfLines={2}>
              {editor.error}
            </AppText>
          )}

          <View style={styles.actions}>
            <Pressable
              testID={COMPACTION_MOUNT_IDS.correctionCancel}
              accessibilityRole="button"
              accessibilityState={{ disabled: editor.busy }}
              disabled={editor.busy}
              onPress={bar.correction.onCancel}
              style={[styles.action, { borderColor: tokens.color.border }]}
            >
              <AppText variant="caption" tone="secondary">
                {CHAT_COMPACTION_MOUNT_COPY.correction.cancel}
              </AppText>
            </Pressable>
            <Pressable
              testID={COMPACTION_MOUNT_IDS.correctionSubmit}
              accessibilityRole="button"
              accessibilityState={{ disabled: editor.busy }}
              disabled={editor.busy}
              onPress={bar.correction.onSubmit}
              style={[
                styles.action,
                { borderColor: tokens.color.border },
                editor.busy ? styles.actionDisabled : null,
              ]}
            >
              <AppText variant="caption" tone="primary">
                {editor.busy ? CHAT_COMPACTION_MOUNT_COPY.correction.busy : CHAT_COMPACTION_MOUNT_COPY.correction.submit}
              </AppText>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  statusRow: { marginHorizontal: 12, marginBottom: 4 },
  correction: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
    marginHorizontal: 12,
    marginVertical: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  sectionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  sectionChip: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  input: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    minHeight: 64,
    paddingHorizontal: 10,
    paddingVertical: 8,
    textAlignVertical: 'top',
  },
  actions: { flexDirection: 'row', gap: 8, justifyContent: 'flex-end' },
  action: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  actionDisabled: { opacity: 0.45 },
})
