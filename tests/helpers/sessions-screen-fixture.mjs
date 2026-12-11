/**
 * 「整屏 /sessions 删除路径」两条用例（session-background-184 / -image）共用的最小装配。
 *
 * 两个用例要证明的是同一件事：**从整屏删除会话时，会话作用域的设置键与背景图文件都要清掉**
 * （无孤儿键 / 无孤儿文件）。它们各自还带着自己的介质差异（一个只看键、一个还要看图文件后端），
 * 所以这里只抽**逐字相同**的那两层夹具：
 *   · `createSessionsStore(sessions)`：内存会话仓储（列表按 id/title/createdAt/updatedAt 投影，删除即从 Map 移除）；
 *   · `createSessionsContainer({ sessions, settings })`：`createSessionsPortsFromContainer` 要的 container 骨架，
 *     其余端口给「够用但什么都不做」的假实现（账号快照固定一个 accountId，附件 release 回空，备份回 ok）。
 *
 * 屏幕与端口的拼装留给调用方：image 用例要在 try/finally 里换背景图后端，抽进来反而藏起那条差异。
 */

/** 内存会话仓储：`sessions` 是 `Map<id, 完整会话>`，删除即从 Map 里去掉（用例随后断言键/文件没了）。 */
export const createSessionsStore = (sessions) => ({
  async loadSessionSummaries() {
    return [...sessions.values()].map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt }))
  },
  loadSession: async (id) => sessions.get(id),
  saveSession: async () => {},
  renameSession: async () => {},
  deleteSession: async (id) => void sessions.delete(id),
})

/** `createSessionsPortsFromContainer` 要的 container 骨架（端口齐、行为最小）。 */
export const createSessionsContainer = ({ sessions, settings }) => ({
  ports: {
    clock: { now: () => 1000 },
    features: { sessions: { store: sessions, translate: (key) => key }, attachments: { refs: { readAll: async () => [] } }, settings },
  },
  features: {
    accounts: { service: { getSnapshot: () => ({ identity: { accountId: 'acct-1' } }) } },
    attachments: { release: async () => ({ collected: [] }) },
    dataProtection: { backup: async () => ({ ok: true }) },
  },
})
