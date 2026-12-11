// [layer: unit | 依赖: 无（纯函数，不装 RN） | 耗时: <5s]
//
// ACC-01（P2）：`settings/public` 拉取失败时，`flagsOf` 把「不知道」压成 `emailVerifyEnabled: false`，
// 注册页于是把验证码栏收掉；而服务端 `email_verify_enabled: true` 且缺码直接 400
// `EMAIL_VERIFY_REQUIRED` —— 用户看不到输入框、也没地方填，注册 100% 失败并被告知
// 「提交的内容不符合要求」（`audit/domains/01-accounts.md` ACC-01）。
//
// 语义口径（与本文件被测模块的文件头铁律一致）：**只有服务端明确给 `false` 才收掉验证码栏**；
// 没读到 / 字段缺失 / 非布尔 = `unknown` ⇒ **保守展示验证码栏**，校验也照旧要求验证码。
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-email-verify-unknown.test.mjs --no-record
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const flags = await loadTsModule('apps/mobile/src/presentation/accounts/authFlagsModel.ts')

const okOutcome = (value) => ({ kind: 'ok', value })

test('[1] 拉取失败 → 仍是 unknown，且验证码栏照常渲染（不再压成 false）', () => {
  const failed = flags.flagsOf(null)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.emailVerify, 'unknown', '拿不到开关就是「不知道」，不能写成 notRequired')
  assert.equal(failed.emailVerifyEnabled, true, 'unknown 必须保守展示验证码栏')
  // 负向对照：这正是修复前的值（false = 收掉验证码栏 = 注册必失败）
  assert.notEqual(failed.emailVerifyEnabled, false)

  const failedResult = flags.flagsOf({ kind: 'failed' })
  assert.equal(failedResult.status, 'failed')
  assert.equal(failedResult.emailVerifyEnabled, true, '请求失败（网络/5xx）同样按「不知道」处理')
})

test('[2] 服务端明确 false → notRequired，验证码栏不渲染', () => {
  const loaded = flags.flagsOf(
    okOutcome({ registrationOpen: true, emailVerificationRequired: false, raw: { email_verify_enabled: false } }),
  )
  assert.equal(loaded.status, 'loaded')
  assert.equal(loaded.emailVerify, 'notRequired')
  assert.equal(loaded.emailVerifyEnabled, false)
})

test('[3] 服务端明确 true → required，验证码栏渲染', () => {
  const loaded = flags.flagsOf(
    okOutcome({ registrationOpen: true, emailVerificationRequired: true, raw: { email_verify_enabled: true } }),
  )
  assert.equal(loaded.emailVerify, 'required')
  assert.equal(loaded.emailVerifyEnabled, true)
})

test('[4] 读到了但字段缺失 / 非布尔 → unknown（保守展示），只认真正的 false', () => {
  const missing = flags.flagsOf(
    okOutcome({ registrationOpen: true, emailVerificationRequired: null, raw: { registration_enabled: true } }),
  )
  assert.equal(missing.emailVerify, 'unknown')
  assert.equal(missing.emailVerifyEnabled, true)

  const stringy = flags.flagsOf(
    okOutcome({ registrationOpen: true, emailVerificationRequired: null, raw: { email_verify_enabled: 'false' } }),
  )
  assert.equal(stringy.emailVerify, 'unknown', '字符串 "false" 不算明确表态')
  assert.equal(stringy.emailVerifyEnabled, true)
})

test('[5] IDLE 初值：三态起点是 unknown（首帧就按「要验证码」渲染，等异步结果再收）', () => {
  assert.equal(flags.IDLE_AUTH_FLAGS.emailVerify, 'unknown')
  assert.equal(flags.IDLE_AUTH_FLAGS.emailVerifyEnabled, true)
})
