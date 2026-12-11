import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SUB2API_ERROR_I18N_MAP, parseSub2ApiError } from '../errors.js'

describe('parseSub2ApiError', () => {
  it('parses panel envelope with reason and never exposes raw English message', () => {
    const parsed = parseSub2ApiError({
      status: 409,
      body: {
        code: 409,
        reason: 'REDEEM_CODE_LOCKED',
        message: 'secret english message from backend',
        metadata: { lock_id: 'abc' },
      },
    })

    assert.equal(parsed.kind, 'redeem')
    assert.equal(parsed.code, 'REDEEM_CODE_LOCKED')
    assert.equal(parsed.reason, 'REDEEM_CODE_LOCKED')
    assert.equal(parsed.httpStatus, 409)
    assert.equal(parsed.i18nKey, 'consumeRedeemProcessing')
    assert.equal(parsed.retryable, false)
    assert.equal(parsed.retryAfterSec, null)
    assert.equal('message' in parsed, false)
    assert.equal(JSON.stringify(parsed).includes('secret english'), false)
  })

  it('parses middleware envelope with uppercase string code', () => {
    const parsed = parseSub2ApiError({
      status: 401,
      body: {
        code: 'TOKEN_EXPIRED',
        message: 'JWT token has expired',
      },
    })

    assert.equal(parsed.kind, 'auth')
    assert.equal(parsed.code, 'TOKEN_EXPIRED')
    assert.equal(parsed.reason, null)
    assert.equal(parsed.httpStatus, 401)
    assert.equal(parsed.i18nKey, 'consumeErrUnauthorized')
    assert.equal(parsed.retryable, false)
    assert.equal('message' in parsed, false)
  })

  it('parses gateway envelope with nested error.code', () => {
    const parsed = parseSub2ApiError({
      status: 400,
      body: {
        error: {
          code: 'api_key_in_query_deprecated',
          type: 'invalid_request_error',
          message: 'API key in query string is deprecated',
        },
      },
    })

    assert.equal(parsed.kind, 'key')
    assert.equal(parsed.code, 'api_key_in_query_deprecated')
    assert.equal(parsed.reason, null)
    assert.equal(parsed.httpStatus, 400)
    assert.equal(parsed.i18nKey, 'consumeErrBadRequest')
    assert.equal(parsed.retryable, false)
    assert.equal('message' in parsed, false)
  })

  it('parses 429 with case-insensitive Retry-After header', () => {
    const parsed = parseSub2ApiError({
      status: 429,
      headers: { 'retry-after': '45' },
      body: {
        code: 'RATE_LIMITED',
        message: 'Too many requests',
      },
    })

    assert.equal(parsed.kind, 'rate_limit')
    assert.equal(parsed.i18nKey, 'consumeErrRateLimited')
    assert.equal(parsed.retryable, true)
    assert.equal(parsed.retryAfterSec, 45)
  })

  it('applies precedence: reason > string code > HTTP status > unknown', () => {
    // reason beats string code and HTTP status
    const byReason = parseSub2ApiError({
      status: 401,
      body: {
        code: 'TOKEN_EXPIRED',
        reason: 'REDEEM_CODE_USED',
      },
    })
    assert.equal(byReason.kind, 'redeem')
    assert.equal(byReason.i18nKey, 'consumeErrCardUsed')
    assert.equal(byReason.reason, 'REDEEM_CODE_USED')

    // string code beats HTTP status
    const byCode = parseSub2ApiError({
      status: 403,
      body: {
        code: 'INSUFFICIENT_BALANCE',
      },
    })
    assert.equal(byCode.kind, 'quota')
    assert.equal(byCode.i18nKey, 'consumeErrInsufficientBalance')

    // HTTP status fallback when code/reason unmapped
    const byStatus402 = parseSub2ApiError({ status: 402, body: { code: 'UNMAPPED_CODE' } })
    assert.equal(byStatus402.kind, 'quota')
    assert.equal(byStatus402.i18nKey, 'consumeErrInsufficientBalance')

    const byStatus503 = parseSub2ApiError({ status: 503, body: null })
    assert.equal(byStatus503.kind, 'server')
    assert.equal(byStatus503.i18nKey, 'consumeErrServerUnavailable')
    assert.equal(byStatus503.retryable, true)

    const byUnknown = parseSub2ApiError({ status: 418, body: 'plain text' })
    assert.equal(byUnknown.kind, 'unknown')
    assert.equal(byUnknown.i18nKey, 'consumeErrUnknown')
    assert.equal(byUnknown.retryable, false)
  })

  it('exposes complete §4.1 mapping entries in SUB2API_ERROR_I18N_MAP', () => {
    assert.equal(SUB2API_ERROR_I18N_MAP.USER_INACTIVE.i18nKey, 'consumeErrAccountDisabled')
    assert.equal(SUB2API_ERROR_I18N_MAP.API_KEY_QUOTA_EXHAUSTED.kind, 'quota')
    assert.equal(SUB2API_ERROR_I18N_MAP.REDEEM_CODE_NOT_FOUND.i18nKey, 'consumeErrCardNotFound')
    assert.equal(SUB2API_ERROR_I18N_MAP.REDEEM_CODE_EXPIRED.i18nKey, 'consumeErrCardNotFoundOrExpired')
    assert.equal(SUB2API_ERROR_I18N_MAP.INTERNAL_ERROR.retryable, true)
  })
})
