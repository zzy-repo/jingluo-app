/** 注册页路由：透传 `?from=` 来源并在注册成功后回 `/login`（不建会话）。 */
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { RegisterScreen } from '../../src/presentation/accounts/RegisterScreen.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useAuthFlags } from '../../src/presentation/accounts/authFlags.js'
import { useRegisterController, type RegisterNavigation } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

export default function RegisterRoute(): ReactNode {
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
