import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { buildRedeemLocalKey, sha256Hex } from '../security/idempotencyKey.js'
import {
  FakeCheckoutPortForbiddenError,
  InvalidPayUrlError,
  assertProductionCheckoutPort,
  maskCardTail4,
  maskOrderTail4,
  requireHttpsPayUrl,
} from '../security/redact.js'
import type { CheckoutPort, CryptoHashPort } from '../ports.js'

test('sha256Hex matches FIPS 180-4 test vectors and multi-byte UTF-8', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  )
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  )
  assert.equal(
    sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  )

  const utf8Samples = ['经络支付', '经络支付😀2026', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64)]
  for (const sample of utf8Samples) {
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex')
    assert.equal(sha256Hex(sample), expected, `mismatch for UTF-8 sample: ${sample}`)
  }
})

test('S4: buildRedeemLocalKey is deterministic, irreversible, supports CryptoHashPort, and leaks no card substring', () => {
  const rawCard = 'ABCD-1234-EFGH-5678'
  const key1 = buildRedeemLocalKey(rawCard)
  const key2 = buildRedeemLocalKey(`  ${rawCard}  `)

  assert.equal(key1, key2)
  assert.ok(key1.startsWith('redeem:h:'))
  assert.match(key1, /^redeem:h:[0-9a-f]{16}$/)

  const lowerKey = key1.toLowerCase()
  const lowerCard = rawCard.toLowerCase()
  for (let i = 0; i <= lowerCard.length - 4; i += 1) {
    const sub = lowerCard.slice(i, i + 4)
    assert.equal(lowerKey.includes(sub), false, `key leaked substring "${sub}"`)
  }

  const customHash: CryptoHashPort = {
    sha256Hex: (input) => {
      assert.equal(input, rawCard)
      return '0123456789abcdefdeadbeefcafebabe'
    },
  }
  assert.equal(buildRedeemLocalKey(` ${rawCard}\n`, customHash), 'redeem:h:0123456789abcdef')

  assert.throws(() => buildRedeemLocalKey(''), /empty card code/)
  assert.throws(() => buildRedeemLocalKey('   \t\n '), /empty card code/)
})

test('maskCardTail4 and maskOrderTail4 only reveal tail 4 characters', () => {
  assert.equal(maskCardTail4('ABCD-1234-EFGH-5678'), '••••5678')
  assert.equal(maskCardTail4('  ABCD-1234-EFGH-5678  '), '••••5678')
  assert.equal(maskCardTail4('1234'), '••••')
  assert.equal(maskCardTail4('12'), '••••')
  assert.equal(maskCardTail4(''), '••••')

  assert.equal(maskOrderTail4('ORD-2026-9988'), '••••9988')
  assert.equal(maskOrderTail4('9988'), '••••')
  assert.equal(maskOrderTail4('99'), '••••')
  assert.equal(maskOrderTail4('   '), '••••')
})

test('S1: requireHttpsPayUrl enforces strict HTTPS without credentials or whitespace', () => {
  assert.equal(
    requireHttpsPayUrl('https://shop.example.com/pay?id=1'),
    'https://shop.example.com/pay?id=1',
  )
  assert.equal(
    requireHttpsPayUrl('  https://shop.example.com/pay?id=1#done  '),
    'https://shop.example.com/pay?id=1#done',
  )
  assert.equal(
    requireHttpsPayUrl('https://shop.example.com/pay?email=a@b.com'),
    'https://shop.example.com/pay?email=a@b.com',
  )

  const invalidUrls = [
    '',
    '   ',
    'http://shop.example.com/pay?id=1',
    'javascript:alert(1)',
    'https://user:pass@shop.example.com/pay',
    'https://user@shop.example.com/pay',
    'https://shop.example.com/pay id=1',
    'https://shop.example.com/pay\tid=1',
    'https://',
    'https:///pay',
    'https://?id=1',
    'https://#frag',
    'ftp://shop.example.com/pay',
  ]
  for (const url of invalidUrls) {
    assert.throws(
      () => requireHttpsPayUrl(url),
      InvalidPayUrlError,
      `expected InvalidPayUrlError for "${url}"`,
    )
  }
})

test('S1: assertProductionCheckoutPort blocks fake checkout ports and allows real ports', () => {
  const fakePort: CheckoutPort = {
    isFake: true,
    async openCheckout() {
      return { opened: true }
    },
  }
  const realPortImplicit: CheckoutPort = {
    async openCheckout() {
      return { opened: true }
    },
  }
  const realPortExplicit: CheckoutPort = {
    isFake: false,
    async openCheckout() {
      return { opened: true }
    },
  }

  assert.throws(() => assertProductionCheckoutPort(fakePort), FakeCheckoutPortForbiddenError)
  assert.doesNotThrow(() => assertProductionCheckoutPort(realPortImplicit))
  assert.doesNotThrow(() => assertProductionCheckoutPort(realPortExplicit))
})
