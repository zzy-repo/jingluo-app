/**
 * Web 端语音输入录音与实时频谱端口（HTTPS 安全上下文下基于 MediaRecorder + Web Audio AnalyserNode）。
 */
import {
  CapabilityError,
  capabilityAvailable,
  capabilityBlocked,
  type Capability,
} from '@jingluo/contracts/capability'

export const WEB_VOICE_RECORDER_PORT = 'webVoiceRecorderPort'

export interface RecordedWebAudio {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly durationMs: number
}

export interface ActiveWebVoiceSession {
  /** 读取归一化实时频谱能量条（0..1，长度 barCount），供移动端输入框首行频谱条渲染 */
  readSpectrum(barCount?: number): readonly number[]
  stop(): Promise<RecordedWebAudio>
  cancel(): void
}

export interface WebVoiceRecorderPort {
  capability(): Capability
  start(): Promise<ActiveWebVoiceSession>
}

const PREFERRED_AUDIO_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const

export const createWebVoiceRecorderPort = (): WebVoiceRecorderPort => {
  const checkCapability = (): Capability => {
    const win = globalThis as {
      isSecureContext?: boolean
      navigator?: { mediaDevices?: { getUserMedia?: unknown } }
      MediaRecorder?: { isTypeSupported?: (mime: string) => boolean }
    }
    if (win.isSecureContext !== true) {
      return capabilityBlocked('permission-denied', '浏览器语音输入要求 HTTPS 安全上下文')
    }
    if (typeof win.navigator?.mediaDevices?.getUserMedia !== 'function' || typeof win.MediaRecorder !== 'function') {
      return capabilityBlocked('not-implemented', '当前浏览器不支持 MediaRecorder 麦克风录音')
    }
    return capabilityAvailable('Web MediaRecorder + Web Audio 频谱采集可用')
  }

  return {
    capability: checkCapability,
    async start(): Promise<ActiveWebVoiceSession> {
      const cap = checkCapability()
      if (cap.status === 'blocked') {
        throw new CapabilityError(WEB_VOICE_RECORDER_PORT, cap)
      }
      const g = globalThis as unknown as {
        navigator: { mediaDevices: { getUserMedia(c: { audio: boolean }): Promise<MediaStream> } }
        MediaRecorder: {
          new (stream: MediaStream, opts?: { mimeType?: string }): MediaRecorder
          isTypeSupported?: (mime: string) => boolean
        }
        AudioContext?: new () => AudioContext
        webkitAudioContext?: new () => AudioContext
      }

      const stream = await g.navigator.mediaDevices.getUserMedia({ audio: true })
      const pickedMime =
        PREFERRED_AUDIO_MIMES.find((m) => g.MediaRecorder.isTypeSupported?.(m) === true) ?? ''
      const recorder = pickedMime ? new g.MediaRecorder(stream, { mimeType: pickedMime }) : new g.MediaRecorder(stream)
      const startedAt = Date.now()
      const chunks: Blob[] = []

      const AudioCtx = g.AudioContext ?? g.webkitAudioContext
      const audioContext = AudioCtx ? new AudioCtx() : null
      let analyser: AnalyserNode | null = null
      let freqBuffer: Uint8Array | null = null
      if (audioContext) {
        try {
          const source = audioContext.createMediaStreamSource(stream)
          analyser = audioContext.createAnalyser()
          analyser.fftSize = 128
          source.connect(analyser)
          freqBuffer = new Uint8Array(analyser.frequencyBinCount)
        } catch {
          analyser = null
        }
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data)
      }

      const cleanupResources = (): void => {
        for (const track of stream.getTracks()) {
          try { track.stop() } catch { /* ignore */ }
        }
        if (audioContext && audioContext.state !== 'closed') {
          void audioContext.close().catch(() => undefined)
        }
      }

      recorder.start(100)

      return {
        readSpectrum(barCount = 24): readonly number[] {
          if (!analyser || !freqBuffer) {
            return Array.from({ length: barCount }, () => 0)
          }
          analyser.getByteFrequencyData(freqBuffer)
          const bars: number[] = []
          const step = Math.max(1, Math.floor(freqBuffer.length / barCount))
          for (let i = 0; i < barCount; i += 1) {
            const val = freqBuffer[Math.min(freqBuffer.length - 1, i * step)] ?? 0
            bars.push(Math.min(1, Math.max(0, val / 255)))
          }
          return bars
        },
        stop(): Promise<RecordedWebAudio> {
          return new Promise<RecordedWebAudio>((resolve, reject) => {
            recorder.onerror = () => {
              cleanupResources()
              reject(new Error('web-voice-recording-failed'))
            }
            recorder.onstop = async () => {
              const durationMs = Math.max(0, Date.now() - startedAt)
              const mimeType = recorder.mimeType || pickedMime || 'audio/webm'
              cleanupResources()
              try {
                const blob = new Blob(chunks, { type: mimeType })
                const bytes = new Uint8Array(await blob.arrayBuffer())
                resolve({ bytes, mimeType, durationMs })
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)))
              }
            }
            if (recorder.state !== 'inactive') {
              recorder.stop()
            } else {
              cleanupResources()
              resolve({ bytes: new Uint8Array(0), mimeType: pickedMime || 'audio/webm', durationMs: 0 })
            }
          })
        },
        cancel(): void {
          recorder.ondataavailable = null
          recorder.onstop = null
          if (recorder.state !== 'inactive') {
            try { recorder.stop() } catch { /* ignore */ }
          }
          cleanupResources()
        },
      }
    },
  }
}
