/**
 * WhaleFall G02-R6 渲染内核特性开关。
 *
 * 默认在正式移动客户端启用（可通过 `EXPO_PUBLIC_WHALEFALL_RENDERER=0` 或测试/运行时覆盖开关回退至原 `RichMessageBody`）。
 */

let runtimeOverride: boolean | null = null

export const isWhaleFallRendererEnabled = (): boolean => {
  if (runtimeOverride !== null) {
    return runtimeOverride
  }
  const envValue =
    typeof process !== 'undefined' && process.env
      ? process.env.EXPO_PUBLIC_WHALEFALL_RENDERER
      : undefined
  if (envValue === '0' || envValue === 'false') {
    return false
  }
  return true
}

export const setWhaleFallRendererOverride = (enabled: boolean | null): void => {
  runtimeOverride = enabled
}
