import { useCallback, useEffect, useRef, useState } from 'react'

import {
  BACKGROUND_DEFAULT_BLUR,
  BACKGROUND_DEFAULT_OPACITY,
  isDefaultBackground,
  type SessionBackgroundStyle,
  type SessionBackgroundValue,
} from '../../shell/adapters/sessionBackground.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'

export type SessionBackgroundDraft = {
  readonly style: SessionBackgroundStyle
  readonly opacity: number
  readonly blur: number
}

const DEFAULT_DRAFT: SessionBackgroundDraft = Object.freeze({
  style: 'default',
  opacity: BACKGROUND_DEFAULT_OPACITY,
  blur: BACKGROUND_DEFAULT_BLUR,
})

const draftOf = (value: SessionBackgroundValue | null): SessionBackgroundDraft =>
  value === null || value.style === 'default' ? DEFAULT_DRAFT : value

export type UseChatSessionBackgroundInput = {
  readonly ports: Pick<
    ChatDrawerPorts,
    | 'readSessionBackground'
    | 'writeSessionBackground'
    | 'resetSessionBackground'
    | 'readSessionBackgroundImage'
    | 'writeSessionBackgroundImage'
    | 'removeSessionBackgroundImage'
  > | null

  readonly pickImage?: () => Promise<Blob | null>

  readonly sessionId: string | null

  readonly nonce: number
}

export type ChatSessionBackgroundApi = {
  readonly applied: SessionBackgroundValue | null
  readonly draft: SessionBackgroundDraft

  readonly appliedImageUri: string | null

  readonly previewImageUri: string | null

  readonly upload: (() => Promise<void>) | undefined
  readonly busy: boolean

  readonly status: 'failed' | null
  readonly setStyle: (style: SessionBackgroundStyle) => void
  readonly setOpacity: (value: number) => void
  readonly setBlur: (value: number) => void

  readonly save: () => Promise<boolean>

  readonly reset: () => Promise<boolean>

  readonly revertDraft: () => void

  readonly clearLocal: () => void
}

export const useChatSessionBackground = (input: UseChatSessionBackgroundInput): ChatSessionBackgroundApi => {
  const { ports, sessionId, nonce } = input
  const [applied, setApplied] = useState<SessionBackgroundValue | null>(null)
  const [draft, setDraft] = useState<SessionBackgroundDraft>(DEFAULT_DRAFT)
  const [appliedImageUri, setAppliedImageUri] = useState<string | null>(null)
  const [draftImage, setDraftImage] = useState<{ readonly blob: Blob; readonly uri: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<'failed' | null>(null)
  // 防「读回来时已经换了会话」的串台：每次读都带自己的会话 id，落地前比对
  const currentIdRef = useRef<string | null>(sessionId)
  currentIdRef.current = sessionId

  useEffect(() => {
    // 先清掉上一个会话的背景，读回来之前不许带着它画
    setApplied(null)
    setDraft(DEFAULT_DRAFT)
    setAppliedImageUri(null)
    setDraftImage(null)
    setStatus(null)
    if (sessionId === null || ports === null) {
      return undefined
    }
    let alive = true
    void ports
      .readSessionBackground(sessionId)
      .then((value) => {
        if (!alive || currentIdRef.current !== sessionId) {
          return
        }
        setApplied(isDefaultBackground(value) ? null : value)
        setDraft(draftOf(value))
        if (value !== null && value.style === 'custom') {
          // 缺图 / 读失败 = null：由 resolveChatBackdrop 降级，不抛
          void ports
            .readSessionBackgroundImage(sessionId)
            .then((uri) => {
              if (alive && currentIdRef.current === sessionId) {
                setAppliedImageUri(uri)
              }
            })
            .catch(() => undefined)
        }
      })
      .catch(() => {
        // 读不出来 = 当没有覆盖（背景是装饰，不为它拦住聊天）；不吞成「已保存」
      })
    return () => {
      alive = false
    }
  }, [ports, sessionId, nonce])

  const patch = useCallback((next: Partial<SessionBackgroundDraft>): void => {
    setStatus(null)
    setDraft((current) => ({ ...current, ...next }))
  }, [])

  const save = useCallback(async (): Promise<boolean> => {
    if (ports === null || sessionId === null || busy) {
      return false
    }
    setBusy(true)
    setStatus(null)
    try {
      if (draft.style === 'default') {
        await ports.resetSessionBackground(sessionId)
        if (currentIdRef.current === sessionId) {
          setApplied(null)
          setDraft(DEFAULT_DRAFT)
        }
        if (currentIdRef.current === sessionId) {
          setAppliedImageUri(null)
          setDraftImage(null)
        }
      } else {
        const value: SessionBackgroundValue = { style: draft.style, opacity: draft.opacity, blur: draft.blur }
        let imageUri = appliedImageUri
        if (draft.style === 'custom') {
          if (draftImage === null && appliedImageUri === null) {
            // 选了「自定义」却没有图：不存一条指向空气的覆盖
            throw new Error('custom background without image')
          }
          if (draftImage !== null) {
            // 先写图再写键：图写失败时键不动，不会出现「键指向没有的图」
            await ports.writeSessionBackgroundImage(sessionId, draftImage.blob)
            imageUri = await ports.readSessionBackgroundImage(sessionId)
          }
        }
        await ports.writeSessionBackground(sessionId, value)
        if (draft.style !== 'custom' && appliedImageUri !== null) {
          // 改存预设：回收旧图（尽力而为，残留也会在删会话 / 恢复默认时清掉）
          await ports.removeSessionBackgroundImage(sessionId).catch(() => undefined)
          imageUri = null
        }
        if (currentIdRef.current === sessionId) {
          setApplied(value)
          setAppliedImageUri(draft.style === 'custom' ? imageUri : null)
          setDraftImage(null)
        }
      }
      return true
    } catch {
      setStatus('failed')
      return false
    } finally {
      setBusy(false)
    }
  }, [ports, sessionId, busy, draft, draftImage, appliedImageUri])

  const reset = useCallback(async (): Promise<boolean> => {
    if (ports === null || sessionId === null || busy) {
      return false
    }
    setBusy(true)
    setStatus(null)
    try {
      await ports.resetSessionBackground(sessionId)
      if (currentIdRef.current === sessionId) {
        setApplied(null)
        setDraft(DEFAULT_DRAFT)
        setAppliedImageUri(null)
        setDraftImage(null)
      }
      return true
    } catch {
      setStatus('failed')
      return false
    } finally {
      setBusy(false)
    }
  }, [ports, sessionId, busy])

  const pickImage = input.pickImage
  const upload = useCallback(async (): Promise<void> => {
    if (pickImage === undefined || busy) {
      return
    }
    setStatus(null)
    try {
      const blob = await pickImage()
      if (blob === null) {
        return // 取消不是错误
      }
      const uri = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : null
      setDraftImage((old) => {
        if (old?.uri != null) {
          URL.revokeObjectURL(old.uri)
        }
        return { blob, uri }
      })
      setDraft((current) => ({ ...current, style: 'custom' }))
    } catch {
      setStatus('failed')
    }
  }, [pickImage, busy])

  return {
    applied,
    draft,
    appliedImageUri,
    previewImageUri: draftImage?.uri ?? appliedImageUri,
    upload: pickImage === undefined || ports === null ? undefined : upload,
    busy,
    status,
    setStyle: (style) => patch({ style }),
    setOpacity: (opacity) => patch({ opacity }),
    setBlur: (blur) => patch({ blur }),
    save,
    reset,
    revertDraft: () => {
      setStatus(null)
      setDraft(draftOf(applied))
      setDraftImage(null)
    },
    clearLocal: () => {
      setApplied(null)
      setDraft(DEFAULT_DRAFT)
      setAppliedImageUri(null)
      setDraftImage(null)
    },
  }
}
