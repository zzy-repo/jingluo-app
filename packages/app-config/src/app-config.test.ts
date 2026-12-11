// `@jingluo/app-config` 的**独立验证**（Issue #19 验收项 1 / 3 / 4）。
//
// 它守的是三件事，一件都不靠「别的包/别的目录能跑」来间接证明：
//
//   1. **缺值口径**：不注入任何全局时，`getAppConfig()` 返回全空 / 0 / false，各访问器都不抛错；
//   2. **注入生效**：`globalThis.__ENDPOINTS__` 等五个构建期全局真的被读走 —— 包括 `false` / `0`
//      这两个「假值但不是缺值」的边界（`internalBuild: false` 被 `||` 兜底成 true 是这里的经典 bug）；
//   3. **导出面**：`index.ts` 的运行时导出「不多不少」，`package.json#exports` 只开 `.` 一个入口，
//      内部实现（`runtime.ts` / `schema.ts`）不出现在 exports 上（禁 deep import）。
//
// 运行：`node --test`（本包 `pnpm test`）。本文件不参与 `tsc -p` 的类型检查（见 tsconfig.json 注释：
// 它要 `node:module` 的 `registerHooks` 类型，@types/node 20.9.2 还没有），只做运行时断言。

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 包根（src/ → ..） */
const PKG_DIR = path.resolve(HERE, '..')
const readText = (relativePath) => readFileSync(path.join(PKG_DIR, relativePath), 'utf8')

// Node 只剥离类型、不改写说明符：源码里写 `./runtime.js`（TS NodeNext 的硬要求），磁盘上只有
// `runtime.ts`。这个 hook 把相对说明符的 `.js` 落到同名 `.ts`，口径与 tests/helpers/dom-env.mjs
// 的 resolveTypescript 一致。必须在**动态** import 之前装好：静态 import 会被提升到 hook 之前求值。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
      const candidate = fileURLToPath(new URL(specifier, context.parentURL)).replace(/\.js$/, '.ts')
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const index = await import('./index.ts')

/** `runtime.ts` 里唯一带「出厂默认值」的字段（与旧壳 rspack / 新壳 babel 同一个值）。 */
const DEFAULT_API_ORIGIN = 'https://api.deepseek.com'

/** 本包只该看见的五个构建期全局。 */
const BUILD_GLOBALS = ['__ENDPOINTS__', '__API_ORIGIN__', '__INTERNAL_BUILD__', '__APP_VERSION__', '__APP_VERSION_CODE__']

const G = globalThis as unknown as Record<string, unknown>

/** 清掉全部注入值，回到「构建期全局一个都没有」的状态。 */
const clearInjection = () => {
  for (const key of BUILD_GLOBALS) {
    delete G[key]
  }
}

/** 清空后写入指定的注入值（`inject({ __API_ORIGIN__: 'x' })`）。 */
const inject = (values: Record<string, unknown>) => {
  clearInjection()
  for (const [key, value] of Object.entries(values)) {
    G[key] = value
  }
}

/** `__ENDPOINTS__` 的完整注入样例（形状见 schema.ts 的 `InjectedEndpoints`）。 */
const FULL_ENDPOINTS = {
  chatBaseUrl: 'https://chat.example.test/v1',
  inviteBaseUrl: 'https://invite.example.test',
  feedbackUrl: 'https://feedback.example.test/upload',
  legacyHosts: ['old.example.test', 'older.example.test'],
  dlPrimaryBase: 'https://dl1.example.test',
  dlFallbackBase: 'https://dl2.example.test',
  consume: {
    baseUrl: 'https://consume.example.test',
    apiV1Prefix: '/api/v1',
    gatewayPrefix: '/v1',
    timeoutMs: { read: 10000, write: 20000, redeem: 30000 },
  },
  pay: {
    baseUrl: 'https://pay.example.test',
    timeoutMs: { read: 10000, write: 20000 },
  },
}

const EMPTY_CONSUME = {
  baseUrl: '',
  apiV1Prefix: '',
  gatewayPrefix: '',
  timeoutMs: { read: 0, write: 0, redeem: 0 },
}

const EMPTY_PAY = {
  baseUrl: '',
  timeoutMs: { read: 0, write: 0 },
}

test('不注入任何全局：getAppConfig() 返回全空 / 0 / false，且每个访问器都不抛错', () => {
  clearInjection()

  const config = index.getAppConfig()

  assert.deepEqual(
    config.endpoints,
    {
      chatBaseUrl: '',
      inviteBaseUrl: '',
      feedbackUrl: '',
      legacyHosts: [],
      dlPrimaryBase: '',
      dlFallbackBase: '',
      consume: EMPTY_CONSUME,
      pay: EMPTY_PAY,
    },
    '端点缺注入时必须是空串 / 空数组（「没有」，而不是编一个能用的地址）',
  )
  assert.deepEqual(config.version, { version: '', versionCode: 0 })
  assert.deepEqual(
    config.build,
    { apiOrigin: DEFAULT_API_ORIGIN, internalBuild: false },
    'apiOrigin 是唯一带出厂默认值的字段，internalBuild 必须是 false',
  )

  // 便利访问器逐个走一遍：它们的实现是 `getAppConfig().xxx`，缺值不许抛错。
  assert.equal(index.getChatBaseUrl(), '')
  assert.equal(index.getInviteBaseUrl(), '')
  assert.equal(index.getFeedbackUrl(), '')
  assert.deepEqual(index.getLegacyHosts(), [])
  assert.equal(index.getDlPrimaryBase(), '')
  assert.equal(index.getDlFallbackBase(), '')
  assert.deepEqual(index.getConsumeConfig(), EMPTY_CONSUME)
  assert.deepEqual(index.getPayConfig(), EMPTY_PAY)
  assert.equal(index.getApiOrigin(), DEFAULT_API_ORIGIN)
  assert.equal(index.isInternalBuild(), false)
  assert.equal(index.getAppVersion(), '')
  assert.equal(index.getAppVersionCode(), 0)
})

test('注入生效：五个构建期全局被读走，且每次调用都重新读（不缓存）', () => {
  inject({
    __ENDPOINTS__: FULL_ENDPOINTS,
    __API_ORIGIN__: 'https://api.example.test',
    __INTERNAL_BUILD__: true,
    __APP_VERSION__: '1.2.3',
    __APP_VERSION_CODE__: 48,
  })

  assert.equal(index.getChatBaseUrl(), 'https://chat.example.test/v1')
  assert.equal(index.getInviteBaseUrl(), 'https://invite.example.test')
  assert.equal(index.getFeedbackUrl(), 'https://feedback.example.test/upload')
  assert.deepEqual(index.getLegacyHosts(), ['old.example.test', 'older.example.test'])
  assert.equal(index.getDlPrimaryBase(), 'https://dl1.example.test')
  assert.equal(index.getDlFallbackBase(), 'https://dl2.example.test')
  assert.deepEqual(index.getConsumeConfig(), FULL_ENDPOINTS.consume)
  assert.deepEqual(index.getPayConfig(), FULL_ENDPOINTS.pay)
  assert.equal(index.getApiOrigin(), 'https://api.example.test')
  assert.equal(index.isInternalBuild(), true)

  assert.deepEqual(index.getAppConfig(), {
    endpoints: {
      chatBaseUrl: 'https://chat.example.test/v1',
      inviteBaseUrl: 'https://invite.example.test',
      feedbackUrl: 'https://feedback.example.test/upload',
      legacyHosts: ['old.example.test', 'older.example.test'],
      dlPrimaryBase: 'https://dl1.example.test',
      dlFallbackBase: 'https://dl2.example.test',
      consume: FULL_ENDPOINTS.consume,
      pay: FULL_ENDPOINTS.pay,
    },
    version: { version: '1.2.3', versionCode: 48 },
    build: { apiOrigin: 'https://api.example.test', internalBuild: true },
  })

  // 不缓存：单测会在用例之间改写全局，缓存会把第一个用例的值粘住。
  G.__API_ORIGIN__ = 'https://second.example.test'
  assert.equal(index.getApiOrigin(), 'https://second.example.test')
})

test('isInternalBuild()：注入值为 false 时返回 false（不是用 `||` 兜底成 true）', () => {
  inject({ __INTERNAL_BUILD__: false })
  assert.equal(index.isInternalBuild(), false, 'false 是有效注入值，不能因为「假值」被当成缺值兜底成 true')

  inject({ __INTERNAL_BUILD__: true })
  assert.equal(index.isInternalBuild(), true)

  clearInjection()
  assert.equal(index.isInternalBuild(), false, '缺注入时默认 false')
})

test('版本：__APP_VERSION__ / __APP_VERSION_CODE__ 落进 getAppConfig().version', () => {
  inject({ __APP_VERSION__: '1.2.3', __APP_VERSION_CODE__: 48 })
  assert.equal(index.getAppVersion(), '1.2.3')
  assert.equal(index.getAppVersionCode(), 48)
  assert.deepEqual(index.getAppConfig().version, { version: '1.2.3', versionCode: 48 })

  // versionCode 0 是合法数字，不是缺值：不能被 `if (!value)` 式的判定吃掉。
  inject({ __APP_VERSION_CODE__: 0 })
  assert.equal(index.getAppVersionCode(), 0)
})

test('注入不完整 / 空串时按缺值兜底，不抛错', () => {
  // `__ENDPOINTS__` 只给一半，且给的是空串（空串在下游一律当「没配」）。
  inject({ __ENDPOINTS__: { chatBaseUrl: '', legacyHosts: ['only.example.test', 42] } })

  const config = index.getAppConfig()
  assert.equal(config.endpoints.chatBaseUrl, '', '空串不算注入成功')
  assert.equal(config.endpoints.inviteBaseUrl, '')
  assert.deepEqual(
    config.endpoints.legacyHosts,
    ['only.example.test'],
    'legacyHosts 只保留字符串元素（沿袭改造前的类型过滤）',
  )

  // 类型不对的注入值同样不许抛错，一律按缺值处理。
  inject({ __ENDPOINTS__: 'not-an-object', __APP_VERSION_CODE__: '48', __INTERNAL_BUILD__: 'yes' })
  assert.doesNotThrow(() => index.getAppConfig())
  assert.equal(index.getAppVersionCode(), 0, '字符串 "48" 不是 number，按缺值给 0')
  assert.equal(index.isInternalBuild(), true, 'Boolean("yes") === true，沿袭改造前的真值判定')
})

test('导出面：`.` 入口的运行时导出不多不少（守接口封装）', () => {
  const EXPECTED_RUNTIME_EXPORTS = [
    'getApiOrigin',
    'getAppConfig',
    'getAppVersion',
    'getAppVersionCode',
    'getChatBaseUrl',
    'getConsumeConfig',
    'getContextCompactionEndpoints',
    'getDlFallbackBase',
    'getDlPrimaryBase',
    'getFeedbackUrl',
    'getInviteBaseUrl',
    'getLegacyHosts',
    'getPayConfig',
    'isInternalBuild',
  ]

  assert.deepEqual(Object.keys(index).sort(), [...EXPECTED_RUNTIME_EXPORTS].sort())
})

test('导出面：`index.ts` 再导出了全部公开类型名', () => {
  const EXPECTED_TYPE_EXPORTS = [
    'AppConfig',
    'AppIdentityFile',
    'AppVersionInfo',
    'BuildVariant',
    'EndpointsFile',
    'InjectedConsumeConfig',
    'InjectedEndpoints',
    'InjectedPayConfig',
    'RootIdentity',
  ]

  const source = readText('src/index.ts')
  for (const name of EXPECTED_TYPE_EXPORTS) {
    // 只认 `export type { ... }` / `export { ... }` 里的名字：删了、改名了，这里就红。
    assert.match(
      source,
      new RegExp(`export (?:type )?\\{[^}]*\\b${name}\\b[^}]*\\}`, 's'),
      `index.ts 没有再导出类型 ${name}`,
    )
  }
})

test('exports 收口：只开 `.` 一个入口，内部实现（runtime / schema）不可 deep import', () => {
  const pkg = JSON.parse(readText('package.json'))

  assert.deepEqual(Object.keys(pkg.exports), ['.'], '只许有 `.` 一个入口；子路径暴露等于把内部实现变成公开 API')
  assert.equal(pkg.exports['.'].types, './src/index.ts', 'types 必须指向包入口')
  assert.equal(pkg.exports['.'].default, './src/index.ts')

  for (const field of ['types', 'default']) {
    const target = pkg.exports['.'][field]
    assert.ok(existsSync(path.join(PKG_DIR, target)), `exports["."].${field} → ${target} 不存在`)
  }

  // 反向断言：内部实现的文件名不许出现在 exports 面上（否则 `@jingluo/app-config/src/runtime` 就成了公开契约）。
  const exportSurface = JSON.stringify(pkg.exports)
  assert.ok(!exportSurface.includes('runtime'), 'exports 不许暴露 runtime.ts')
  assert.ok(!exportSurface.includes('schema'), 'exports 不许暴露 schema.ts')
  assert.ok(!exportSurface.includes('src/runtime'), 'exports 不许暴露 src/runtime')
})

test('package.json 声明了独立验证入口（typecheck / test），且 tsconfig 用包名 extends build-config 预设', () => {
  const pkg = JSON.parse(readText('package.json'))

  assert.equal(pkg.scripts.typecheck, 'tsc -p tsconfig.json --noEmit')
  assert.equal(pkg.scripts.test, 'node --test')

  const tsconfig = readText('tsconfig.json')
  // Issue #19 验收项 2：依赖显式化之后，extends 走**包名**而不是 `../build-config/...`
  // 相对路径 —— 后者是「隐性同级依赖」，包一旦搬家就断，且不体现在 package.json 里。
  assert.match(
    tsconfig,
    /"extends":\s*"@jingluo\/build-config\/tsconfig\/package\.json"/,
    'extends 必须用包名 @jingluo/build-config/tsconfig/package.json（依赖已声明 + workspace 已 link）',
  )
  // 包名能解析的前提是它被显式声明：没有这一行，`tsc -p` 在干净的 workspace 里会失败。
  assert.equal(
    pkg.devDependencies?.['@jingluo/build-config'],
    'workspace:*',
    'build-config 必须在 devDependencies 里显式声明为 workspace:*',
  )
  assert.match(tsconfig, /"include":\s*\[\s*"src\/\*\*\/\*\.ts"\s*\]/, 'include 必须覆盖 src/**/*.ts')

  // 构建期全局的类型声明必须跟着包走：靠根 `src/env.d.ts` 的话，本包单独 `tsc -p` 就是
  // `Cannot find name '__ENDPOINTS__'`（包级独立性不成立）。
  assert.ok(existsSync(path.join(HERE, 'env.d.ts')), 'src/env.d.ts 必须在包内提供构建期全局的声明')
})
