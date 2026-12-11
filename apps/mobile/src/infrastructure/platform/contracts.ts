/**
 * `src/infrastructure/platform/` 的**契约入口**（只导出契约，零实现、零宿主 API）。
 *
 * 为什么要有这个文件：本目录的 `index.ts` 是「契约 + Web 实现 + 测试替身 + core」的混合桶，
 * 值导入一句 `import { ... } from '../infrastructure/platform/index.js'` 就会把
 * `*Web.ts`（`window` / `document` / `localStorage`）拖进包体 —— 在 RN 上是直接炸的那类耦合。
 * 于是把「说好了的形状」单独开一个入口：
 *
 *   contracts.ts   ← 只 re-export 契约模块（本文件）
 *   index.ts       ← contracts.ts + Web 实现 + Fake + core（历史混合面，供 Web 侧与既有测试用）
 *   *Web.ts        ← 宿主实现，谁要谁直接引具体文件，不经过任何桶
 *
 * 纪律（由 `tests/unit/infra-platform-contract-entry.test.mjs` 机械保证）：
 *   1. 本文件及其传递依赖里**不得**出现 `*Web.ts` / `*Fake.ts` / `native/**`；
 *   2. 传递闭包里**不得**出现 `window` / `document` / `localStorage` 等宿主全局；
 *   3. 新增契约模块必须同时登进这里，否则「契约入口」会静默漏项。
 *
 * 平台无关的调用方（域层、装配层、移动端）只认这个入口；需要具体实现的地方直接引
 * `xxxPortWeb.ts` / `xxxPortFake.ts`，**不要**再回到 `index.ts` 拿值（那条路会把 Web 实现带进来）。
 */
export * from '@jingluo/contracts/capability'

export * from './appUpdatePort.js'
export * from './backNavigationPort.js'
export * from './checkoutPort.js'
export * from './clipboardAudioPort.js'
export * from './dataProtectionPort.js'
export * from './deviceIdentityPort.js'
export * from './lifecyclePort.js'
