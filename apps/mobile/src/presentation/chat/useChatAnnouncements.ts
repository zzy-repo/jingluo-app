import type { AnnouncementView } from '@jingluo/ui-native'
import { useForcedReadCountdown } from '@jingluo/ui-native'
import { useEffect, useRef, useState } from 'react'

import {
  finish as finishReadGate,
  isPermanentlyRead,
  startGate,
} from '../../../../../src/features/announcements/index.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'

export interface UseChatAnnouncementsInput {
  readonly ports: ChatDrawerPorts | null

  readonly drawerOpen: boolean
}

export interface ChatAnnouncementsApi {
  readonly unread: number

  readonly items: readonly AnnouncementView[] | null

  readonly popupItem: AnnouncementView | null
  readonly popupOpen: boolean
  readonly countdown: { readonly remainingSeconds: number; readonly ready: boolean }

  readonly closePopup: (confirmRead: boolean) => void
}

export const useChatAnnouncements = (input: UseChatAnnouncementsInput): ChatAnnouncementsApi => {
  const { ports, drawerOpen } = input
  const [unread, setUnread] = useState(0)
  const [items, setItems] = useState<readonly AnnouncementView[] | null>(null)
  const [popupItem, setPopupItem] = useState<AnnouncementView | null>(null)
  const [popupOpen, setPopupOpen] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const readGateBook = useRef<Record<string, number>>({})

  const popupDecided = useRef(false)

  useEffect(() => {
    if (ports === null) {
      return
    }
    let alive = true
    ports
      .listAnnouncements()
      .then((result) => {
        if (!alive) {
          return
        }
        setUnread(typeof result.unread === 'number' ? result.unread : 0)
        setItems(result.items)
      })
      .catch(() => {
        if (alive) {
          setUnread(0)
        }
      })
    return () => {
      alive = false
    }
  }, [drawerOpen, refresh, ports])

  useEffect(() => {
    if (popupDecided.current || items === null || ports === null) {
      return
    }
    popupDecided.current = true
    const candidate = items[0]
    if (candidate === undefined) {
      return
    }

    readGateBook.current = { ...ports.readGateBook(), ...readGateBook.current }
    if (candidate.read || isPermanentlyRead(candidate.id, readGateBook.current)) {
      return
    }
    setPopupItem(candidate)
    // 开一个门禁会话：`startGate` 记下「弹窗出现那一刻」的墙钟，之后 `finish` 按差值算读没读满
    startGate(candidate.id, Date.now())
    setPopupOpen(true)
  }, [items, ports])

  const countdown = useForcedReadCountdown({
    id: popupOpen ? (popupItem?.id ?? null) : null,
    active: popupOpen,
    onFinished: (id: string) => {
      readGateBook.current = finishReadGate(id, Date.now(), readGateBook.current).book
      ports?.saveGateBook(readGateBook.current)
    },
  })

  const closePopup = (confirmRead: boolean): void => {
    const id = popupItem?.id
    if (id !== undefined) {
      readGateBook.current = finishReadGate(id, Date.now(), readGateBook.current).book
      ports?.saveGateBook(readGateBook.current)
      if (confirmRead) {
        const total = items?.length ?? 0
        void ports?.markAnnouncementRead(id, total).then(() => {
          // 标完已读重读一次：红点、列表里的未读字重、徽标计数都来自同一份快照
          setRefresh((prev) => prev + 1)
        })
      }
    }
    setPopupOpen(false)
  }

  return { unread, items, popupItem, popupOpen, countdown, closePopup }
}
