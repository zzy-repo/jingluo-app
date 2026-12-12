/** 登录页路由：保留 `?from=` 来源透传、支持原地零跳闪切换登录/注册水滴分段，并在注册完成时原地回跳聚焦密码框。 */
import { useIsFocused, useLocalSearchParams, useRouter, type Href } from 'expo-router'
import { View } from 'react-native'
import type { ReactNode } from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { useUiTheme } from '@jingluo/ui-native'
import { LoginScreen } from '../../src/presentation/accounts/LoginScreen.js'
import { UnifiedAuthScreen } from '../../src/presentation/accounts/UnifiedAuthScreen.js'
import { useAuthFlags } from '../../src/presentation/accounts/authFlags.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import {
  useLoginController,
  useRegisterController,
  signedInHrefOf,
  takePendingAuthOrigin,
  type AuthNavigation,
  type RegisterNavigation,
} from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

const NOTICE_KEYS: Readonly<Record<string, string>> = {
  registerDone: 'auth.register.donePleaseLogin',
}

export default function LoginRoute(): ReactNode {
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isFocused = useIsFocused()
  if (!isLiquidGlass) return <ClassicLoginRoute />
  if (!isFocused) {
    return (
      <View style={{ flex: 1, opacity: 0 }} pointerEvents="none">
        <LiquidGlassLoginRoute />
      </View>
    )
  }
  return <LiquidGlassLoginRoute />
}

function ClassicLoginRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const params = useLocalSearchParams<{ email?: string; notice?: string; from?: string }>()
  const initialEmail = readParam(params.email)
  const noticeKey = NOTICE_KEYS[readParam(params.notice)] ?? null
  const [fallbackOrigin] = useState(() =>
    readParam(params.from) === '' ? takePendingAuthOrigin() : '',
  )
  const origin = readParam(params.from) || fallbackOrigin
  const insets = useScreenInsets()
  const nav: AuthNavigation = useMemo(
    () => ({
      onSignedIn: (destination) => router.dismissTo(signedInHrefOf(destination ?? { origin }) as Href),
      onToRegister: () =>
        router.push(origin === '' ? '/register' : `/register?from=${encodeURIComponent(origin)}`),
      onToLogin: () => router.replace('/login'),
      onForgotPassword: () =>
        router.push(origin === '' ? '/forgot-password' : `/forgot-password?from=${encodeURIComponent(origin)}`),
      onRequireTwoFactor: ({ email, challengeToken }) => {
        const query = [
          `email=${encodeURIComponent(email)}`,
          `token=${encodeURIComponent(challengeToken ?? '')}`,
          ...(origin === '' ? [] : [`from=${encodeURIComponent(origin)}`]),
        ].join('&')
        router.push(`/two-factor?${query}`)
      },
    }),
    [router, origin],
  )
  const controller = useLoginController(deps, nav, { email: initialEmail, noticeKey }, origin)
  return (
    <LoginScreen
      view={controller.view}
      t={t}
      insets={insets}
      autoFocusPassword={initialEmail !== '' && noticeKey !== null}
      {...controller.handlers}
    />
  )
}

function LiquidGlassLoginRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const params = useLocalSearchParams<{ email?: string; notice?: string; from?: string; mode?: string }>()
  const initialEmail = readParam(params.email)
  const noticeKey = NOTICE_KEYS[readParam(params.notice)] ?? null
  const [fallbackOrigin] = useState(() =>
    readParam(params.from) === '' && noticeKey !== null ? takePendingAuthOrigin() : '',
  )
  const origin = readParam(params.from) || fallbackOrigin
  const insets = useScreenInsets()
  const [mode, setMode] = useState<'login' | 'register'>(() =>
    readParam(params.mode) === 'register' ? 'register' : 'login',
  )
  const [registeredInPlace, setRegisteredInPlace] = useState(false)

  const loginBackRef = useRef<(email: string) => void>(() => undefined)
  const registerResetRef = useRef<() => void>(() => undefined)

  const nav: AuthNavigation = useMemo(
    () => ({
      onSignedIn: (destination) => router.dismissTo(signedInHrefOf(destination ?? { origin }) as Href),
      onToRegister: () => setMode('register'),
      onToLogin: () => setMode('login'),
      onForgotPassword: () =>
        router.push(origin === '' ? '/forgot-password' : `/forgot-password?from=${encodeURIComponent(origin)}`),
      onRequireTwoFactor: ({ email, challengeToken }) => {
        const query =
          challengeToken !== undefined && challengeToken !== ''
            ? `email=${encodeURIComponent(email)}&challengeToken=${encodeURIComponent(challengeToken)}`
            : `email=${encodeURIComponent(email)}`
        router.push(origin === '' ? `/two-factor?${query}` : `/two-factor?${query}&from=${encodeURIComponent(origin)}`)
      },
    }),
    [router, origin],
  )

  const registerNav: RegisterNavigation = useMemo(
    () => ({
      onRegistered: ({ email }) => {
        registerResetRef.current()
        loginBackRef.current(email)
        setRegisteredInPlace(true)
        setMode('login')
      },
      onToLogin: () => setMode('login'),
    }),
    [],
  )

  const { flags } = useAuthFlags()
  const screenFlags = useMemo(
    () => ({ emailVerifyEnabled: flags.emailVerifyEnabled, invitationCodeEnabled: flags.invitationCodeEnabled }),
    [flags.emailVerifyEnabled, flags.invitationCodeEnabled],
  )

  const loginController = useLoginController(deps, nav, { email: initialEmail, noticeKey }, origin)
  const registerController = useRegisterController(deps, registerNav, screenFlags, origin)
  loginBackRef.current = loginController.handlers.onBackToLoginFromRegister
  registerResetRef.current = registerController.handlers.onReset

  const handleSelectRegister = useCallback(() => {
    if (flags.registration === 'disabled') return
    if (registerController.view.email.trim() === '' && loginController.view.email.trim() !== '') {
      registerController.handlers.onEmailChanged(loginController.view.email)
    }
    setMode('register')
  }, [flags.registration, loginController.view.email, registerController.handlers, registerController.view.email])

  const handleSelectLogin = useCallback(() => {
    if (loginController.view.email.trim() === '' && registerController.view.email.trim() !== '') {
      loginController.handlers.onEmailChanged(registerController.view.email)
    }
    setMode('login')
  }, [loginController.handlers, loginController.view.email, registerController.view.email])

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
      onForgotPassword={nav.onForgotPassword}
      autoFocusLoginPassword={(initialEmail !== '' && noticeKey !== null) || registeredInPlace}
    />
  )
}
