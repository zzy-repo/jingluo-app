import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

test('register 190 acceptance: flag gating and exact copy/length', async () => {
  const flags = await loadTsModule('apps/mobile/src/presentation/accounts/authFlagsModel.ts')
  const outcome = (raw) =>
    flags.flagsOf({ kind: 'ok', value: { registrationOpen: null, emailVerificationRequired: null, raw } })
  assert.equal(outcome({ email_verify_enabled: true }).emailVerifyEnabled, true)
  assert.equal(outcome({ email_verify_enabled: false }).emailVerifyEnabled, false)

  const [screen, i18n] = await Promise.all([
    readFile(new URL('../../apps/mobile/src/presentation/accounts/RegisterScreen.tsx', import.meta.url), 'utf8'),
    loadTsModule('src/i18n/fragments/w14-02.ts'),
  ])
  assert.match(screen, /emailVerifyEnabled \? \(/)
  assert.match(screen, /maxLength=\{8\}/)
  assert.equal(i18n.zh['auth.card.sendCode'], '发送验证码')
})
