/**
 * 原生失败码 → 契约五档。
 *
 * 契约（packages/contracts/src/attachments.ts:39）只有五档，**不允许凭空多出一档**：
 * 调用方（托盘 / 上下文装配）按这五档决定文案与「换了格式再试有没有用」。
 *
 * 两档折叠是**有损**的，因此折叠时必须把原码留在 `detail.reason`（见 adapters/native.ts）：
 *   · `cancelled`    → `corrupt`（用户放弃，不是文件问题；契约没有「取消」这一档）；
 *   · `native-crash` → `corrupt`（抽取器崩了，同样不是文件问题）。
 * 想在 UI 上区分这两档，正确做法是给契约加第六档 `cancelled` —— 那是契约变更，不在本包职权内。
 */
import type { ParserErrorCode } from '@jingluo/contracts/attachments'

import type { NativeParseFailureCode } from '../ports/nativeAttachmentHost.js'

export const toParserErrorCode = (code: NativeParseFailureCode): ParserErrorCode => {
  switch (code) {
    case 'encrypted':
      return 'encrypted'
    case 'corrupt':
      return 'corrupt'
    case 'unsupported':
      return 'unsupported'
    case 'too-large':
      return 'too-large'
    case 'no-capability':
      return 'no-capability'
    case 'cancelled':
      return 'corrupt'
    case 'native-crash':
      return 'corrupt'
  }
}
