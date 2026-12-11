/**
 * `src/infrastructure/platform/` —— 10 大平台适配端口里 W8-16 补齐的六个（11 §6 的端口表）。
 *
 * 已存在的端口不在这里搬家（`src/services/net/`、`storage/sessionRepository.ts`、
 * `src/services/platform/secureStore*.ts`、`filePort`、`diagnostics`）；本目录只装**新增**的：
 *
 *   backNavigationPort   宿主返回（Android hardwareBackPress / Web 浏览器后退）
 *   lifecyclePort        AppState/visibility + online/offline
 *   clipboardAudioPort   剪贴板 / 提示音（权限拒绝返回明确错误）
 *   checkoutPort         收银台 + 支付核验（服务端说了算）
 *   deviceIdentityPort   设备标识（不伪造跨平台同一指纹）
 *   appUpdatePort        更新渠道 / 签名 / runtimeVersion 门禁
 *   dataProtectionPort   一致快照 / 备份 / 恢复的统一门面（包住已有 protection/backup）
 *
 * 每个端口三件套 + 能力探测（`capability.ts`）：`xxxPort.ts`（契约）、`xxxPortWeb.ts`（Web 实现）、
 * `xxxPortFake.ts`（测试替身）。迁移表与「真机未验证」声明见同目录 README.md。
 *
 * ## 两个入口，别搞混（解耦切片 decouple/s3-infra-platform-contracts）
 *
 * - **`contracts.ts`** —— 只导出契约。平台无关的调用方（域层 / 装配层 / 移动端）认它，
 *   拿到的是类型与纯函数，永远不会把宿主实现拖进包体。
 * - **`index.ts`（本文件）** —— 历史混合面：契约 + Web 实现 + Fake + core。为不打断既有 Web 侧
 *   调用方与既有测试（`tests/unit/w9-05-platform-shell-wiring.test.mjs` 直接加载本文件），
 *   对外符号集**保持不变**，只是契约部分改为从 `contracts.ts` 聚合。
 *
 * 规则：**值导入**不要走本文件（`import { createWebXxxPort } from '.../platform/index.js'`
 * 会把整片 Web 实现拉进依赖图）。要实现就直引 `xxxPortWeb.ts` / `xxxPortFake.ts`，
 * 要契约就引 `contracts.ts`。这条规则由 `tests/unit/infra-platform-contract-entry.test.mjs`
 * 机械检查（`src/**` 对本文件的引用只允许 `import type`）。
 */
export * from '../../../apps/mobile/src/infrastructure/platform/contracts.js'

export { browserBackNavigationHost, createWebBackNavigationPort } from '../../../apps/mobile/src/infrastructure/platform/backNavigationPortWeb.js'
export type { WebBackNavigationHost, WebBackNavigationOptions } from '../../../apps/mobile/src/infrastructure/platform/backNavigationPortWeb.js'
export { createFakeBackNavigationPort } from './backNavigationPortFake.js'
export type { FakeBackNavigationOptions, FakeBackNavigationPort } from './backNavigationPortFake.js'

export { browserLifecycleHost, createWebLifecyclePort } from '../../../apps/mobile/src/infrastructure/platform/lifecyclePortWeb.js'
export type { LifecycleHost, WebLifecycleOptions } from '../../../apps/mobile/src/infrastructure/platform/lifecyclePortWeb.js'
export { createFakeLifecyclePort } from './lifecyclePortFake.js'
export type { FakeLifecycleOptions, FakeLifecyclePort } from './lifecyclePortFake.js'

export {
  browserAudioHost,
  browserClipboardHost,
  clipboardPermissionCapability,
  createWebClipboardAudioPort,
} from '../../../apps/mobile/src/infrastructure/platform/clipboardAudioPortWeb.js'
export type {
  AudioHost,
  ClipboardHost,
  WebClipboardAudioOptions,
} from '../../../apps/mobile/src/infrastructure/platform/clipboardAudioPortWeb.js'
export { createFakeClipboardAudioPort } from './clipboardAudioPortFake.js'
export type {
  FakeClipboardAudioOptions,
  FakeClipboardAudioPort,
} from './clipboardAudioPortFake.js'

export { createWebCheckoutPort } from '../../../apps/mobile/src/infrastructure/platform/checkoutPortWeb.js'
export type { OrderLookup, PayPageOpener, WebCheckoutOptions } from '../../../apps/mobile/src/infrastructure/platform/checkoutPortWeb.js'
export { createFakeCheckoutPort } from './checkoutPortFake.js'
export type { FakeCheckoutOptions, FakeCheckoutPort } from './checkoutPortFake.js'

export {
  browserIdentityStorage,
  createWebDeviceIdentityPort,
} from '../../../apps/mobile/src/infrastructure/platform/deviceIdentityPortWeb.js'
export type {
  IdentityStorage,
  NativeIdentitySource,
  WebDeviceIdentityOptions,
} from '../../../apps/mobile/src/infrastructure/platform/deviceIdentityPortWeb.js'
export { createFakeDeviceIdentityPort } from './deviceIdentityPortFake.js'
export type {
  FakeDeviceIdentityOptions,
  FakeDeviceIdentityPort,
} from './deviceIdentityPortFake.js'

export { createFakeAppUpdatePort } from './appUpdatePortFake.js'
export type { FakeAppUpdateOptions, FakeAppUpdatePort } from './appUpdatePortFake.js'

export { createDataProtectionCore } from '../../../apps/mobile/src/infrastructure/platform/dataProtectionPortCore.js'
export type { DataProtectionCoreOptions } from '../../../apps/mobile/src/infrastructure/platform/dataProtectionPortCore.js'
export { createFakeDataProtectionPort } from './dataProtectionPortFake.js'
export type {
  FakeDataProtectionOptions,
  FakeDataProtectionPort,
  FakeSnapshotSeed,
} from './dataProtectionPortFake.js'
