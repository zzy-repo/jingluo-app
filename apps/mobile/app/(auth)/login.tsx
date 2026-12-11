/** 登录页路由：保留 `?from=` 来源透传并在注册回跳时自动聚焦密码框。 */
import { useLocalSearchParams, useRouter, type Href } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { LoginScreen } from '../../src/presentation/accounts/LoginScreen.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import {
  useLoginController,
  signedInHrefOf,
  takePendingAuthOrigin,
  type AuthNavigation,
} from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

const NOTICE_KEYS: Readonly<Record<string, string>> = {
  registerDone: 'auth.register.donePleaseLogin',
}

export default function LoginRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const params = useLocalSearchParams<{ email?: string; notice?: string; from?: string }>()
  const initialEmail = readParam(params.email)
  const noticeKey = NOTICE_KEYS[readParam(params.notice)] ?? null
  const [fallbackOrigin] = useState(() =>
    readParam(params.from) === '' && noticeKey !== null ? takePendingAuthOrigin() : '',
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
        const query =
          challengeToken !== undefined && challengeToken !== ''
            ? `email=${encodeURIComponent(email)}&challengeToken=${encodeURIComponent(challengeToken)}`
            : `email=${encodeURIComponent(email)}`
        router.push(origin === '' ? `/two-factor?${query}` : `/two-factor?${query}&from=${encodeURIComponent(origin)}`)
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
