/**
 * F08 解析器端口的公开入口（Phase 2 解耦后的形状）。
 *
 * 三件事分开落了户，这里只负责把它们重新拼成**老名字**（上游一行不用改）：
 *   1. 契约（错误分类 / 端口形状 / 缓存键 / 预算断言）→ 真源 `@jingluo/contracts/attachments`；
 *   2. 带数值的默认预算 `DEFAULT_PARSER_LIMITS` → 真源 `@jingluo/contracts/limits`；
 *   3. 解析器实现 → `@jingluo/infrastructure/parsers`（本包不得 import 基础设施，装配方自己接）。
 *
 * 同名冲突说明：`@jingluo/contracts/attachments` 里**没有** `DEFAULT_PARSER_LIMITS` 这个导出
 * （数值策略按纪律留在 limits），所以下面的 `export *` 与显式再导出不会撞名 ——
 * 这也是当初把「默认预算」从契约文件里剔出去的理由之一。
 */
export * from '@jingluo/contracts/attachments'
export { DEFAULT_PARSER_LIMITS } from '@jingluo/contracts/limits'
