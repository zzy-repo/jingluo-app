import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readRoute = (route) => readFileSync(new URL(`../../apps/mobile/app/(auth)/${route}.tsx`, import.meta.url), 'utf8')

test('login forwards the encoded origin when opening password reset', () => {
  const callback = readRoute('login').match(/onForgotPassword: \(\) =>\s*(router\.push\([^\n]+\))/)?.[1]
  assert.equal(callback, "router.push(origin === '' ? '/forgot-password' : `/forgot-password?from=${encodeURIComponent(origin)}`)")
})

test('password reset reads the origin and forwards it back to login', () => {
  const source = readRoute('forgot-password')
  const callback = source.match(/onBackToLogin: \(\) =>\s*(router\.replace\([^\n]+\))/)?.[1]
  assert.equal(callback, "router.replace(origin === '' ? '/login' : `/login?from=${encodeURIComponent(origin)}`)")
  assert.ok(source.includes('const origin = readParam(params.from)'))
})
