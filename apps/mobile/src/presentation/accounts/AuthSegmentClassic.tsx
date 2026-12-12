/** 登录 / 注册分段控件（全站唯一实现，登录页与注册页共用）。 */
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { useTokens } from '@jingluo/ui-native'

import { ACCOUNT_TEST_IDS } from '@jingluo/ui-native/testIDs'

export interface AuthSegmentProps {
  /** 当前处在哪一段（由路由决定，控件自身不持状态） */
  readonly mode: 'login' | 'register'
  readonly loginLabel: string
  readonly registerLabel: string
  /** 切到登录段（通常 = 回登录路由）；当前段不会触发 */
  readonly onLogin: () => void
  /** 切到注册段 */
  readonly onRegister: () => void
  /** 提交中禁用切换（避免「登录请求在飞、页面已被换走」） */
  readonly disabled?: boolean
  readonly registerDisabled?: boolean
  /** 覆盖两段的 testID（各页沿用旧 testID，老脚本不用改） */
  readonly testIDLogin?: string
  readonly testIDRegister?: string
}

export function ClassicAuthSegment(props: AuthSegmentProps): ReactNode {
  const tokens = useTokens()
  const disabled = props.disabled === true
  const tabs = [
    { key: 'login' as const, label: props.loginLabel, testID: props.testIDLogin ?? ACCOUNT_TEST_IDS.authSegmentLogin, onPress: props.onLogin },
    {
      key: 'register' as const,
      label: props.registerLabel,
      testID: props.testIDRegister ?? ACCOUNT_TEST_IDS.authSegmentRegister,
      onPress: props.onRegister,
    },
  ]

  return (
    <View
      testID={ACCOUNT_TEST_IDS.authSegment}
      role="tablist"
      accessibilityRole="tablist"
      style={[styles.track, { backgroundColor: tokens.color.interactiveHover }]}
    >
      {tabs.map((tab) => {
        const selected = props.mode === tab.key
        const tabDisabled = disabled || (tab.key === 'register' && props.registerDisabled === true)
        return (
          <Pressable
            key={tab.key}
            testID={tab.testID}
            role="tab"
            accessibilityRole="tab"
            aria-selected={selected}
            accessibilityState={{ selected, disabled: !selected && tabDisabled }}
            accessibilityLabel={tab.label}
            disabled={selected || tabDisabled}
            onPress={tab.onPress}
            style={[
              styles.tab,
              // `.authSegOn`：白底 + `0 1px 2px rgb(0 0 0 / 8%)`
              selected
                ? { backgroundColor: tokens.color.bg, shadowColor: '#000000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.08, shadowRadius: 2, elevation: 1 }
                : null,
            ]}
          >
            <Text
              maxFontSizeMultiplier={1.35}
              style={[
                styles.label,
                {
                  color: selected ? tokens.color.text : tokens.color.textSecondary,
                  fontWeight: selected ? '600' : '400',
                },
              ]}
            >
              {tab.label}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  /** `.authSegmented`：`gap: 3px; padding: 3px; border-radius: 12px` */
  track: {
    flexDirection: 'row',
    width: '100%',
    padding: 3,
    borderRadius: 12,
    gap: 3,
  },
  /** `.authSeg`：默认保持 `>=32px`，并在大字体/关怀模式下随内边距自适应撑高不裁切 */
  tab: {
    flex: 1,
    minWidth: 0,
    minHeight: 32,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** `.authSeg` 的 `font-size: 14px; line-height: 20px` */
  label: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
})
