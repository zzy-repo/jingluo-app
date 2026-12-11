/**
 * 降级路径：仓内既有实现（`DEFAULT_PARSERS` = docx / doc / pdf / txt）。
 *
 * 「降级」不是「关掉优化」，而是**回到今天线上跑的那套解析器**：
 *   · docx 真实现（fflate 解 zip + document.xml 抽正文，packages/infrastructure/src/parsers/docx.ts）；
 *   · doc 真实现（有界 CFB / Word 97–2003 主正文）；
 *   · pdf 目前是 `no-capability` 桩（pdf.ts:70-76，`parserVersion: 'pdf@0'`）—— 如实失败，不造假；
 *   · txt 真实现（txt.ts）。
 * 因此 `mode:'fallback'` 的行为与「没有本 SDK 时」逐字节一致，这是可回滚的定义。
 *
 * 文件名里的 `wasm-or-js` 是**出口名**而不是现状描述：本包只保证「不走原生时用这套」，
 * 将来把 docx/pdf 换成 WASM 形态（同一个 `ParserPort` 契约）时，改这里即可，上层零改动。
 */
import type { ParserPort } from '@jingluo/contracts/attachments'
import { DEFAULT_PARSERS } from '@jingluo/infrastructure/parsers'

/** 降级路径的「引擎版本」，进 `AttachmentParser.engineVersion`（诊断用，不参与缓存键 —— 缓存键由各端口自己的 parserVersion 决定）。 */
export const FALLBACK_ENGINE_VERSION = 'repo-js@1'

export const createFallbackParserPorts = (
  parsers: readonly ParserPort[] = DEFAULT_PARSERS,
): readonly ParserPort[] => parsers
