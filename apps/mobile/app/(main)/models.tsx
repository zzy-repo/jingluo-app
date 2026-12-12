/** 移动端「模型来源」路由（三行手风琴 + 托管 Key 对齐 + 协议适配）。 */
import type { ReactNode } from 'react'
import { useEffect, useMemo, useReducer, useRef, useState, useCallback } from 'react'
import { useGlobalSearchParams, useRouter } from 'expo-router'

import {
  ModelsScreen,
  createModelsRuntimeDeps,
  createModelsStateAtRow,
  modelsRowParamOf,
  isAlignWired,
  isConnectivityWired,
  isProbeWired,
  modelsScreenView,
  normalizeProbeBaseUrl,
  planBuiltinClick,
  planLoginAlign,
  probeDecisionOf,
  reduceModels,
  hasPendingBuiltinClaim,
  runBuiltinClaim,
  runBuiltinSelect,
  runModelsAutoSelectBuiltin,
  takePendingBuiltinClaim,
  runModelsAlign,
  runModelsCandidatesRefresh,
  runModelsConfirm,
  runModelsConnectivityTest,
  runModelsHydrate,
  runModelsProbe,
  runModelsSourceModels,
  type ModelsContainerLike,
  type ModelsRuntimeDeps,
} from '../../src/presentation/models/index.js'
import { useShellRuntime } from '../../src/shell/providers.js'
import { useAccountEntry } from '../../src/presentation/settings/useAccountEntry.js'
import { useRouteAction } from '../../src/presentation/settings/useRouteAction.js'
import { BUILTIN_CLAIM_NEED_LOGIN_HREF } from '../../src/presentation/settings/settingsNotice.js'
import type { SourceRowId } from '../../../../src/features/models/index.js'
import { isTranslationKey, translateUntrusted, type TranslationParams } from '../../../../src/i18n/index.js'

/** 取词走 i18n 公开入口（w14-03 片段已展平进主词典）。 */
const t = (key: string, params?: TranslationParams): string =>
  isTranslationKey(key) ? translateUntrusted(key, params) : key

/** 「确认」没保存成功时的原因（不含地址 / Key 等用户输入，更不回显 Key） */
const CONFIRM_NOTES = {
  unwired: '未保存：本机还没装配出模型配置存储',
  'credential-missing': '未保存：这个来源还没有 Key，请先填写',
  invalid: '未保存：请把服务地址和模型填完整',
  failed: '未保存：写入失败，请重试',
} as const

/** 内置服务没有用户自己的 Key：保存失败时只可能是还没登录 / Key 还没对齐，不能说「请先填写 Key」 */
const BUILTIN_CONFIRM_NOTE = '未保存：请先登录并等待 Key 对齐'

const useOptionalModelsContainer = (): ModelsContainerLike | null => {
  try {
    const runtime = useShellRuntime()
    return (runtime.container ?? null) as ModelsContainerLike | null
  } catch {
    return null
  }
}

export interface ModelsRouteProps {
  readonly deps?: ModelsRuntimeDeps
}

export default function ModelsRoute(props: ModelsRouteProps = {}): ReactNode {
  const container = useOptionalModelsContainer()
  const deps = useMemo(
    () => createModelsRuntimeDeps(container, props.deps),
    [container, props.deps],
  )
  /**
   * 深链参数 `?row=thirdparty`：首帧就展开那一行（首启凭据引导的落点，见 #113 / #114）。
   * 只在首次挂载时取一次 —— 之后用户自己点开 / 收起，不能被 URL 反复拽回去。
   * 取不到就是三行列表本身（这一屏的首帧从来都有内容，不靠任何异步数据 gate）。
   */
  const params = useGlobalSearchParams<{ row?: string }>()
  const initialRow = useMemo(() => modelsRowParamOf(params.row), [])
  const [state, dispatch] = useReducer(reduceModels, undefined, () => createModelsStateAtRow(initialRow))
  const view = modelsScreenView(state)
  const probeDecision = probeDecisionOf(state)
  const alignWired = isAlignWired(deps)
  const probeWired = isProbeWired(deps)
  const testWired = isConnectivityWired(deps)
  /**
   * #161 登录态：订阅账号服务（与设置页「账号」行同一个钩子），登录成功的那一拍本屏会重渲染，
   * 下面「登录后自动继续领取」的 effect 据此接着领。
   */
  const account = useAccountEntry()

  // 启动对齐一次：由 runModelsAlign 读取登录快照并驱动远程下发（首次失败自动重试一次）
  useEffect(() => {
    void runModelsAlign(state, dispatch, deps, 'startup')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps])

  // 内置 / 官方行的只读模型名（#69）：取目录 `defaults.model`，读不到就不显示
  useEffect(() => {
    void runModelsSourceModels(dispatch, deps)
  }, [deps])

  const thirdPartyDraft = view.subPage.row === 'thirdparty' ? view.subPage.draft : null
  const thirdPartyNormalizedUrl = thirdPartyDraft ? normalizeProbeBaseUrl(thirdPartyDraft.baseUrl) : null
  const thirdPartyHasProbeKey =
    Boolean(thirdPartyDraft && thirdPartyDraft.apiKey.trim() !== '') || state.accordion.activeRow === 'thirdparty'

  // 进第三方子页且已具备合法服务地址与可用凭据时才触发 ≤3s 后台探测（防抖 300ms，避免填完地址尚未填 Key 时提前空跑消耗同址一次预算）
  useEffect(() => {
    if (!probeWired || probeDecision.kind !== 'probe' || thirdPartyNormalizedUrl === null || !thirdPartyHasProbeKey) {
      return
    }
    const timer = setTimeout(() => {
      void runModelsProbe(state, dispatch, deps)
    }, 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeWired, probeDecision.kind, thirdPartyNormalizedUrl, thirdPartyHasProbeKey, deps])

  // 进页面时把已保存的第三方地址 / 模型预填回草稿（Key 永不回显）
  useEffect(() => {
    void runModelsHydrate(dispatch, deps)
  }, [deps])

  /** 登录态翻成 true 或已保存选择读完后，按纯函数六道门自动选中内置渠道。 */
  useEffect(() => {
    void runModelsAutoSelectBuiltin(state, dispatch, deps, {
      signedIn: account.signedIn,
      hydrated: state.hydrated,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    account.signedIn,
    state.hydrated,
    // 必须依赖这三项状态变化以在异步对齐完成后重新触发自动选中判定。
    state.managedKey.phase,
    state.claim.phase,
    state.accordion.activeRow,
    deps,
  ])

  const [confirmNote, setConfirmNote] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const onConfirm = (): void => {
    if (confirming) {
      return
    }
    setConfirming(true)
    setConfirmNote(null)
    void runModelsConfirm(state, dispatch, deps)
      .then((outcome) => {
        if (outcome.status === 'saved') {
          setConfirmNote(null)
          dispatch({ type: 'back' })
          return
        }
        if (outcome.status === 'nothing-to-save') {
          dispatch({ type: 'back' })
          return
        }
        if (state.accordion.openRow === 'builtin' && outcome.status === 'failed') {
          setConfirmNote(BUILTIN_CONFIRM_NOTE)
          return
        }
        setConfirmNote(CONFIRM_NOTES[outcome.status === 'unwired' ? 'unwired' : outcome.reason])
      })
      .catch(() => setConfirmNote(CONFIRM_NOTES.failed))
      .finally(() => setConfirming(false))
  }

  const router = useRouter()
  const runRouteAction = useRouteAction()

  /** 未登录点内置行：不发领取请求，跳到设置账号页并带去登录提示。 */
  const needLogin = useCallback(() => {
    runRouteAction(() => router.push(BUILTIN_CLAIM_NEED_LOGIN_HREF))
  }, [router, runRouteAction])

  const claim = useCallback(
    async (signedInNow: boolean): Promise<void> => {
      const outcome = await runBuiltinClaim(dispatch, deps, { signedIn: signedInNow })
      if (outcome.kind === 'need-login') {
        needLogin()
      }
    },
    [deps, needLogin],
  )

  /**
   * #161「行即动作」（基准 `onToggleSourceRow`，`AccountConsumePage.tsx:393-411`）：
   * 展开内置行的同时按 `planBuiltinClick` 做一件事 —— 未登录送去登录、已握着服务端那把 Key 直接选中、
   * 否则行内领取（领取中整行禁用，成功才选中，失败行内原因 + 重试）。
   */
  const onBuiltinRow = (): void => {
    setConfirmNote(null)
    dispatch({ type: 'open-row', row: 'builtin' })
    const snapshot = deps.readAuthSnapshot?.()
    const signedInNow = snapshot?.signedIn ?? account.signedIn
    const plan = planBuiltinClick({ signedIn: signedInNow, hasKey: snapshot?.hasLocalKey === true })
    if (plan.action === 'select') {
      void runBuiltinSelect(dispatch, deps)
      return
    }
    void claim(plan.action === 'claim')
  }

  /**
   * #161 ③「登录成功后自动继续领取」（基准 `AccountConsumePage.tsx:417-428`）：
   * 登录态一翻过来且待办还在，接着把那次领取做完 —— 用户回到本屏不需要再点一次「内置服务」。
   */
  useEffect(() => {
    if (!account.signedIn) {
      return
    }
    if (state.claim.phase !== 'need-login' && !hasPendingBuiltinClaim()) {
      return
    }
    takePendingBuiltinClaim()
    void claim(true)
  }, [account.signedIn, state.claim.phase, claim])

  /** 登录态由 false 翻正时补一次对齐（按纯函数 planLoginAlign 决定）。 */
  const wasSignedIn = useRef(account.signedIn)
  useEffect(() => {
    const decision = planLoginAlign({
      signedIn: account.signedIn,
      wasSignedIn: wasSignedIn.current,
      claimPhase: state.claim.phase,
      claimPending: hasPendingBuiltinClaim(),
    })
    wasSignedIn.current = account.signedIn
    if (decision.kind === 'skip') {
      return
    }
    void runModelsAlign(state, dispatch, deps, 'login-success')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.signedIn, deps, state.claim.phase])

  /** 登出时清空托管 Key UI 状态与待办，不动设备级第三方凭据。 */
  const prevSignedIn = useRef(account.signedIn)
  useEffect(() => {
    const before = prevSignedIn.current
    prevSignedIn.current = account.signedIn
    if (!before || account.signedIn) {
      return
    }
    takePendingBuiltinClaim()
    dispatch({ type: 'sign-out' })
  }, [account.signedIn])

  /** 领取完成且已读完配置后自动选中内置渠道（autoSelecting 防重入）。 */
  const autoSelecting = useRef(false)
  useEffect(() => {
    if (autoSelecting.current) {
      return
    }
    autoSelecting.current = true
    void runModelsAutoSelectBuiltin(state, dispatch, deps, {
      signedIn: account.signedIn,
      hydrated: state.hydrated,
    }).finally(() => {
      autoSelecting.current = false
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    account.signedIn,
    state.hydrated,
    state.managedKey.phase,
    state.claim.phase,
    state.accordion.activeRow,
    deps,
  ])

  const openRow = (row: SourceRowId): void => {
    setConfirmNote(null)
    /**
     * #145 边界（基准「行即动作」）：未登录点内置行**不展开面板**，直接给提示 + 「去登录」。
     * 展开给一行「请先登录」静态文字是错的：用户还得自己找入口，基准是一步到位。
     * `locked` 只锁字段（`fields: ['apiKey']`），行本身仍是可点 BUTTON —— 这里不 disable 行。
     */
    if (row === 'builtin') {
      // 从设置页进入内置服务子页：再对齐一次并清掉旧提示
      void runModelsAlign(state, dispatch, deps, 'settings-open-after-block')
    }
    dispatch({ type: 'open-row', row })
  }

  return (
    <ModelsScreen
      view={view}
      t={t}
      alignWired={alignWired}
      probeWired={probeWired}
      testWired={testWired}
      onConfirm={onConfirm}
      confirmNote={confirmNote}
      confirming={confirming}
      onOpenRow={openRow}
      onBuiltinRow={onBuiltinRow}
      onRetryClaim={() => {
        void claim(account.signedIn)
      }}
      onBack={() => dispatch({ type: 'back' })}
      onEditDraft={(row, patch) => {
        if (confirmNote !== null) setConfirmNote(null)
        dispatch({ type: 'edit-draft', row, patch })
      }}
      onTestConnectivity={() => {
        void runModelsConnectivityTest(state, dispatch, deps)
      }}
      onRefreshCandidates={() => {
        void runModelsCandidatesRefresh(state, dispatch, deps)
      }}
      onRetryAlign={() => {
        void runModelsAlign(state, dispatch, deps, 'manual-retry')
      }}
      onRealign={() => {
        void runModelsAlign(state, dispatch, deps, 'settings-open-after-block')
      }}
    />
  )
}
