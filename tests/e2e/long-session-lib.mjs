// 10 万字长会话的**唯一**生成器：实测用例（tests/e2e/long-session-100k.test.mjs）与截图脚本
// （tests/e2e/screenshots.mjs）都 import 这里，不各自手抄一份。
//
// 为什么单独抽一个文件：同一份「10 万字会话」必须由同一段代码造出来，否则会出现
// 「用例量的是 A、截图拍的是 B」——数字与图对不上，两张证据互相矛盾。
//
// 为什么不用 W12-04 的生成器：本 worktree（基线 3d512018）里**没有**现成的 10 万字会话生成器
// （`grep -rn "long-session" tests/` 只命中 tests/unit/chat-context-budget-long-session.test.mjs，
// 它造的是「几百轮短消息」的上下文预算快照，不是「一份 ≥10 万字的会话」，且它是纯 Node 单测、
// import 进来会连带拉 dom-env 那套替身）。所以这里新写一个**确定性**生成器：
// 同 seed 同输出，字节数每次可复算。
//
// 形状与 `store.saveSession` 落盘的一致（见 tests/fixtures/domain01-02/idb-fault.mjs 的 sessionEntry）：
//   - 会话对象**故意不写** rootMessageId：字段缺省 = 线性消息列表；写成 null 会变成「空会话」
//   - 助手消息用 blocks[{type:'text'}]，不是 content（与真实落盘一致）
export const TARGET_CHARS = 100_000

/** 最后一条消息的尾标记：用例靠它在 DOM 里确认「历史已经渲染到最末一条」，不是只看第一条。 */
export const TAIL_MARKER = '［10 万字会话结束标记］'

/** 确定性 PRNG（mulberry32）：同 seed 每次生成同一份文本，便于复算字符数与复现截图。 */
const makeRandom = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 语料池：中文段落，模拟「一直在讨论同一个工程问题」的真实长会话正文。 */
const PARAGRAPHS = [
  '这个问题的根因在虚拟列表的行高估算：滚动到未实测区段时，估值与实际行高差一点，累计起来就是整屏的偏移，用户看到的是「跳」。',
  '我的建议是先把测量口径固定下来，再谈优化。口径不稳的时候，任何「快了 30%」都不可信，因为基线本身在漂。',
  '关于分段加载，我更倾向于按会话而不是按消息切：一次会话的正文通常有上下文关联，拆开之后检索会变难，收益不抵成本。',
  '回归用例要能覆盖「内容长到把滚动条撑满」这一档，短消息跑不出来的问题（行高抖动、粘底失效、输入框被顶走）都在这一档上。',
  '如果你担心首屏被历史拖慢，可以让列表先渲染最近 N 条，再在用户向上滚动时补前面。代价是「搜索命中历史」时要额外跳一次。',
  '我复现过三次，三次都是同一形态：滚动中途插入新行，锚点行变了，滚动位置没有跟着修正，于是视线内的内容整体跳一格。',
  '这里不要把「渲染完成」等同于「可交互」。可交互的标志是输入框能拿到焦点、输入法能上屏、发送按钮是启用状态。',
  '数据面的结论写进报告时，务必带上机器规格与视口尺寸，否则同一份数字在别的机器上没法对比，也没法判断是否回退。',
  '一个更稳妥的做法是把长会话的渲染预算切成帧：每帧最多挂载若干行，剩余的在后续帧补齐，首屏先用估值占位撑住滚动条长度。',
  '兼容性上要留意 scrollbar-gutter 的支持面：低于 Chromium 94 的内核直接丢弃这条声明，槽位会退回动态宽度，出现横向跳动。',
  '我倾向保留现在的虚拟化策略，只补一条「粘底阈值」的回归：流式增长时如果用户手动向上滚过阈值，就不要再强制粘底。',
  '最后一点，量帧耗时不要只看平均值。平均值好看但 p95 抖动，用户仍然会觉得卡；p95 与最长帧才是体感的那两个数。',
]

const chooseParagraph = (random) => PARAGRAPHS[Math.floor(random() * PARAGRAPHS.length)]

/** 造一段约 `chars` 字的正文（按段落拼，段落之间空一行）。 */
const makeBody = (random, chars, prefix) => {
  const parts = [`${prefix}`]
  let length = prefix.length
  while (length < chars) {
    const paragraph = `${chooseParagraph(random)}（第 ${parts.length} 段）`
    parts.push(paragraph)
    length += paragraph.length + 1
  }
  return parts.join('\n')
}

/**
 * 造一份 ≥targetChars 字（按 JS 字符串长度 = UTF-16 code unit，也等于「字数」的通用口径）的会话。
 *
 * 返回 { session, summary, stats }：
 *   stats.totalChars     用户提问 + 助手回答的正文总字符数（断言「≥10 万」就看它）
 *   stats.messageCount   消息条数（用户/助手各半）
 *   stats.userChars / stats.assistantChars
 */
export const buildLongConversation = ({
  targetChars = TARGET_CHARS,
  id = 'sess-long-100k',
  title = '10 万字长会话',
  seed = 20261128,
  baseTime = Date.UTC(2026, 10, 27, 10, 0, 0),
} = {}) => {
  const random = makeRandom(seed)
  const messages = []
  let totalChars = 0
  let userChars = 0
  let assistantChars = 0
  let round = 0

  while (totalChars < targetChars || messages.length < 8) {
    round += 1
    const at = baseTime + round * 60_000
    const question = makeBody(random, 220, `第 ${round} 问：长会话里翻页时列表跳一行，怎么定位？`)
    const answer = makeBody(random, 2_600, `第 ${round} 答：先说结论，再给依据。`)
    userChars += question.length
    assistantChars += answer.length
    totalChars += question.length + answer.length
    messages.push({ id: `${id}-u${round}`, role: 'user', content: question, files: [], createdAt: at })
    messages.push({
      id: `${id}-a${round}`,
      role: 'assistant',
      createdAt: at + 1_000,
      model: 'deepseek-flash',
      thinking: false,
      search: false,
      prefix: true,
      status: 'done',
      blocks: [{ type: 'text', text: answer }],
    })
  }

  // 尾标记挂在**最后一条**助手消息上：用例在 DOM 里找它，确认历史真的渲染到了末尾。
  const last = messages.at(-1)
  const tailText = `${last.blocks[0].text}\n\n${TAIL_MARKER}`
  assistantChars += TAIL_MARKER.length + 2
  totalChars += TAIL_MARKER.length + 2
  messages[messages.length - 1] = { ...last, blocks: [{ type: 'text', text: tailText }] }

  const updatedAt = baseTime + round * 60_000 + 1_000
  return {
    session: { id, title, createdAt: baseTime, updatedAt, messages },
    summary: { id, title, createdAt: baseTime, updatedAt, fileIds: [] },
    stats: { totalChars, userChars, assistantChars, messageCount: messages.length, rounds: round },
  }
}
