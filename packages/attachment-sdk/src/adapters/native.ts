/**
 * 原生宿主 → `ParserPort[]` 的映射层。
 *
 * 一个格式一个端口（`xberg-pdf` / `xberg-xlsx` / …），而不是一个大端口在里面 switch：
 * 注册表是按顺序问 `accepts` 的（packages/infrastructure/src/parsers/index.ts:100），
 * 一格式一端口才能让「xlsx 由原生接、docx 仍走降级」这种混搭自动成立。
 *
 * 三条硬纪律（与 packages/infrastructure/src/parsers/*.ts 完全一致）：
 *   1. `parserVersion` 必须含引擎版本 —— 否则引擎升级后 `sha256@parserVersion` 不变，老缓存会盖住新行为；
 *   2. 失败一律 `parserFail`，**禁止**返回空正文冒充成功（fail-closed，见 contracts:13-14）；
 *   3. 字节/字符预算自己再判一遍 —— 注册表只按原始字节判一次，抽出来的正文可能远超预算。
 */
import {
  assertWithinParserLimits,
  parserFail,
  type ParserPort,
} from '@jingluo/contracts/attachments'

import { engineFamilyOf, requireEngineVersionOf } from '../internal/engineVersion.js'
import { toParserErrorCode } from '../internal/errorMap.js'
import { formatOf } from '../internal/formatMap.js'
import type { NativeAttachmentFormat, NativeAttachmentHost } from '../ports/nativeAttachmentHost.js'

/**
 * ⚠️ 历史遗留常量，**只对 xberg 引擎成立的巧合**：xberg 的端口 id 恰好是 `xberg-<format>`。
 * 新代码不要用它拼 id、也不要拿它判「是不是原生」（Calamine 的 xlsx 端口叫 `calamine-xlsx`，
 * builtin-text 的 txt 端口叫 `builtin-text-txt`，前缀根本对不上）。
 * 判原生身份请用 `nativeParserIdOf()` 或直接与 `route.parserId` 精确比较。
 * 保留导出只是为了不破坏既有引用。
 */
export const NATIVE_PARSER_ID_PREFIX = 'xberg-'

/**
 * 原生端口 id：`<引擎家族>-<格式>`。
 *
 * 家族从引擎版本推（见 `internal/engineVersion.ts`）：`xberg-1.5.5` → `xberg-pdf`（与历史 id 逐字节一致）、
 * `calamine-0.39.0` → `calamine-xlsx`、`builtin-text-1` → `builtin-text-txt`。
 * 这样「谁产出的正文」在 id 里就是真的，不会把 Calamine 记成 Xberg。
 */
export const nativeParserIdOf = (
  format: NativeAttachmentFormat,
  engineVersion: string,
): string => `${engineFamilyOf(engineVersion)}-${format}`

/** `xberg-pdf@xberg-1.5.5` / `calamine-xlsx@calamine-0.39.0` —— 端口 id + 引擎版本，两段都要进缓存键。 */
export const nativeParserVersionOf = (
  format: NativeAttachmentFormat,
  engineVersion: string,
): string => `${nativeParserIdOf(format, engineVersion)}@${engineVersion}`

const toPort = (host: NativeAttachmentHost, format: NativeAttachmentFormat): ParserPort => {
  // 按格式取版本：一个宿主可能同时带几种引擎（xlsx=calamine、txt=builtin-text）。
  // 缺版本 = 装配矛盾，这里直接抛（requireEngineVersionOf），不猜。
  const engineVersion = requireEngineVersionOf(host.engineVersion, format)
  return {
  parserId: nativeParserIdOf(format, engineVersion),
  parserVersion: nativeParserVersionOf(format, engineVersion),
  accepts: (file) => formatOf(file) === format,
  parse: async (input, limits) => {
    if (input.bytes.byteLength > limits.maxBytes) {
      parserFail('too-large', {
        name: input.name,
        byteLength: input.bytes.byteLength,
        maxBytes: limits.maxBytes,
      })
    }
    // 第二个参数（signal）不传：`ParserPort.parse` 没有取消通道，见 README「已知边界」
    const result = await host.parse({
      bytes: input.bytes,
      name: input.name,
      mimeType: input.mimeType,
      maxChars: limits.maxChars,
    })
    if (!result.ok) {
      parserFail(toParserErrorCode(result.code), {
        name: input.name,
        format,
        engineVersion,
        // 原码必须留下来：cancelled / native-crash 都折进了 corrupt，折完就分不清了
        reason: result.code,
        ...(result.detail ?? {}),
      })
    }
    if (result.text.length === 0 && input.bytes.byteLength > 0) {
      // 有字节却抽不出正文 = 抽取被静默吃掉（扫描版 PDF、加密容器、引擎内部吞异常）。
      // 这里**必须**抛，不能 return { text: '' } —— 空正文冒充成功是 W13-04 明确禁止的形态。
      // 注意判的是「字节非空」：0 字节的空 txt 合法，抽出来就是空串，不算失败。
      parserFail('corrupt', {
        name: input.name,
        format,
        engineVersion,
        reason: 'native-returned-empty-text',
        byteLength: input.bytes.byteLength,
      })
    }
    // 抽出后重新判预算：正文可能被展开（Excel 单元格、PDF 文本层）远超原始字节
    assertWithinParserLimits(
      { byteLength: input.bytes.byteLength, chars: result.text.length, name: input.name },
      limits,
    )
    return { text: result.text, warnings: result.warnings }
  },
  }
}

export const createNativeParserPorts = (host: NativeAttachmentHost): readonly ParserPort[] =>
  host.formats.map((format) => toPort(host, format))
