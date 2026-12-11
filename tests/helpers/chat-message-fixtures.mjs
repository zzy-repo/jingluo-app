/**
 * 聊天工作台用例共用的「会话消息」夹具：`userMessage` / `reply`。
 *
 * 为什么抽出来（#362/#366 门禁 R1）：`issue-2xx-stop-then-send-race.test.mjs` 与
 * `w11-06-mobile-chat-screen.test.mjs` 都直接驱动 `chatScreenCore`，喂给它的会话消息必须同形同值，
 * 于是两份文件各自拷了一份**逐字相同**的消息构造函数（20 行）。职责相同、口径必须一致的东西
 * 留在两处只会漂移：一处把 `createdAt` 改成别的常量，另一处断言的时间戳口径就对不上了。
 *
 * 所以这里只收**这两个纯数据构造器**：它们不 import 任何 `.ts`、不摸端口、不碰 `installTsResolve()`，
 * 静态 import 拿到就能用。会话整体（`linearSession` / `emptySession` / 各类 overrides）仍留在各自文件里 ——
 * 那层两边本来就不同（消息正文、终态各异，见调用点），抽进来反而把差异藏起来。
 */

/**
 * 用户消息。
 *
 * `selectedChildId` 缺省时**不写这个键**（用 `undefined` 判断，不是 `??`），
 * 因为序列化到盘上/比较时「键不存在」与「键为 undefined」不等价。
 */
export const userMessage = (id, content, parentId, selectedChildId) => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 1_000,
  parentId,
  ...(selectedChildId === undefined ? {} : { selectedChildId }),
})

/** 助手消息：正文放在单个 `text` 块里，分支指针 `selectedChildId` 固定为 null。 */
export const reply = (id, text, parentId, status = 'done', createdAt = 1_100) => ({
  id,
  role: 'assistant',
  createdAt,
  model: 'deepseek-chat',
  prefix: '',
  status,
  blocks: [{ type: 'text', text }],
  parentId,
  selectedChildId: null,
})
