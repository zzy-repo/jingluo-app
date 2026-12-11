/** 功能开关读取器（GET /api/v1/settings/public；失败只记 status=failed，不误判关闭）。 */
import { useCallback, useEffect, useState } from 'react'

import { createCancelScope, type Sub2ApiAuthGateway } from '@jingluo/account'
import {
  IDLE_AUTH_FLAGS,
  flagsOf,
  type AuthFlagsState,
} from './authFlagsModel.js'
import { useShellRuntime } from '../../shell/providers.js'

type PublicSettingsGateway = Pick<Sub2ApiAuthGateway, 'getPublicSettings'>

export type { AuthFlagsState, RegistrationGate } from './authFlagsModel.js'
export { IDLE_AUTH_FLAGS, registrationGateOf, flagsOf } from './authFlagsModel.js'

/** 卡片/页面用的读取器：挂载读一次，失败给 `retry()`（界面上那一行「点此重试」） */
export const useAuthFlags = (): { readonly flags: AuthFlagsState; readonly retry: () => void } => {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as
    | { readonly features?: { readonly accounts?: { readonly gateway?: PublicSettingsGateway } } }
    | null
  const gateway = container?.features?.accounts?.gateway ?? null
  const [flags, setFlags] = useState<AuthFlagsState>(IDLE_AUTH_FLAGS)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (gateway === null || typeof gateway.getPublicSettings !== 'function') {
      // 没装配网关：保持 `unknown`（不当作关闭），状态记 failed 让界面给重试行
      setFlags({ ...IDLE_AUTH_FLAGS, status: 'failed' })
      return
    }
    const scope = createCancelScope()
    let active = true
    setFlags((previous) => ({ ...previous, status: 'loading' }))
    void gateway
      .getPublicSettings(scope)
      .then((outcome) => {
        if (active) {
          setFlags(flagsOf(outcome.kind === 'ok'
            ? { kind: 'ok', value: { registrationOpen: null, emailVerificationRequired: null, raw: outcome.value.raw } }
            : null))
        }
        return undefined
      })
      .catch(() => {
        if (active) {
          setFlags({ ...IDLE_AUTH_FLAGS, status: 'failed' })
        }
      })
    return () => {
      active = false
      scope.cancel()
    }
  }, [gateway, attempt])

  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  return { flags, retry }
}
