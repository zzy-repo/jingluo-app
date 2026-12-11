/**
 * Responses 相关用例共用的最小宿主替身。
 *
 * 为什么单独抽出来：`responses-continuation-e2e` / `responses-mock-persistence-e2e` /
 * `responses-terminal-settle` 三个文件曾各自逐字复制同一段 `planPorts` + `cancellation`
 * （25 行），被 check:test-duplication 的 R1 判为跨文件逐字重复。抽成一份后三处 import。
 */

export const planPorts = () => {
  let id = 0
  let now = 1_000
  return {
    clock: { now: () => (now += 1) },
    ids: { next: () => `id-${(id += 1)}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'deepseek-chat' },
  }
}

export const cancellation = () => {
  const listeners = new Set()
  const token = {
    cancelled: false,
    visiblePrefix: undefined,
    onCancel(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fire(visiblePrefix) {
      token.cancelled = true
      token.visiblePrefix = visiblePrefix
      for (const listener of listeners) {
        listener()
      }
    },
  }
  return token
}
