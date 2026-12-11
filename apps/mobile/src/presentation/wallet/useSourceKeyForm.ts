import { useState } from 'react'
// F04 用例：Key 校验与错误文案都走 probeUseCase，hook 不再直接依赖 network 客户端（D03）
import { apiErrorLocalMessage, resolveCapabilities } from '../../../../../src/services/api/probeUseCase.js'
import { classifyApiError } from '../../../../../src/services/api/errors.js'
import { recordKeySuccess, setApiKey } from '../../../../../src/services/api/apiConfig.js'
import { useTranslate, translateUntrusted } from '../../../../../src/i18n/index.js'

/**
 * 输入 API Key 后**立即写入本地配置**（点「确定」/ 回车即落盘），再用当前配置的 GET /models
 * 校验；校验失败只提示错误，已保存的 Key 保留。
 */
/**
 * 钱包「来源」面板用的 Key 表单（移动端本地实现）：与 `src/components/settings/useApiKeyForm.ts` 同一套
 * 落盘 → 校验语义，但不依赖旧网页壳的设置弹层状态（`settingsDialogState`，BND-APP-MOBILE-FORBIDDEN）。
 * 旧壳那份的「撤销发送拦截提示」(#451) 是网页弹层专属，移动端没有该状态。
 */
export const useSourceKeyForm = (
  /** 校验通过：收起输入框；校验失败：保持在编辑态，让错误提示与待修正的 Key 都看得见 */
  callbacks: { onSaved?: () => void; onFailed?: () => void } = {}
) => {
  const { onSaved, onFailed } = callbacks
  const t = useTranslate()
  const [value, setValue] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null)
  const cause = failure?.cause
  // 持久化过的错误文案可能来自别的版本：未识别的 key 走上报 + 兜底。
  // localMessage 经用例取（组件不认识 ApiError 类，见 probeUseCase）
  const localMessage = failure === null ? undefined : apiErrorLocalMessage(cause)
  const error =
    failure === null
      ? null
      : classifyApiError(cause) === 'unauthorized'
        ? t('apiKeyInvalid')
        : classifyApiError(cause) === 'network'
          ? t('commonNetworkErrorToast')
          : t('apiKeyVerificationFailed', {
              message:
                localMessage !== undefined
                  ? // 这里是 render 体内求值，裸 `t(key)` 一旦缺 key 就会把整个设置页换成错误页（#314）
                    translateUntrusted(localMessage.key, localMessage.params)
                  : cause instanceof Error
                    ? cause.message
                    : String(cause),
            })

  const submit = async () => {
    const apiKey = value.trim()
    if (!apiKey || verifying) {
      return
    }
    // 先落盘、再校验：本地持久化绝不能依赖网络结果。
    // 之前的顺序是先 await verifyApiKey 再 setApiKey，只要 GET /models 失败
    // （离线、上游宕机、CORS/明文 HTTP 被拦、把校验地址填错…），Key 就一个字都不会写进
    // localStorage，于是每次启动 ensureApiKey() 都判成「没配 Key」，设置页反复弹出、发送被拦。
    setApiKey(apiKey)
    setVerifying(true)
    setFailure(null)
    try {
      await resolveCapabilities(apiKey)
      // #451：GET /models 成功 = 这把 Key 现在真的被上游认了，记一次「确认可用」
      // （「最近一次成功使用」的五个写入点之一，见 services/invite/keyIdentity.ts 文件头）
      recordKeySuccess(apiKey)
      // 校验通过：收起输入框（已保存的 Key 以掩码显示）
      setValue('')
      onSaved?.()
    } catch (e) {
      // 校验失败只提示，不回滚已保存的 Key，也不清空输入框，方便用户就地改正
      setFailure({ cause: e })
      onFailed?.()
    } finally {
      setVerifying(false)
    }
  }

  return { value, setValue, verifying, error, submit }
}
