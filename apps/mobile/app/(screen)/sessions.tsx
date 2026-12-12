/**
 * 移动端「会话抽屉」—— 分组列表 / 置顶 / 重命名 / 删除 / 0ms 本地过滤 + 异步全文搜索。
 * 业务状态在 `apps/mobile/src/presentation/sessions/useSessionsScreen.ts`，端口由壳装配层注入。
 */
import { FlashList } from '@shopify/flash-list'
import { Link, useLocalSearchParams, useRouter, type Href } from 'expo-router'
import type { ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'

import { useGlassAmbientBackdrop, useTokens, useUiTheme, type Tokens } from '@jingluo/ui-native'
import { IconPinOutline16 } from '@jingluo/ui-native/icons'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { createSessionsScreen, useSessionsScreen } from '../../src/presentation/sessions/index.js'
import { createSessionSwitchController } from '../../src/presentation/sessions/sessionSwitchController.js'
import { showAlert } from '../../src/shell/appAlert.js'
import { createSessionsPortsFromContainer } from '../../src/shell/sessionsScreenWiring.js'
import type { SessionsScreenPorts } from '../../src/presentation/sessions/index.js'
import type { SessionSummary } from '../../../../src/services/contracts/chat.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'

const UNAVAILABLE_HINT = '该功能暂不可用'
const unavailableText = (label: string): string => `${UNAVAILABLE_HINT}：${label}`

/** 构造返回主工作台并切换到指定会话的目标路由（`null` 表示新建对话）。 */
export const buildSessionSwitchHref = (sessionId: string | null, searchMessageId?: string): Href => {
  const target = sessionId === null || sessionId.trim() === '' ? 'new' : sessionId
  return { pathname: '/', params: { sessionId: target, ...(searchMessageId && target !== 'new' ? { searchMessageId } : {}) } }
}

/** SES-04：后台全文检索的防抖窗口（输入当帧先做 0ms 内存标题过滤）。 */
const SESSION_SEARCH_DEBOUNCE_MS = 250

type Row =
  | { readonly kind: 'group'; readonly key: string; readonly label: string }
  | { readonly kind: 'session'; readonly key: string; readonly session: SessionSummary }

export default function SessionsScreen(): ReactNode {
  const insets = useScreenInsets()
  const runtime = useShellRuntime()
  const router = useRouter()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const sessionsAmbient = useGlassAmbientBackdrop(tokens.scheme === 'dark')
  const styles = useMemo(() => createStyles(tokens, isLiquidGlass), [tokens, isLiquidGlass])
  const activeTextColor = tokens.scheme === 'dark' ? tokens.palette.bluish00 : tokens.color.accent

  const params = useLocalSearchParams<{ current?: string; query?: string }>()
  const initialQuery = typeof params.query === 'string' ? params.query.trim() : ''
  const currentParam = typeof params.current === 'string' ? params.current.trim() : ''
  const currentSessionId = currentParam === '' || currentParam === 'new' ? null : currentParam

  const ports: SessionsScreenPorts = useMemo(
    () => (runtime.container === null ? {} : createSessionsPortsFromContainer(runtime.container)),
    [runtime.container],
  )

  const screen = useMemo(() => createSessionsScreen(ports), [ports])
  const state = useSessionsScreen(screen)
  const [searchInput, setSearchInput] = useState(initialQuery)
  const [renaming, setRenaming] = useState<{ readonly id: string; readonly title: string } | null>(null)
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (searchTimer.current !== null) {
        clearTimeout(searchTimer.current)
        searchTimer.current = null
      }
    },
    [],
  )

  useEffect(() => {
    if (state.blocks.list.wired) {
      void screen.refresh()
    }
  }, [screen, state.blocks.list.wired])

  useEffect(() => {
    if (initialQuery !== '') {
      setSearchInput(initialQuery)
      if (state.blocks.search.wired) void screen.setQuery(initialQuery)
    }
  }, [initialQuery, screen, state.blocks.search.wired])

  // 会话切换闸门（E 线）：一次点击只放行一次 replace，避免并发栈重叠崩溃。
  const switchControllerRef = useRef(createSessionSwitchController())
  const replaceToSession = (target: string, searchMessageId?: string): void => {
    if (!switchControllerRef.current.request(target)) return
    const ready = switchControllerRef.current.takeReady()
    if (ready === null) return
    router.replace(buildSessionSwitchHref(ready === 'new' ? null : ready, searchMessageId))
  }

  const trimmedQuery = searchInput.trim()
  const fullTextReady = trimmedQuery !== '' && state.search.kind === 'ok' && state.search.query === trimmedQuery

  const onSelectSession = (sessionId: string): void => {
    const hit = fullTextReady && state.search.kind === 'ok'
      ? state.search.hits?.find((entry) => entry.sessionId === sessionId)
      : undefined
    replaceToSession(sessionId, hit?.messageId ?? undefined)
  }

  const onStartNewSession = (): void => {
    replaceToSession('new')
  }

  const confirmDeleteSession = (session: SessionSummary): void => {
    void showAlert({
      title: translateUntrusted('deleteSessionModalContentTitle'),
      message: translateUntrusted('deleteSessionWithFilesDescription'),
      buttons: [
        { key: 'cancel', text: translateUntrusted('cancel'), style: 'cancel' },
        { key: 'delete', text: translateUntrusted('delete'), style: 'destructive' },
      ],
    }).then((choice) => {
      if (choice === 'delete') {
        void screen.removeSession(session.id)
      }
    })
  }

  const rows = useMemo((): Row[] => {
    if (trimmedQuery === '') {
      const out: Row[] = []
      for (const group of state.groups) {
        out.push({ kind: 'group', key: `g:${group.key}`, label: group.label })
        for (const session of group.sessions) {
          out.push({ kind: 'session', key: `s:${session.id}`, session })
        }
      }
      return out
    }
    const needle = trimmedQuery.toLowerCase()
    const localMatches = state.summaries.filter((session) => session.title.toLowerCase().includes(needle))
    if (!fullTextReady) {
      return localMatches.map((session) => ({ kind: 'session', key: `s:${session.id}`, session }))
    }
    const seen = new Set<string>()
    const merged: SessionSummary[] = []
    for (const session of state.visibleSummaries) {
      seen.add(session.id)
      merged.push(session)
    }
    for (const session of localMatches) {
      if (!seen.has(session.id)) {
        seen.add(session.id)
        merged.push(session)
      }
    }
    return merged.map((session) => ({ kind: 'session', key: `s:${session.id}`, session }))
  }, [fullTextReady, state.groups, state.summaries, state.visibleSummaries, trimmedQuery])

  const deleteBlock = state.blocks.delete
  const pinBlock = state.blocks.pin
  const renameBlock = state.blocks.rename

  return (
    <View style={[styles.page, { paddingTop: insets.top, paddingBottom: insets.bottom, backgroundColor: tokens.color.bg }]}>
      {sessionsAmbient}
      <View style={styles.headerRow}>
        <Text style={styles.title}>会话</Text>
        <View style={styles.rowActions}>
          <Pressable style={styles.action} onPress={onStartNewSession}>
            <Text style={styles.actionText}>{translateUntrusted('newChat')}</Text>
          </Pressable>
          <Link href="/" asChild>
            <Pressable style={styles.action}>
              <Text style={styles.actionText}>返回聊天</Text>
            </Pressable>
          </Link>
        </View>
      </View>

      <TextInput
        style={styles.search}
        placeholder="搜索会话（全文）"
        placeholderTextColor={tokens.color.textMuted}
        value={searchInput}
        onChangeText={(text) => {
          setSearchInput(text)
          if (searchTimer.current !== null) {
            clearTimeout(searchTimer.current)
            searchTimer.current = null
          }
          if (text.trim() === '') {
            void screen.setQuery(text)
            return
          }
          searchTimer.current = setTimeout(() => {
            searchTimer.current = null
            void screen.setQuery(text)
          }, SESSION_SEARCH_DEBOUNCE_MS)
        }}
        autoCorrect={false}
      />
      {state.search.kind === 'unwired' ? (
        <Text style={styles.warn} accessibilityRole="alert">
          {unavailableText(state.blocks.search.label)}
        </Text>
      ) : null}
      {trimmedQuery !== '' && state.search.kind === 'searching' ? <ActivityIndicator /> : null}
      {fullTextReady ? <Text style={styles.muted}>{`命中 ${rows.length} 条`}</Text> : null}
      {trimmedQuery !== '' && state.search.kind === 'error' ? (
        <Text style={styles.danger} accessibilityRole="alert">
          {`搜索失败：${state.search.detail}`}
        </Text>
      ) : null}

      {state.status === 'error' && state.error !== null ? (
        <View style={styles.errorBox} accessibilityRole="alert">
          <Text style={styles.danger}>{`读取会话失败（${state.error.code}）`}</Text>
          <Text style={styles.muted}>{state.error.detail}</Text>
          <Pressable style={styles.action} onPress={() => { void screen.refresh() }}>
            <Text style={styles.actionText}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {state.status === 'unwired' ? (
        <View style={styles.warnBox} accessibilityRole="alert">
          <Text style={styles.warn}>{unavailableText(state.blocks.list.label)}</Text>
        </View>
      ) : null}

      <FlashList
        data={rows}
        keyExtractor={(row: Row) => row.key}
        renderItem={({ item }: { item: Row }) => {
          if (item.kind === 'group') {
            return <Text style={styles.groupHeader}>{item.label}</Text>
          }
          const session = item.session
          const pinned = typeof session.pinnedAt === 'number'
          const snippet = fullTextReady && state.search.kind === 'ok'
            ? state.search.hits?.find((entry) => entry.sessionId === session.id)?.snippet
            : undefined
          const active = currentSessionId !== null && session.id === currentSessionId
          return (
            <View
              style={[
                styles.row,
                !isLiquidGlass ? { backgroundColor: active ? tokens.color.sidebarNavActiveAccent : 'transparent' } : active ? { backgroundColor: tokens.scheme === 'dark' ? 'rgba(86, 134, 254, 0.22)' : 'rgba(57, 100, 254, 0.11)', borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(156, 192, 255, 0.34)' : 'rgba(57, 100, 254, 0.22)' } : { backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.04)' : 'rgba(255, 255, 255, 0.62)', borderWidth: StyleSheet.hairlineWidth, borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.10)' : 'rgba(15, 23, 42, 0.06)' },
              ]}
            >
              <View style={styles.rowMain}>
                <View style={styles.rowTitleLine}>
                  <Pressable style={styles.rowTitlePress} onPress={() => onSelectSession(session.id)}>
                    <Text
                      style={[styles.rowTitle, { color: active ? activeTextColor : tokens.color.text }]}
                      numberOfLines={1}
                    >
                      {session.title === '' ? translateUntrusted('untitledChat') : session.title}
                    </Text>
                    {snippet === undefined ? null : <Text style={styles.muted} numberOfLines={2}>{snippet}</Text>}
                  </Pressable>
                  {pinned ? (
                    <View style={styles.pin}>
                      <IconPinOutline16 size={16} color={tokens.color.textSecondary} />
                    </View>
                  ) : null}
                </View>
                {renaming?.id === session.id ? (
                  <View style={styles.inline}>
                    <TextInput
                      style={styles.inlineInput}
                      value={renaming.title}
                      onChangeText={(text) => setRenaming({ id: session.id, title: text })}
                      autoFocus
                    />
                    <Pressable
                      style={styles.action}
                      onPress={() => {
                        void screen.rename(session.id, renaming.title).then(() => setRenaming(null))
                      }}
                    >
                      <Text style={styles.actionText}>保存</Text>
                    </Pressable>
                    <Pressable style={styles.action} onPress={() => setRenaming(null)}>
                      <Text style={styles.actionText}>取消</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
              <View style={styles.rowActions}>
                <Pressable
                  style={[styles.action, !pinBlock.wired && styles.actionDisabled]}
                  disabled={!pinBlock.wired}
                  accessibilityState={{ disabled: !pinBlock.wired }}
                  onPress={() => { void screen.togglePin(session.id) }}
                >
                  <Text style={styles.actionText}>{pinned ? '取消置顶' : '置顶'}</Text>
                </Pressable>
                <Pressable
                  style={[styles.action, !renameBlock.wired && styles.actionDisabled]}
                  disabled={!renameBlock.wired}
                  accessibilityState={{ disabled: !renameBlock.wired }}
                  onPress={() => setRenaming({ id: session.id, title: session.title })}
                >
                  <Text style={styles.actionText}>重命名</Text>
                </Pressable>
                <Pressable
                  style={[styles.action, !deleteBlock.wired && styles.actionDisabled]}
                  disabled={!deleteBlock.wired}
                  accessibilityState={{ disabled: !deleteBlock.wired }}
                  onPress={() => confirmDeleteSession(session)}
                >
                  <Text style={styles.dangerActionText}>{translateUntrusted('delete')}</Text>
                </Pressable>
              </View>
            </View>
          )
        }}
        ListFooterComponent={fullTextReady && state.search.kind === 'ok' && state.search.nextOffset !== undefined ? (
          <Pressable accessibilityRole="button" style={styles.action} onPress={() => { void screen.loadMoreSearch() }}>
            <Text style={styles.actionText}>加载更多搜索结果</Text>
          </Pressable>
        ) : null}
        ListEmptyComponent={
          state.status === 'unwired' || trimmedQuery !== '' || state.search.kind === 'ok' ? null : (
            <View style={styles.emptyBox}>
              <Text style={styles.muted}>
                {state.status === 'loading' ? '正在读取会话…' : '还没有会话'}
              </Text>
            </View>
          )
        }
      />

      {state.refusal !== null ? (
        <Text style={styles.danger} accessibilityRole="alert">
          {`${state.refusal.code}：${state.refusal.detail}`}
        </Text>
      ) : null}
      {!deleteBlock.wired ? <Text style={styles.muted}>{unavailableText(deleteBlock.label)}</Text> : null}
    </View>
  )
}

const createStyles = (tokens: Tokens, isLiquidGlass: boolean) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: tokens.color.bg },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 16,
      paddingTop: 15,
      paddingBottom: 10,
      paddingLeft: 16,
      paddingRight: 12,
    },
    title: { minWidth: 0, fontSize: 20, lineHeight: 22, fontWeight: '600', color: tokens.color.text },
    search: {
      height: 44,
      marginHorizontal: 16,
      marginTop: 8,
      marginBottom: 4,
      paddingHorizontal: 14,
      borderRadius: 100,
      ...(isLiquidGlass
        ? {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.16)' : 'rgba(15, 23, 42, 0.08)',
            backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.065)' : 'rgba(255, 255, 255, 0.74)',
          }
        : {
            backgroundColor: tokens.color.inputFill,
          }),
      color: tokens.color.text,
      fontSize: 16,
      lineHeight: 22,
    },
    groupHeader: {
      paddingTop: 8,
      paddingBottom: 4,
      paddingHorizontal: 22,
      fontSize: 14,
      lineHeight: 22,
      fontWeight: '500',
      color: tokens.color.textMuted,
      backgroundColor: isLiquidGlass ? 'transparent' : tokens.color.bg,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 48,
      marginHorizontal: 12,
      paddingTop: 11,
      paddingBottom: 11,
      paddingLeft: 12,
      paddingRight: 6,
      borderRadius: 16,
    },
    rowMain: { flex: 1, minWidth: 0 },
    rowTitleLine: { flexDirection: 'row', alignItems: 'center' },
    rowTitlePress: { flex: 1, minWidth: 0 },
    rowTitle: { fontSize: 16, lineHeight: 22 },
    pin: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 2 },
    rowActions: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      flexShrink: 0,
      marginLeft: 4,
      gap: isLiquidGlass ? 8 : 2,
    },
    inline: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 4 },
    inlineInput: {
      flex: 1,
      height: 44,
      paddingHorizontal: 12,
      borderRadius: 16,
      borderWidth: isLiquidGlass ? StyleSheet.hairlineWidth : 1,
      borderColor: tokens.color.accent,
      backgroundColor: isLiquidGlass
        ? (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.84)')
        : tokens.color.inputBg,
      color: tokens.color.text,
      fontSize: 16,
    },
    action: isLiquidGlass
      ? {
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 999,
          backgroundColor: tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.78)',
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.20)' : 'rgba(15, 23, 42, 0.10)',
        }
      : { paddingHorizontal: 6, paddingVertical: 4, borderRadius: 8 },
    actionDisabled: { opacity: 0.6 },
    actionText: { fontSize: 14, lineHeight: 20, color: tokens.color.brandText },
    dangerActionText: { fontSize: 14, lineHeight: 20, color: tokens.color.danger },
    warn: { paddingHorizontal: 12, fontSize: 13, lineHeight: 20, color: tokens.color.warning },
    warnBox: {
      marginHorizontal: 12,
      padding: 10,
      gap: 4,
      borderWidth: 1,
      borderColor: tokens.color.warning,
      backgroundColor: tokens.color.warningBg,
      borderRadius: 8,
    },
    errorBox: {
      marginHorizontal: 12,
      padding: 10,
      gap: 4,
      borderWidth: 1,
      borderColor: tokens.color.danger,
      borderRadius: 8,
    },
    emptyBox: { paddingVertical: 24, alignItems: 'center' },
    muted: { paddingHorizontal: 12, fontSize: 12, lineHeight: 18, color: tokens.color.textMuted },
    danger: { paddingHorizontal: 12, fontSize: 12, lineHeight: 18, color: tokens.color.danger },
  })
