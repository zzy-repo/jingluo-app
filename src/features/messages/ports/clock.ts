/**
 * 消息侧的时间与 id 端口：域与用例不读 `Date`、不自己造 id。
 *
 * 为什么两者放一起：它们总是同一次装配（时钟与 id 源来自同一个装配层），
 * 分开成两个文件只会让每个用例多一行 import；但类型仍然分开，
 * 免得「要时间」的用例被迫声明「要 id」。
 */
export type MessageClock = { now(): number }

export type MessageIdPort = { next(): string }
