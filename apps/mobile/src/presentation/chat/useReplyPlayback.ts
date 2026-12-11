import { useLayoutEffect, useRef, useState } from 'react'
import { AccessibilityInfo, AppState } from 'react-native'

import { createReplyPlayback } from './replyPlayback.js'

export type RegisterVisibleReply = (
  messageId: string,
  readVisible: () => string,
  isDraining: () => boolean,
  waitUntilPainted: (canonicalText: string) => Promise<void>,
) => () => void

interface PlaybackInput {
  readonly text: string
  readonly streaming?: boolean
  readonly interrupted?: boolean
  readonly pacing?: boolean
  readonly messageId?: string
  readonly registerVisibleReply?: RegisterVisibleReply
}

function createWaiter() {
  let waiting: { text: string; resolve: () => void } | null = null
  const release = () => {
    const previous = waiting
    waiting = null
    previous?.resolve()
  }
  return {
    target: () => waiting?.text,
    release,
    wait(text: string) {
      release()
      return new Promise<void>((resolve) => { waiting = { text, resolve } })
    },
  }
}

/** Owns only the live body's display prefix. The storage and round state remain with the caller. */
export function useReplyPlayback(input: PlaybackInput) {
  const enabled = input.pacing !== false
  const active = enabled && input.streaming === true && input.interrupted !== true
  const [playback] = useState(() => createReplyPlayback(active ? '' : input.text))
  const [waiter] = useState(createWaiter)
  const [display, setDisplay] = useState(() => ({ text: active ? '' : input.text, terminal: false }))
  const frame = useRef<number | null>(null)
  const visible = useRef(input.text)
  const upstream = useRef(input)
  const wasActive = useRef(false)
  const foreground = useRef(AppState.currentState !== 'background' && AppState.currentState !== 'inactive')
  const reduced = useRef(false)
  const interrupted = input.interrupted === true
  const hasPlayback = enabled && (active || wasActive.current)
  const text = hasPlayback ? display.text : input.text
  const draining = hasPlayback && !interrupted && text !== input.text
  const streaming = active || draining
  const bufferSyntax = streaming && !display.terminal

  const [clock] = useState(() => {
    const terminal = () => upstream.current.streaming !== true || waiter.target() !== undefined
    const cancel = () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
      playback.pause()
    }
    const tick = (now: number) => {
      frame.current = null
      const atEnd = terminal()
      const next = playback.frame(now, { terminal: atEnd, reduced: reduced.current })
      setDisplay((previous) => previous.text === next.text && previous.terminal === (atEnd && !next.pending)
        ? previous
        : { text: next.text, terminal: atEnd && !next.pending })
      if (next.pending) schedule()
    }
    function schedule() {
      if (!foreground.current || upstream.current.interrupted === true || frame.current !== null) return
      if (playback.canPaint(terminal())) frame.current = requestAnimationFrame(tick)
    }
    return { cancel, schedule, terminal }
  })

  useLayoutEffect(() => {
    upstream.current = input
    if (!enabled || (!active && !wasActive.current)) {
      if (playback.paint().text !== input.text) {
        playback.reset(input.text)
        setDisplay({ text: input.text, terminal: false })
      }
      return
    }
    if (interrupted) {
      clock.cancel()
      waiter.release()
      const stopped = input.text.startsWith(visible.current) ? visible.current : input.text
      playback.reset(stopped)
      setDisplay((previous) => previous.text === stopped && previous.terminal ? previous : { text: stopped, terminal: true })
      // Keep playback selected as the rendered source so stopping cannot expose the terminal snapshot.
      return
    }
    if (active) wasActive.current = true
    const target = waiter.target() ?? input.text
    playback.setTarget(target)
    if (target === text) {
      if (!active) wasActive.current = false
      if (!display.terminal && clock.terminal()) setDisplay({ text, terminal: true })
    } else if (foreground.current && (reduced.current || text.trim() === '')) {
      // First glyph and reduced motion do not wait behind another animation frame.
      const next = playback.frame(performance.now(), { terminal: clock.terminal(), reduced: reduced.current })
      if (next.text !== text) setDisplay({ text: next.text, terminal: clock.terminal() && !next.pending })
    }
    clock.schedule()
  }, [input.text, input.streaming, enabled, interrupted, active, clock, playback, waiter, text, display.terminal])

  useLayoutEffect(() => {
    if (!hasPlayback || interrupted) return
    const update = (state: string) => {
      foreground.current = state === 'active' || state === 'unknown'
      if (foreground.current) clock.schedule()
      else {
        clock.cancel()
        waiter.release()
      }
    }
    let subscribed = true
    let motionEvent = false
    const setReduced = (value: boolean) => {
      reduced.current = value
      if (value) clock.schedule()
    }
    const state = AppState.addEventListener('change', update)
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', (value) => {
      motionEvent = true
      setReduced(value)
    })
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (subscribed && !motionEvent) setReduced(value)
    }).catch(() => {})
    if (AppState.currentState) update(AppState.currentState)
    return () => {
      subscribed = false
      state.remove()
      motion.remove()
      clock.cancel()
      waiter.release()
    }
  }, [clock, hasPlayback, interrupted, waiter])

  const { messageId, registerVisibleReply } = input
  useLayoutEffect(() => {
    if (!enabled || !active || messageId === undefined || registerVisibleReply === undefined) return
    return registerVisibleReply(
      messageId,
      () => visible.current,
      () => waiter.target() !== undefined || playback.paint().pending,
      (canonicalText) => {
        if (!foreground.current || upstream.current.interrupted === true) return Promise.resolve()
        const result = waiter.wait(canonicalText)
        playback.setTarget(canonicalText)
        if (playback.paint().pending) clock.schedule()
        else setDisplay({ text: canonicalText, terminal: true })
        return result
      },
    )
  }, [active, clock, enabled, messageId, playback, registerVisibleReply, waiter])

  const commit = (prefix: string) => {
    // Once stop freezes a prefix, later parser/tail renders must not upgrade it to a snapshot.
    if (upstream.current.interrupted === true) return
    visible.current = prefix
    if (display.terminal && prefix === waiter.target()) waiter.release()
  }
  return { text, streaming: enabled ? streaming : input.streaming === true, bufferSyntax, commit }
}
