// [layer: unit | 依赖: 无（纯 Node；清单端口是本地替身，不连网 / 不碰 RN） | 耗时: <1s]
//
// 强制更新版本门槛（requiredVersionCode）+ 登录落点迁移（/profile 移除）。
//
//   §1 比较：相等 / 更低 / 更高；服务端字段缺失、非数字、脏值一律不拦；本机版本号非法不拦；
//   §2 编排：清单里有 forced 且版本号更高 → 拦；拉取失败 / 超时 / 清单脏 / 非 Android → 放行；
//   §3 壳：`ShellRuntime` 带 `updateGate`，`readOnly` 仍是 boolean；根布局渲染不可关闭的弹窗；
//   §4 路由：登录 / 注册 / 两步验证不再跳 `/profile`，`(auth)/profile.tsx` 已删除，全仓无残留。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w16-required-version-gate.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// 统一成 LF 再判：Windows 工作区里部分文件是 `i/lf w/crlf`（`git ls-files --eol apps/mobile/app/_layout.tsx`
// 就是 `w/crlf`），源码形状断言不该因为检出时的换行符而在 Win 上红、在 CI 上绿。
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const version = await loadTsModule('src/features/updates/requiredVersion.ts')
const runtime = await loadTsModule('apps/mobile/src/shell/updateGateRuntime.ts')

const { evaluateRequiredVersion, parseRequiredVersionCode, confirmForcedUpdate } = version
const { checkStartupUpdateGate, NO_UPDATE_GATE, defaultChannelForVersion } = runtime

// ───────────────────────────────────────────── §1 比较

test('§1 相等 → 放行（已经是要求的那一版）', () => {
  const verdict = evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: 47 })
  assert.equal(verdict.blocked, false)
  assert.equal(verdict.reason, 'up-to-date')
})

test('§1 服务端要求更低 → 放行', () => {
  const verdict = evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: 40 })
  assert.equal(verdict.blocked, false)
  assert.equal(verdict.reason, 'up-to-date')
})

test('§1 服务端要求更高 → 拦，并带出目标版本号', () => {
  const verdict = evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: 48 })
  assert.equal(verdict.blocked, true)
  assert.equal(verdict.reason, 'update-required')
  assert.equal(verdict.requiredVersionCode, 48)
})

test('§1 数字字符串按数字比较（JSON 配置里常见 "48"），前后空白可容忍', () => {
  assert.equal(evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: '48' }).blocked, true)
  assert.equal(evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: ' 48 ' }).blocked, true)
  assert.equal(evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: '47' }).blocked, false)
})

test('§1 服务端字段缺失 / 非数字 / 脏值 → 一律放行（宁可不拦也不误锁）', () => {
  const dirty = [
    undefined,
    null,
    '',
    '   ',
    'abc',
    '48abc',
    '4.8',
    '0x30',
    '-5',
    '1e3',
    NaN,
    Infinity,
    -Infinity,
    0,
    -1,
    48.5,
    Number.MAX_SAFE_INTEGER + 1,
    {},
    [],
    [48],
    true,
    () => 99,
  ]
  for (const raw of dirty) {
    const verdict = evaluateRequiredVersion({ installedVersionCode: 47, requiredVersionCode: raw })
    assert.equal(verdict.blocked, false, `requiredVersionCode=${String(raw)} 必须放行`)
    assert.equal(verdict.reason, 'required-missing')
    assert.equal(verdict.requiredVersionCode, null)
    assert.equal(parseRequiredVersionCode(raw), null)
  }
})

test('§1 本机版本号非法（没注入 / 被改坏）→ 放行：读不出本机版本不是「你必须升级」的证据', () => {
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, 47.5, '47', {}]) {
    const verdict = evaluateRequiredVersion({ installedVersionCode: bad, requiredVersionCode: 9999 })
    assert.equal(verdict.blocked, false, `installed=${String(bad)} 必须放行`)
    assert.equal(verdict.reason, 'installed-invalid')
  }
})

test('§1 闸门没判 forced 时，数字再大也不拦（档位是「是否强制」的唯一开关）', () => {
  const verdict = confirmForcedUpdate({
    gate: { readOnly: false, requiredVersionCode: 999 },
    installedVersionCode: 47,
  })
  assert.equal(verdict.blocked, false)
})

test('§1 闸门判 forced 但版本号缺失 / 不高于本机 → 不拦（两处必须同时成立）', () => {
  assert.equal(
    confirmForcedUpdate({ gate: { readOnly: true, requiredVersionCode: null }, installedVersionCode: 47 }).blocked,
    false,
  )
  assert.equal(
    confirmForcedUpdate({ gate: { readOnly: true, requiredVersionCode: 47 }, installedVersionCode: 47 }).blocked,
    false,
  )
  assert.equal(
    confirmForcedUpdate({ gate: { readOnly: true, requiredVersionCode: 48 }, installedVersionCode: 47 }).blocked,
    true,
  )
})

// ───────────────────────────────────────────── §2 编排（假清单端口，不连网）

const SHA = 'b'.repeat(64)
const T = 1_760_000_000_000

const row = ({ versionCode = 48, tier = 'forced' } = {}) => ({
  version: `2.0.${versionCode}`,
  versionCode,
  changes: ['修复若干问题'],
  size: 12 * 1024 * 1024,
  file: `apk/app-${versionCode}.apk`,
  buildType: 'stable',
  artifactVariant: 'standard',
  sha256: SHA,
  ...(tier === null ? {} : { updateTier: tier }),
})

const portOf = (impl) => ({ fetch: impl })
const okPort = (rows) => portOf(async () => ({ rows, base: 'https://example.invalid' }))

/**
 * 编排结果是 `{ gate, checked }` 两件事：闸门（拦不拦）与「这次到底查成了没有」。
 * 下面绝大多数断言只关心闸门，所以这里拆出一个只返回 gate 的壳；`checkedOf` 留给专测用。
 */
const checkResult = (port, overrides = {}) =>
  checkStartupUpdateGate({
    port,
    installedVersionCode: 47,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: () => T,
    ...overrides,
  })

const check = (port, overrides = {}) => checkResult(port, overrides).then((result) => result.gate)

const checkedOf = (port, overrides = {}) => checkResult(port, overrides).then((result) => result.checked)

test('§2 清单里有 forced 且版本号高于本机 → 拦，带出目标版本与说明', async () => {
  const gate = await check(okPort([row({ versionCode: 48 })]))
  assert.equal(gate.forced, true)
  assert.equal(gate.requiredVersionCode, 48)
  assert.equal(gate.requiredVersionName, '2.0.48')
  assert.deepEqual([...gate.changes], ['修复若干问题'])
  assert.equal(gate.size, 12 * 1024 * 1024)
})

test('§2 本机版本号等于 / 高于清单里的版本 → 不拦', async () => {
  assert.equal((await check(okPort([row({ versionCode: 47 })]))).forced, false)
  assert.equal((await check(okPort([row({ versionCode: 40 })]))).forced, false)
})

test('§2 清单是 normal / soft 档 → 不拦（soft 是可关闭的提示，不是门禁）', async () => {
  assert.equal((await check(okPort([row({ tier: 'normal' })]))).forced, false)
  assert.equal((await check(okPort([row({ tier: 'soft' })]))).forced, false)
  assert.equal((await check(okPort([row({ tier: null })]))).forced, false)
})

test('§2 拉取失败（连不上 / 抛非 Error / 清单脏）→ 放行', async () => {
  const failures = [
    async () => {
      throw new Error('network down')
    },
    async () => {
      throw 'plain string'
    },
    async () => {
      throw new Error('INVALID_MANIFEST: bad json')
    },
    async () => null,
    async () => ({ rows: null, base: 'x' }),
  ]
  for (const impl of failures) {
    const gate = await check(portOf(impl))
    assert.equal(gate.forced, false)
    assert.equal(gate, NO_UPDATE_GATE)
  }
})

test('§2 「放行」要分两种：查过了没更新 = checked:true；没查成 = checked:false（用户得知道「没查过」）', async () => {
  assert.equal(await checkedOf(okPort([row({ versionCode: 47 })])), true)
  assert.equal(await checkedOf(okPort([row({ tier: 'normal' })])), true)
  assert.equal(
    await checkedOf(
      portOf(async () => {
        throw new Error('network down')
      })
    ),
    false
  )
  assert.equal(
    await checkedOf(
      portOf(async () => {
        throw new Error('INVALID_MANIFEST: bad json')
      })
    ),
    false
  )
})

test('§2 拉取超时 → 放行，且请求被真的 abort（不是先返回、请求还在跑）', async () => {
  let aborted = false
  const hanging = portOf(
    (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      }),
  )
  const gate = await check(hanging, {
    // 假计时器：立即触发，免得单测真等 2.5 秒
    setTimeoutFn: (handler) => {
      queueMicrotask(handler)
      return 1
    },
    clearTimeoutFn: () => undefined,
  })
  assert.equal(gate.forced, false)
  assert.equal(aborted, true)
})

test('§2 非 Android 平台 → 不拦（网页 / iOS 刷新即最新，不许锁）', async () => {
  for (const platform of ['web', 'ios']) {
    assert.equal((await check(okPort([row()]), { platform })).forced, false, platform)
  }
})

test('§2 本机 versionCode 非法 → 不拦', async () => {
  for (const installedVersionCode of [0, -1, NaN, 1.5]) {
    assert.equal((await check(okPort([row()]), { installedVersionCode })).forced, false)
  }
})

test('§2 端口同步抛错也不外泄（永不抛）', async () => {
  const port = {
    fetch: () => {
      throw new Error('sync boom')
    },
  }
  assert.equal((await check(port)).forced, false)
})

test('§2 渠道默认值：版本名带 - 视为预发布，其余稳定', () => {
  assert.equal(defaultChannelForVersion('1.4.0-beta.10'), 'prerelease')
  assert.equal(defaultChannelForVersion('1.4.0'), 'stable')
  assert.equal(defaultChannelForVersion(''), 'stable')
})

// ───────────────────────────────────────────── §3 壳接线（源码形状）

test('§3 ShellRuntime 增加 updateGate，readOnly 仍是 boolean（语义不变）', () => {
  const providers = read('apps/mobile/src/shell/providers.tsx')
  assert.match(providers, /readonly readOnly: boolean/)
  assert.match(providers, /readonly updateGate: ShellUpdateGate/)
})

test('§3 根布局：门禁命中并入 readOnly，且在根部渲染 ForcedUpdateDialog', () => {
  const layout = read('apps/mobile/app/_layout.tsx')
  assert.match(layout, /useStartupUpdateGate\(\)/)
  assert.match(layout, /readOnly: gateReadOnly \|\| updateGate\.forced/)
  assert.match(layout, /<ForcedUpdateDialog\s*\/>/)
  // `\r?\n`：即便有人把归一化去掉，这条也要能吃下 CRLF（`_layout.tsx` 在工作区里是 w/crlf）
  assert.match(layout, /\r?\n\s+updateGate,\r?\n/)
})

test('§3 弹窗：不可关闭，复用 ui-native 的 UpdateDialog', () => {
  const dialog = read('apps/mobile/src/shell/ForcedUpdateDialog.tsx')
  assert.match(dialog, /dismissible=\{false\}/)
  assert.match(dialog, /if \(!updateGate\.forced\)\s*\{\s*return null/)
})

test('§3 门禁编排与比较模块不依赖 react / react-native / expo（可被 node 直接单测）', () => {
  for (const rel of ['src/features/updates/requiredVersion.ts', 'apps/mobile/src/shell/updateGateRuntime.ts']) {
    assert.doesNotMatch(read(rel), /from ['"](react|react-native|expo)/, rel)
  }
})

// ───────────────────────────────────────────── §4 /profile 迁移

const walk = (dir, out = []) => {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.git', '.expo', 'dist', 'build'].includes(name)) {
      continue
    }
    const full = path.join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) {
      walk(full, out)
    } else if (/\.(ts|tsx|mjs)$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

// SET-1（`e7bc70b1`）：落点不再写死 `/settings/account` —— 从聊天页「会话已过期 → 重新登录」
// 或钱包门禁发起登录的用户，成功后必须回到**发起那一屏**，否则得自己退回去。
// 缺省落点仍是 `/settings/account`（设置 → 账号 那一行入口的老行为），由 `signedInHrefOf` 保证。
test('§4 登录 / 两步验证登录成功 → dismissTo(signedInHrefOf(origin))，缺省落点仍是 /settings/account，不再指向 /profile', async () => {
  for (const rel of ['login', 'two-factor']) {
    const source = read(`apps/mobile/app/(auth)/${rel}.tsx`)
    // 路由层把 origin（`/login?from=/wallet`）原样交给控制器，再由 signedInHrefOf 收口
    assert.match(
      source,
      /onSignedIn: \(destination[^)]*\)\s*=>\s*router\.dismissTo\(signedInHrefOf\(destination \?\? \{ origin \}\)(?: as Href)?\)/,
      rel
    )
    assert.match(source, /signedInHrefOf/, `${rel}: 落点必须经 signedInHrefOf 收口（防开放重定向）`)
    assert.doesNotMatch(source, /['"`]\/profile/, rel)
  }
  // 「缺省 = /settings/account」不是注释里的承诺，读实现并**真跑一遍**
  const { signedInHrefOf, DEFAULT_SIGNED_IN_HREF } = await loadTsModule(
    'apps/mobile/src/presentation/accounts/authScreenControllers.ts'
  )
  assert.equal(DEFAULT_SIGNED_IN_HREF, '/settings/account', '缺省落点必须仍是账号页')
  assert.equal(signedInHrefOf(), '/settings/account', '不给 origin（账户页入口）→ 回缺省')
  assert.equal(signedInHrefOf({ origin: '' }), '/settings/account')
  assert.equal(signedInHrefOf({ origin: '/wallet' }), '/wallet', 'SET-1 核心：发起屏是钱包页 → 回钱包页')
  assert.equal(signedInHrefOf({ origin: 'https://evil.example/x' }), '/settings/account', '站外地址一律回缺省')
  assert.equal(signedInHrefOf({ origin: '//evil.example/x' }), '/settings/account', '协议相对地址也回缺省')
})

// 注册不属于「登录成功 → 账号页」：基准 `92b87a24:src/components/auth/AuthGate.tsx:228`
// 两个入口都传 `{ autoSignIn: false }`，注册成功不建会话、回登录表单（#133，e55ee99）。
// 旧断言（823a141 时代）把 register 和 login 并在一起要求 dismissTo 账号页，与基准相反。
test('§4 注册成功 → 回登录表单（replace /login，不建会话），不再指向 /profile，也不 dismissTo 账号页', () => {
  // 去掉注释再判：路由文件的说明注释里会引用被弃用的写法
  const source = read('apps/mobile/app/(auth)/register.tsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.match(source, /onRegistered: \(\{ email \}\) =>\s*router\.replace\(`\/login\?email=\$\{encodeURIComponent\(email\)\}&notice=registerDone`\)/)
  assert.doesNotMatch(source, /onSignedIn/)
  assert.doesNotMatch(source, /dismissTo\('\/settings\/account'\)/)
  assert.doesNotMatch(source, /['"`]\/profile/)
})

test('§4 (auth)/profile.tsx 已删除，且 app/ 与 src/ 下没有任何 /profile 路由引用', () => {
  assert.equal(existsSync(path.join(ROOT, 'apps/mobile/app/(auth)/profile.tsx')), false)
  const files = [...walk(path.join(ROOT, 'apps/mobile/app')), ...walk(path.join(ROOT, 'apps/mobile/src'))]
  const offenders = files.filter((file) => /(['"`])\/profile(\1|[/?])|<Link[^>]*href=["']\/profile/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(offenders, [])
})

test('§4 落点路由真实存在（(main)/settings/[page].tsx 承接 /settings/account）', () => {
  const file = path.join(ROOT, 'apps/mobile/app/(main)/settings/[page].tsx')
  assert.equal(existsSync(file), true)
  const source = readFileSync(file, 'utf8')
  assert.match(source, /'account'/)
})
