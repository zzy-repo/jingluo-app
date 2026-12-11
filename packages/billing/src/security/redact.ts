/**
 * 卡密/订单脱敏工具、HTTPS 支付链接校验与生产支付端口守卫。
 *
 * 零平台依赖（纯 ESNext）：不使用 DOM `URL` 全局对象。
 */
import type { CheckoutPort } from '../ports.js'

const MASK_PREFIX = '••••'

export class InvalidPayUrlError extends Error {
  constructor(message = 'invalid https pay url') {
    super(message)
    this.name = 'InvalidPayUrlError'
  }
}

export class FakeCheckoutPortForbiddenError extends Error {
  constructor(message = 'fake checkout port is forbidden in production') {
    super(message)
    this.name = 'FakeCheckoutPortForbiddenError'
  }
}

const maskTail4 = (raw: string): string => {
  const trimmed = raw.trim()
  if (trimmed.length <= 4) {
    return MASK_PREFIX
  }
  return `${MASK_PREFIX}${trimmed.slice(-4)}`
}

export const maskCardTail4 = (cardNo: string): string => maskTail4(cardNo)

export const maskOrderTail4 = (orderId: string): string => maskTail4(orderId)

export const requireHttpsPayUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    throw new InvalidPayUrlError('pay url must not be empty or contain whitespace')
  }
  if (!trimmed.startsWith('https://')) {
    throw new InvalidPayUrlError('pay url must use https:// scheme')
  }

  const afterScheme = trimmed.slice('https://'.length)
  let authorityEnd = afterScheme.length
  for (let i = 0; i < afterScheme.length; i += 1) {
    const ch = afterScheme[i]
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i
      break
    }
  }

  const authority = afterScheme.slice(0, authorityEnd)
  if (authority.length === 0) {
    throw new InvalidPayUrlError('pay url must include a non-empty host')
  }
  if (authority.includes('@')) {
    throw new InvalidPayUrlError('pay url must not embed credentials')
  }

  const host = authority.startsWith('[')
    ? authority.slice(0, authority.indexOf(']') + 1)
    : authority.split(':')[0]
  if (host.length === 0) {
    throw new InvalidPayUrlError('pay url must include a valid host')
  }

  return trimmed
}

export const assertProductionCheckoutPort = (port: CheckoutPort): void => {
  if (port.isFake === true) {
    throw new FakeCheckoutPortForbiddenError()
  }
}
