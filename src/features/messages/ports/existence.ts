/**
 * 会话存活检查端口。
 *
 * 为什么需要它（而不是只靠传进来的 Session 对象）：消息树的纯变换对**任何** Session 都会成功，
 * `appendBranch` 根本不知道这条会话已经被删除。把「还在不在」变成一次显式查询，
 * 「往已删除会话追加消息」才可能失败关闭 —— 这是本模块负向对照的支点。
 */
export type SessionExistencePort = { exists(sessionId: string): Promise<boolean> }
