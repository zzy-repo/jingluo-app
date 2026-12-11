/** 忘记密码 / 重置密码路由。 */
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { PasswordResetScreen } from '../../src/presentation/accounts/PasswordResetScreen.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { usePasswordResetController } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

export default function ForgotPasswordRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useAuthTranslator()
  const insets = useScreenInsets()
  const params = useLocalSearchParams<{ from?: string }>()
  const origin = readParam(params.from)
  const nav = useMemo(
    () => ({
      onBackToLogin: () =>
        router.replace(origin === '' ? '/login' : `/login?from=${encodeURIComponent(origin)}`),
    }),
    [router, origin],
  )
  const controller = usePasswordResetController(deps, nav)
  return <PasswordResetScreen view={controller.view} t={t} insets={insets} {...controller.handlers} />
}
