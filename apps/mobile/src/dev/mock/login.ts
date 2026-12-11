/** 登录页 Mock 场景（仅复用 createLoginState，不发网络请求、不写存储）。 */
import { createLoginState, type LoginViewState } from '../../presentation/accounts/loginViewModel.js'
import type { PreviewState } from '../preview/state.js'

const DEMO = { email: 'preview@jingluo.dev', password: 'preview-only' }

export const mockLoginView = (state: PreviewState): LoginViewState => {
  if (state === 'empty') return createLoginState({})
  if (state === 'loading') return createLoginState({ ...DEMO, submitting: true })
  if (state === 'error') return createLoginState({ ...DEMO, errorCategory: 'credentials' })
  return createLoginState(DEMO)
}
