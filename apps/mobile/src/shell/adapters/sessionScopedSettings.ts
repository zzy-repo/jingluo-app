/**
 * 删除会话后的**会话级设置键**清理（#184 / 孤儿键）。
 *
 * 按会话 id 存进设置表的键有两把：`chat.sessionPrompt.<id>`（自定义提示词）与
 * `chat.sessionBackground.<id>`（聊天背景，含其自定义图片文件 `chat-session-bg.<id>`）。会话删掉之后这两把键没有任何入口再读它们，必须一并删，
 * 否则就是孤儿设置键。恢复默认 = `store.erase`，幂等：键本来就不存在也不报错。
 *
 * 两把键**各自独立**清：一把失败不挡另一把（`allSettled`），失败的那把抛出汇总错误，
 * 由调用方决定怎么说（删除会话路径里「会话已删，键清理失败不回滚」）。
 */
import { restoreDefault as restoreDefaultSetting, type SettingsDeps } from '../../../../../src/features/settings/index.js'

import { sessionPromptSpec } from './chatRequestPreferences.js'
import { clearSessionBackground } from './sessionBackground.js'

export const clearSessionScopedSettings = async (settings: SettingsDeps, sessionId: string): Promise<void> => {
  const results = await Promise.allSettled([
    restoreDefaultSetting(settings, sessionPromptSpec(sessionId)),
    clearSessionBackground(settings, sessionId),
  ])
  const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed.length > 0) {
    throw new Error(`会话级设置键清理失败（${failed.length}/2）：${String(failed[0]?.reason)}`)
  }
}
