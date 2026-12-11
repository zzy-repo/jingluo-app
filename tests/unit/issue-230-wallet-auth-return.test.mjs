import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readRoute = (path) => readFileSync(new URL(`../../apps/mobile/app/${path}.tsx`, import.meta.url), 'utf8')
const wallet = readRoute('(main)/wallet')

test('the wallet sign-in CTA supplies the wallet return route', () => {
  assert.match(wallet, /onRequestLogin=\{\(\) => router\.push\('\/login\?from=\/wallet'\)\}/)
})

test('the purchase sign-in modal closes and supplies the wallet return route', () => {
  assert.match(wallet, /onConfirm=\{\(\) => \{\s*setLoginGate\(false\)\s*router\.push\('\/login\?from=\/wallet'\)\s*\}\}\s*testID="wallet-buy-login-gate"/)
})

test('login forwards the return route to two-factor verification', () => {
  const login = readRoute('(auth)/login')
  const twoFactor = readRoute('(auth)/two-factor')

  assert.match(login, /const origin = readParam\(params\.from\)/)
  assert.match(login, /router\.push\(origin === '' \? `\/two-factor\?\$\{query\}` : `\/two-factor\?\$\{query\}&from=\$\{encodeURIComponent\(origin\)\}`\)/)
  assert.match(twoFactor, /const origin = readParam\(params\.from\)/)
})

test('global session expiry preserves wallet as the login return route', () => {
  const layout = readRoute('_layout')
  assert.match(layout, /reauthOrigin\.current = currentPathname\.current === '\/wallet' \? '\/wallet' : '\/'\s*setReauthPending\(true\)/)
  assert.match(layout, /const loginHref = reauthOrigin\.current === '\/wallet' \? '\/login\?from=\/wallet' : '\/login\?from=\/'[\s\S]*router\.push\(loginHref\)/)
  assert.match(layout, /会话恢复判定为失效[^\n]+\n\s*handleSessionLost\(\)/)
})
