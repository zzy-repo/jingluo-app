/** 两步验证页路由。 */
import { useLocalSearchParams, useRouter, type Href } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { TwoFactorScreen } from '../../src/presentation/accounts/TwoFactorScreen.js'
import { useAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import {
  useTwoFactorController,
  signedInHrefOf,
  type SignInDestination,
} from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

export default function TwoFactorRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const params = useLocalSearchParams<{
    email?: string
    challengeToken?: string
    challenge_token?: string
    from?: string
  }>()
  const router = useRouter()
  const t = useAuthTranslator()
  const insets = useScreenInsets()
  const email = readParam(params.email)
  const challengeToken = readParam(params.challengeToken) || readParam(params.challenge_token)
  const origin = readParam(params.from)
  const nav = useMemo(
    () => ({
      onBack: () =>
        router.replace(origin === '' ? '/login' : `/login?from=${encodeURIComponent(origin)}`),
      onSignedIn: (destination?: SignInDestination) =>
        router.dismissTo(signedInHrefOf(destination ?? { origin }) as Href),
    }),
    [router, origin],
  )
  const controller = useTwoFactorController(deps, { email, challengeToken, origin }, nav)
  const onBack = useCallback(() => {
    controller.handlers.onBack()
  }, [controller.handlers])
  return (
    <TwoFactorScreen
      view={controller.view}
      t={t}
      insets={insets}
      onCodeChanged={controller.handlers.onCodeChanged}
      onCodeBlur={controller.handlers.onCodeBlur}
      onSubmit={controller.handlers.onSubmit}
      onBack={onBack}
    />
  )
}
