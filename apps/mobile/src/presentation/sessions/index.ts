/**
 * `apps/mobile/src/presentation/sessions` 公开入口（原 `src/presentation/settings/` 的会话抽屉部分）。
 *
 * 为什么搬到这里（Issue #13）：`src/**` 是**业务项目**（根 tsconfig 的 include 只有 `["src"]`），
 * 一块只服务移动端会话抽屉整屏的 UI 逻辑住在 `src/presentation/` 下，等于让「改 UI」触发业务门禁，
 * 并且给将来的业务反向 import 留了口子。UI 只依赖业务，业务不依赖 UI —— 目录位置必须体现这一点。
 *
 * 屏幕（`apps/mobile/app/(screen)/sessions.tsx`）只 import 这个文件，不深入各 hook 的内部文件。
 * 本目录仍然零平台依赖：没有 idb / @capacitor / expo-* / 任何网络客户端；真实现一律由
 * `apps/mobile/src/shell/**` 注入，缺端口就是「未接线」，由界面如实显示并禁用操作。
 */
export {
  blockAvailability,
  describeError,
  screenOk,
  screenRefuse,
  UNWIRED_LABEL,
  UNWIRED_PREFIX,
  unwiredDetail,
  type AccountScopePort,
  type AttachmentReclaimPort,
  type BlockAvailability,
  type ScreenOutcome,
  type ScreenRefusalCode,
  type SessionAttachmentRefsPort,
  type SessionSearchPort,
  type TombstoneWritePort,
} from './ports.js'

export {
  createSessionSwitchController,
  type SessionSwitchController,
} from './sessionSwitchController.js'

export {
  createSessionsScreen,
  SESSIONS_BLOCK_IDS,
  useSessionsScreen,
  type BlockView,
  type SearchView,
  type SessionDeletionReport,
  type SessionsBlockId,
  type SessionsScreen,
  type SessionsScreenPorts,
  type SessionsScreenState,
} from './useSessionsScreen.js'
