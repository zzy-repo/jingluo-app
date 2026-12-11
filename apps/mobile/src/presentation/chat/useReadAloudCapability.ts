import { useEffect, useState } from 'react'

export type ModelCapabilitiesLoader = () => Promise<Readonly<Record<string, boolean>> | null>

export type ReadAloudCapability = {
  readonly known: boolean

  readonly tts: boolean
}

const UNKNOWN: ReadAloudCapability = { known: false, tts: false }

export const useReadAloudCapability = (load: ModelCapabilitiesLoader | null): ReadAloudCapability => {
  const [capability, setCapability] = useState<ReadAloudCapability>(UNKNOWN)
  useEffect(() => {
    if (load === null) {
      setCapability(UNKNOWN)
      return undefined
    }
    let alive = true
    void (async () => {
      try {
        const capabilities = await load()
        if (!alive) {
          return
        }
        setCapability(
          capabilities === null ? UNKNOWN : { known: true, tts: capabilities.tts === true }
        )
      } catch {
        // 读不到能力表 ≠ 渠道不支持：留给调用方按平台再判一次（reason 见文件头）
        if (alive) {
          setCapability(UNKNOWN)
        }
      }
    })()
    return () => {
      alive = false
    }
  }, [load])
  return capability
}
