import { useFocusEffect, useNavigation, useRouter } from 'expo-router'
import { useCallback, type ReactNode } from 'react'
import { isDomHost } from '@jingluo/ui-native'
import { SettingsDialogShell } from '@jingluo/ui-native/settings'
import { translateUntrusted, useTranslate } from './settingsI18n.js'
import { dismissModalStack } from './settingsNavigation.js'
import { useRouteAction } from './useRouteAction.js'
import { useScreenInsets } from '../../shell/screenInsets.js'
import { useBackNavigationPort } from '../../shell/backNavigationContext.js'

/** Shared reference-style chrome for standalone routes. No business state or nested scroll. */
export function SettingsPageFrame({ title, children, onLocalBack, backTestID, contentKey, contentDirection, backdrop = 'transparent', fitContent = false }: {
  readonly title: string
  readonly children: ReactNode
  readonly onLocalBack?: (() => void) | undefined
  readonly backTestID?: string | undefined
  readonly contentKey?: string | undefined
  readonly contentDirection?: -1 | 1 | undefined
  /**
   * 这一层的底色归谁：
   *
   * - `transparent`（**缺省**）= 挂在 `(main)` 的透明蒙版栈里（`presentation: 'transparentModal'`，
   *   见 `apps/mobile/app/(main)/_layout.tsx`）：这一层**必须留空**，弹层上方那一圈才露得出外层遮罩
   *   （`tokens.color.overlay`）和背后的聊天页。铺上不透明底就把两者一起盖死 —— 这正是 Issue #195
   *   的症状（从设置里点「模型渠道」，背景由「聊天 + 半透明遮罩」变成一整片灰）。
   * - `opaque` = 整屏推页（`(auth)` 的登录 / 注册 / 找回密码）：后面没有任何东西要看，这一层自己铺
   *   不透明底。这类页面必须**显式**写出来：缺省值落在「弹层面板」那一侧，新页面忘了写的时候症状是
   *   「底下透出来」—— 一眼看得见；反过来（缺省不透明）症状是把聊天页悄悄吃掉，谁都发现不了。
   */
  readonly backdrop?: 'opaque' | 'transparent' | undefined
  readonly fitContent?: boolean | undefined
}): ReactNode {
  /** #125：订阅语言 —— 下面「返回 / 关闭」是 render 时读当前语言的普通调用，不订阅就停在切换前的语言 */
  useTranslate()
  const router = useRouter()
  const navigation = useNavigation()
  const insets = useScreenInsets()
  const runRouteAction = useRouteAction()
  /** 宿主返回（Android 物理返回键 / Web 浏览器后退）经端口注入；Web 上不存在 BackHandler，见端口文件头 */
  const backNavigation = useBackNavigationPort()
  const onBack = useCallback(() => {
    if (onLocalBack) { onLocalBack(); return }
    runRouteAction(() => {
      if (router.canGoBack()) router.back()
      else router.replace('/settings')
    })
  }, [router, onLocalBack, runRouteAction])
  const onClose = useCallback(
    () => runRouteAction(() => dismissModalStack(navigation, router)),
    [navigation, router, runRouteAction],
  )
  useFocusEffect(useCallback(() => {
    if (backNavigation === null) return undefined
    if (onLocalBack) {
      // 端口自己判定能力：拿不到宿主返回时会抛 CapabilityError，而不是静默「按了没反应」
      return backNavigation.subscribe(onLocalBack)
    }
    // 原生端在独立路由根页（如钱包首页、模型来源首页）统一接管物理/手势返回，
    // 经 runRouteAction 逐级退回完整上一页（如设置→账户与消费），避免嵌套 transparentModal 一次穿透整栈。
    if (!isDomHost()) {
      return backNavigation.subscribe(onBack)
    }
    return undefined
  }, [onLocalBack, onBack, backNavigation]))
  return (
    <SettingsDialogShell title={title} onBack={onBack} onClose={onClose}
      backTestID={backTestID} backLabel={translateUntrusted('back')} closeLabel={translateUntrusted('close')}
      {...(contentKey === undefined ? {} : { contentKey })}
      {...(contentDirection === undefined ? {} : { contentDirection })}
      topInset={insets.top} bottomInset={insets.bottom} opaqueBackdrop={backdrop === 'opaque'} fitContent={fitContent} scrollContent={false}>
      {children}
    </SettingsDialogShell>
  )
}
