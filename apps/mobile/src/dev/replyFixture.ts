/**
 * 助手回复区验收夹具（Issue #77/#78，默认关闭）：仅当 EXPO_PUBLIC_REPLY_FIXTURE 或
 * globalThis.__JINGLUO_REPLY_FIXTURE__ 为 'reply' 时向真实会话仓储播种三条会话。
 */
import type { SessionStorePort } from '../../../../src/features/sessions/index.js'
import type { AssistantMessage, Session } from '../../../../src/services/contracts/chat.js'

export type ReplyFixtureScenario = 'reply'

export const readReplyFixtureScenario = (): ReplyFixtureScenario | null => {
  const fromEnv = typeof process === 'undefined' ? undefined : process.env?.EXPO_PUBLIC_REPLY_FIXTURE
  if (fromEnv === 'reply') return 'reply'
  const fromGlobal = (globalThis as { __JINGLUO_REPLY_FIXTURE__?: unknown }).__JINGLUO_REPLY_FIXTURE__
  return fromGlobal === 'reply' ? 'reply' : null
}

export const FIXTURE_DONE = 'f1c7a000-0000-4000-8000-000000000077'
export const FIXTURE_WAITING = 'f1c7a000-0000-4000-8000-000000000078'
export const FIXTURE_CONTINUE = 'f1c7a000-0000-4000-8000-000000000079'

const THINKING_TEXT = '用户问的是两个客户端在回复区上的差异。先确认「已思考（用时 N 秒）」这句文案在词典里的 key，再看旧版是不是把步骤时间线挂在正文之前。'
const ANSWER_TEXT = `## 结论

两个客户端的助手回复区有五块：折叠标题、步骤时间线、首字等待、提示条、来源胶囊。

| 块 | 旧版 | 新 shell |
| --- | --- | --- |
| 折叠标题 | \`ReplyArea\` | \`ReplyArea\`（同一份） |
| 首字等待 | \`WaitNotice\` | \`AssistantWait\` |

正文结束。`

const SEARCH_TOOL_ID = 'srvtoolu_s_77_0123456789abcdef0123456789abcdef'
const makeResult = (title: string, url: string, snippet: string, site_name: string) => ({
  type: 'web_search_result' as const, title, url, snippet, site_icon: null, site_name, encrypted_content: '', page_age: null,
})

const makeSession = (
  id: string, title: string, asked: number, now: number,
  userId: string, userText: string, assistantId: string, assistantAt: number,
  status: AssistantMessage['status'], blocks: AssistantMessage['blocks'],
): Session => ({
  id, title, createdAt: asked, updatedAt: now,
  messages: [
    { id: userId, role: 'user', content: userText, files: [], createdAt: asked },
    { id: assistantId, role: 'assistant', createdAt: assistantAt, model: null, thinking: true, search: true, prefix: true, status, blocks },
  ],
})

export const createReplyFixtureSessions = (now: number): readonly Session[] => {
  const doneAsked = now - 60_000
  const waitAsked = now - 8_000
  const contAsked = now - 120_000
  return [
    makeSession(FIXTURE_DONE, '回复区验收（完整态）', doneAsked, now, 'fx-done-user', '旧版和新 shell 的助手回复区差在哪？', 'fx-done-assistant', doneAsked + 1_000, 'done', [
      { type: 'thinking', thinking: THINKING_TEXT, startedAt: doneAsked + 1_000, endedAt: doneAsked + 4_000 },
      { type: 'server_tool_use', id: SEARCH_TOOL_ID, name: 'deepseek_web_search', input: { action: 'search', queries: ['deepseek 回复区 思考过程'] }, caller: { type: 'direct' }, kind: 'search' },
      { type: 'web_search_tool_result', tool_use_id: SEARCH_TOOL_ID, kind: 'search', content: [
        makeResult('DeepSeek 官方文档 · 深度思考', 'https://api-docs.deepseek.com/zh-cn/guides/reasoning_model', '深度思考模式会先返回思考内容，再返回正文。', 'api-docs.deepseek.com'),
        makeResult('思考过程展示的三档设置', 'https://example.com/thinking-display', '折叠 / 展开 / 不显示三档，折叠档不把正文挂进 DOM。', 'example.com'),
      ] },
      { type: 'text', text: ANSWER_TEXT },
    ]),
    makeSession(FIXTURE_WAITING, '回复区验收（等待态）', waitAsked, now, 'fx-wait-user', '帮我总结一下这份需求文档。', 'fx-wait-assistant', waitAsked + 200, 'streaming', []),
    makeSession(FIXTURE_CONTINUE, '回复区验收（可续写）', contAsked, now, 'fx-cont-user', '展开讲讲第三点。', 'fx-cont-assistant', contAsked + 1_000, 'stopped', [
      { type: 'thinking', thinking: THINKING_TEXT, startedAt: contAsked + 1_000, endedAt: contAsked + 2_000 },
      { type: 'text', text: '第三点是「来源胶囊」：只要这一轮有过联网搜索，正文下面就有一行' },
    ]),
  ]
}

export const seedReplyFixture = async (store: SessionStorePort, now: number = Date.now()): Promise<readonly string[]> => {
  if (readReplyFixtureScenario() === null) return []
  const sessions = createReplyFixtureSessions(now)
  for (const session of sessions) await store.saveSession(session)
  return sessions.map((session) => session.id)
}
