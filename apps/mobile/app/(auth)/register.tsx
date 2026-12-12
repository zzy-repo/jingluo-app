/** 注册页路由：直达 `/register` 时同样支持原地零跳闪切换登录/注册，并保留注册成功后回 `/login`（不建会话）契约。 */
import { useIsFocused, useLocalSearchParams, useRouter, type Href } from 'expo-router'
import { View } from 'react-native'
import type { ReactNode } from 'react'
import { useCallback, useMemo, useState } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { useUiTheme } from '@jingluo/ui-native'
import { RegisterScreen } from '../../src/presentation/accounts/RegisterScreen.js'
import { UnifiedAuthScreen } from '../../src/presentation/accounts/UnifiedAuthScreen.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useAuthFlags } from '../../src/presentation/accounts/authFlags.js'
import {
  createAuthRouteLoginNavigation,
  useLoginController,
  useRegisterController,
  type RegisterNavigation,
} from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

export default function RegisterRoute(): ReactNode {
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isFocused = useIsFocused()
  if (!isLiquidGlass) return <ClassicRegisterRoute />
  if (!isFocused) {
    return (
      <View style={{ flex: 1, opacity: 0 }} pointerEvents="none">
        <LiquidGlassRegisterRoute />
      </View>
    )
  }
  return <LiquidGlassRegisterRoute />
}

function ClassicRegisterRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const insets = useScreenInsets()
  const params = useLocalSearchParams<{ from?: string }>()
  const origin = readParam(params.from)
  const nav: RegisterNavigation = useMemo(
    () => ({
      onRegistered: ({ email }) =>
        router.replace(`/login?email=${encodeURIComponent(email)}&notice=registerDone`),
      onToLogin: () =>
        router.replace(origin === '' ? '/login' : `/login?from=${encodeURIComponent(origin)}`),
    }),
    [router, origin],
  )
  const { flags } = useAuthFlags()
  const screenFlags = useMemo(
    () => ({ emailVerifyEnabled: flags.emailVerifyEnabled, invitationCodeEnabled: flags.invitationCodeEnabled }),
    [flags.emailVerifyEnabled, flags.invitationCodeEnabled],
  )
  const controller = useRegisterController(deps, nav, screenFlags, origin)
  return (
    <RegisterScreen
      view={controller.view}
      t={t}
      insets={insets}
      emailVerifyEnabled={screenFlags.emailVerifyEnabled}
      invitationCodeEnabled={screenFlags.invitationCodeEnabled}
      {...controller.handlers}
    />
  )
}

function LiquidGlassRegisterRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const insets = useScreenInsets()
  const params = useLocalSearchParams<{ from?: string }>()
  const origin = readParam(params.from)
  const [mode, setMode] = useState<'login' | 'register'>('register')

  const nav: RegisterNavigation = useMemo(
    () => ({
      onRegistered: ({ email }) =>
        router.replace(`/login?email=${encodeURIComponent(email)}&notice=registerDone`),
      onToLogin: () => setMode('login'),
    }),
    [router],
  )

  const loginNav = useMemo(
    () =>
      createAuthRouteLoginNavigation({
        origin,
        dismissTo: (href) => router.dismissTo(href as Href),
        push: (href) => router.push(href as Href),
        onToRegister: () => setMode('register'),
        onToLogin: () => setMode('login'),
      }),
    [router, origin],
  )

  const { flags } = useAuthFlags()
  const screenFlags = useMemo(
    () => ({ emailVerifyEnabled: flags.emailVerifyEnabled, invitationCodeEnabled: flags.invitationCodeEnabled }),
    [flags.emailVerifyEnabled, flags.invitationCodeEnabled],
  )

  const loginController = useLoginController(deps, loginNav, {}, origin)
  const registerController = useRegisterController(deps, nav, screenFlags, origin)

  const handleSelectLogin = useCallback(() => {
    if (loginController.view.email.trim() === '' && registerController.view.email.trim() !== '') {
      loginController.handlers.onEmailChanged(registerController.view.email)
    }
    setMode('login')
  }, [loginController.handlers, loginController.view.email, registerController.view.email])

  const handleSelectRegister = useCallback(() => {
    if (flags.registration === 'disabled') return
    if (registerController.view.email.trim() === '' && loginController.view.email.trim() !== '') {
      registerController.handlers.onEmailChanged(loginController.view.email)
    }
    setMode('register')
  }, [flags.registration, loginController.view.email, registerController.handlers, registerController.view.email])

  const handleSkip = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
    } else {
      router.dismissTo('/')
    }
  }, [router])

  return (
    <UnifiedAuthScreen
      mode={mode}
      registerClosed={flags.registration === 'disabled'}
      onSelectLogin={handleSelectLogin}
      onSelectRegister={handleSelectRegister}
      login={loginController}
      register={registerController}
      emailVerifyEnabled={screenFlags.emailVerifyEnabled}
      invitationCodeEnabled={screenFlags.invitationCodeEnabled}
      t={t}
      insets={insets}
      onSkip={handleSkip}
      onForgotPassword={loginNav.onForgotPassword}
    />
  )
}
