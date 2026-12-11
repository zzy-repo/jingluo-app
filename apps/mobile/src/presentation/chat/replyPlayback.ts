/** Reply presentation clock. Offsets are UTF-16 so they can also slice the saved Markdown. */
const MIN_RATE = 30
const MAX_RATE = 80
const TARGET_BACKLOG_SECONDS = 1.2
const MAX_FRAME_STEP = 8
const MAX_FRAME_MS = 50

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
const EXTEND = /\p{Grapheme_Extend}|[\u{1F3FB}-\u{1F3FF}]|[\u{E0020}-\u{E007F}]/u
const REGIONAL = /[\u{1F1E6}-\u{1F1FF}]/u

/** Hermes versions without Intl.Segmenter still keep common emoji and combining sequences together. */
function* fallbackGraphemes(text: string): Generator<string> {
  let cluster = ''
  let previous = ''
  let regionalCount = 0
  for (const point of text) {
    const regional = REGIONAL.test(point)
    const joined = EXTEND.test(point) || point === '\u200d' || previous === '\u200d' ||
      (point === '\n' && previous === '\r') || (regional && regionalCount % 2 === 1)
    if (cluster && !joined) {
      yield cluster
      cluster = ''
      regionalCount = 0
    }
    cluster += point
    regionalCount = regional ? regionalCount + 1 : 0
    previous = point
  }
  if (cluster) yield cluster
}

function* graphemes(text: string): Generator<string> {
  if (segmenter === null) {
    yield* fallbackGraphemes(text)
    return
  }
  for (const segment of segmenter.segment(text)) yield segment.segment
}

export interface ReplyPaint {
  readonly text: string
  readonly pending: boolean
}

export function createReplyPlayback(initial = '') {
  let target = initial
  let ends: number[] = []
  let baseOffset = initial.length
  let shown = initial.length
  let index = 0
  let lastFrame: number | null = null
  let credit = 0
  let started = initial.trim() !== ''

  function setTarget(text: string) {
    if (text === target) return
    // Revisit the last cluster. A packet can end before the combining mark, low surrogate or ZWJ continuation.
    const appended = text.startsWith(target)
    const keep = appended ? Math.max(0, ends.length - 1) : 0
    const start = ends[keep - 1] ?? (appended && ends.length === 0 ? target.length : baseOffset)
    ends.length = keep
    if (!appended) baseOffset = 0
    else if (keep === 0) baseOffset = start
    let offset = appended ? start : 0
    for (const cluster of graphemes(text.slice(start))) {
      offset += cluster.length
      ends.push(offset)
    }
    if (!text.startsWith(target.slice(0, shown))) {
      // Canonical replacement, such as a different retry, must not keep bytes from the previous target.
      shown = 0
      started = false
      pause()
    }
    target = text
    index = Math.min(index, ends.length)
    while (index < ends.length && ends[index]! <= shown) index++
  }

  function pause() {
    lastFrame = null
    credit = 0
  }

  function usableCount(terminal: boolean) {
    // Never paint half of a surrogate pair from a split transport chunk.
    return ends.length - Number(!terminal && /[\uD800-\uDBFF]$/u.test(target))
  }

  function paint(): ReplyPaint {
    return { text: target.slice(0, shown), pending: shown < target.length }
  }

  function frame(now: number, { terminal = false, reduced = false }: { terminal?: boolean; reduced?: boolean } = {}): ReplyPaint {
    const remaining = usableCount(terminal) - index
    if (remaining <= 0) {
      pause()
      return paint()
    }
    if (reduced) {
      index += remaining
      shown = ends[index - 1] ?? shown
    } else if (!started) {
      // Skip leading invisible spacing when the packet already contains a visible glyph.
      let first = index
      while (first + 1 < remaining + index && !target.slice(ends[first - 1] ?? 0, ends[first]).trim()) first++
      index = first + 1
      shown = ends[first] ?? shown
      started = target.slice(0, shown).trim().length > 0
    } else if (lastFrame === null) {
      // A fresh burst after a quiet gap gets its first new grapheme without a timer wait.
      index++
      shown = ends[index - 1] ?? shown
    } else {
      const rate = Math.min(MAX_RATE, Math.max(MIN_RATE, remaining / TARGET_BACKLOG_SECONDS))
      credit += Math.min(MAX_FRAME_MS, Math.max(0, now - lastFrame)) * rate / 1000
      const step = Math.min(remaining, MAX_FRAME_STEP, Math.floor(credit))
      if (step > 0) {
        index += step
        shown = ends[index - 1] ?? shown
      }
      credit = Math.min(1, credit - step)
    }
    lastFrame = now
    if (index >= usableCount(terminal)) pause()
    return paint()
  }

  function reset(text: string) {
    target = text
    baseOffset = shown = text.length
    ends = []
    index = 0
    started = text.trim() !== ''
    pause()
  }

  return { setTarget, reset, frame, paint, pause, canPaint: (terminal: boolean) => index < usableCount(terminal) }
}
