/**
 * 时间端口：会话域与用例不读 `Date`（纯业务层不得自己计时，D02 的同一口径）。
 * fork 的 createdAt / updatedAt 由调用方给的时间决定，测试因此可以用固定时钟断言字节级结果。
 */
export type SessionClock = { now(): number }
