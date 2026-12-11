/**
 * 选路：`auto` / `native` / `fallback` 三种请求 → 一组真正参与的 `ParserPort`。
 *
 * 三种请求的**失败语义**是故意不同的：
 *   · `fallback`  —— 调用方明确要旧路径（SDK 关闭就是这个意思）：无条件照办，一个原生端口都不进表；
 *   · `native`    —— 调用方明确要原生：没登记宿主**直接构造失败**并指名缺什么，绝不静默降级
 *                    （静默降级会让「我打开了原生解析」这件事永远验证不出来）；
 *   · `auto`      —— 有宿主就用原生、没有就降级，但**必发一条 diagnostic**，不静默。
 *
 * 原生端口的排序在降级之前：原生能接的格式（pdf / xlsx / pptx / md）先归原生，
 * 接不了的（例如宿主只声明了 pdf，而用户塞了 docx）自然落到后面的降级端口。
 */
import type { ParserPort } from '@jingluo/contracts/attachments'

import type { AttachmentParserDiagnostic, AttachmentParserOptions } from '../types.js'
import { createNativeParserPorts } from './native.js'
import { createFallbackParserPorts, FALLBACK_ENGINE_VERSION } from './wasm-or-js.js'

export type ParserSelection = {
  readonly mode: 'native' | 'fallback'
  /** 实际交给 `createParserRegistry` 的顺序表 */
  readonly parsers: readonly ParserPort[]
  readonly engineVersion: string
}

export const selectParsers = (options: AttachmentParserOptions): ParserSelection => {
  const fallback = createFallbackParserPorts(options.fallback)
  const host = options.host ?? null
  const requested = options.mode ?? 'auto'
  const emit = (diagnostic: AttachmentParserDiagnostic): void => {
    options.onDiagnostic?.(diagnostic)
  }

  if (requested === 'fallback') {
    emit({
      event: 'selected',
      mode: 'fallback',
      detail: { requested, reason: 'mode=fallback', engineVersion: FALLBACK_ENGINE_VERSION },
    })
    return { mode: 'fallback', parsers: fallback, engineVersion: FALLBACK_ENGINE_VERSION }
  }

  if (host === null) {
    if (requested === 'native') {
      throw new Error(
        'attachment-sdk: mode=native 但没有任何原生宿主登记（registerNativeAttachmentHost）。' +
          '显式要原生却拿不到原生，属于装配错误：请改为 auto / fallback，或先登记宿主。',
      )
    }
    emit({
      event: 'native-unavailable',
      mode: 'fallback',
      detail: { requested, reason: 'no-host', engineVersion: FALLBACK_ENGINE_VERSION },
    })
    return { mode: 'fallback', parsers: fallback, engineVersion: FALLBACK_ENGINE_VERSION }
  }

  const native = createNativeParserPorts(host)
  if (native.length === 0) {
    // 登记了宿主却一个格式都不声明：不是「没有原生能力」，是装配写错了。宁可炸，也不要
    // 悄悄退化成 fallback —— 那会让登记方以为自己生效了。
    throw new Error(
      'attachment-sdk: 原生宿主 formats 为空。宿主必须如实声明它能处理的格式；' +
        '一种都处理不了就不该登记（不登记 = 走降级路径）。',
    )
  }
  emit({
    event: 'selected',
    mode: 'native',
    detail: { requested, engineVersion: host.engineVersion, formats: native.length },
  })
  return {
    mode: 'native',
    parsers: [...native, ...fallback],
    engineVersion: host.engineVersion,
  }
}
