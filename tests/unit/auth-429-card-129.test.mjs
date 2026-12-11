// [layer: unit | 依赖: 无（纯函数，不装 RN） | 耗时: <5s]
//
// #129 第 3 条：429 文案「请 N 秒后再试」。回归：设置页内嵌登录 / 注册卡（`AccountAuthCard`，用户真实走的那条路）
// 渲染 `t(errorKey)` 时**没带参数**，字面「请 {seconds} 秒后再试」直接上屏（8103 实跑发现）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/auth-429-card-129.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const login = await loadTsModule('apps/mobile/src/presentation/accounts/loginViewModel.ts')
const i18n = await loadTsModule('apps/mobile/src/presentation/accounts/authI18n.ts')

test('[1] 登录 429：键 + 参数一起渲染 → 「30 秒」，不含占位符；负向对照：不带参数就是字面 {seconds}', () => {
  const state = { ...login.createLoginState(), errorCategory: 'rateLimited', rateLimitSeconds: 30 }
  const t = i18n.createAuthTranslator('zh')
  const key = login.loginErrorCopyKey(state)
  assert.equal(key, 'auth.error.rateLimitedIn')
  assert.equal(t(key, login.loginErrorParams(state)), '操作太频繁，请 30 秒后再试')
  // 负向对照：这正是修复前卡片的写法
  assert.match(t(key), /\{seconds\}/)
})

test('[1] 缺 Retry-After 的 429（秒数 = 60 回退）与非 429 失败：前者 60 秒，后者不带倒计时文案', () => {
  const t = i18n.createAuthTranslator('zh')
  const fallback = { ...login.createLoginState(), errorCategory: 'rateLimited', rateLimitSeconds: 60 }
  assert.equal(t(login.loginErrorCopyKey(fallback), login.loginErrorParams(fallback)), '操作太频繁，请 60 秒后再试')
  const other = { ...login.createLoginState(), errorCategory: 'invalidCredentials', rateLimitSeconds: null }
  assert.doesNotMatch(t(login.loginErrorCopyKey(other), login.loginErrorParams(other)), /秒/)
})

test('[2] AccountAuthCard 两处错误条都带参渲染（防回退）', () => {
  const src = readFileSync('apps/mobile/src/presentation/accounts/AccountAuthCard.tsx', 'utf8')
  assert.match(src, /t\(errorKey, registering \? \{\} : loginErrorParams\(loginView\)\)/)
  assert.match(src, /t\(sendCodeErrorKey, sendCodeErrorParams\(registerView\)\)/)
})
