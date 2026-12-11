/**
 * build-globals.mjs —— 「构建期注入值」的**唯一真源 + 非空校验**（Issue #65）。
 *
 * ## 它解决的事故
 *
 * 五个构建期标识符（`__ENDPOINTS__` / `__API_ORIGIN__` / `__INTERNAL_BUILD__` /
 * `__APP_VERSION__` / `__APP_VERSION_CODE__`）原本由三处**各自读盘、各自拼对象**的注入实现产生：
 *
 *   - `rspack.config.ts` 的 `DefinePlugin`（Web：编译期标识符直替）
 *   - `apps/mobile/babel.config.js` 的 `jingluo-inject-build-globals`（Metro：运行时写 globalThis）
 *   - `apps/mobile/metro.config.js` 的 `serializer.getPolyfills` 预加载脚本
 *
 * 三处都只是 `JSON.parse(readFileSync(...))` 然后取值，**没有任何非空校验**：把
 * `config/endpoints.json` 的 `inviteBaseUrl` 改成 `""` 之后，三条注入链**全部照样出包**，
 * 空串被原样注入产物。运行时不会报错，表现为邀请 / 额度 / 卡密请求打到「当前页面相对路径」，
 * 真机上就是静默失败（没有异常、没有日志，只有永远转圈）。
 *
 * 已有的 `scripts/lib/endpointsSchema.mjs#validateEndpoints` 也拦不住这件事 ——
 * 它是 `pnpm check:endpoints` 这道**独立门禁**的纯校验，构建链路根本不经过它：
 * 直接 `pnpm build` / `expo export` 的人（CI 里的打包作业、发版脚本）不会先跑门禁。
 *
 * ## 现在的口径
 *
 * 「注入值长什么样」只有这一处定义，三处注入点都调 `loadBuildGlobals()`：
 *
 * ```js
 * const { globals } = loadBuildGlobals({ __API_ORIGIN__: '…' })  // babel / metro：拿裸值
 * const { defineValues } = loadBuildGlobals({ … })               // rspack：拿 JSON 字符串喂 DefinePlugin
 * ```
 *
 * `loadBuildGlobals()` 内部**总是**先跑 `assertBuildGlobals()`，任何一个必需值缺失/为空就抛
 * 带错误码 **`E_BUILD_GLOBALS_EMPTY`** 的错误（报错含：变量名、配置文件出处、当前值、怎么修），
 * 构建直接中止 —— 宁可不产出包，也不要产出一个「地址是空串」的包。
 *
 * ## 边界（本单刻意不做的事）
 *
 * - **不重复 URL 形状校验**：主机在不在 `allowedHosts`、端口在不在 `allowedPorts`、分发地址形态，
 *   仍然只有 `endpointsSchema.mjs` 那一份规则（`pnpm check:endpoints`）。这里只回答一个问题：
 *   「这个必需值为空了/缺失了没有」。两套规则会让「构建红 / 门禁绿」的归因变模糊。
 * - **不把 `__API_ORIGIN__` 的字面量收进本文件**：`scripts/check-config-parity.mjs` ⑤ 逐字比对
 *   `packages/app-config/src/runtime.ts` 的 `DEFAULT_API_ORIGIN`、`rspack.config.ts` 的 `apiOrigin`
 *   默认参数、`apps/mobile/babel.config.js` 的 `__API_ORIGIN__` 三处默认值，
 *   而 `check-config-single-source.mjs` 对后两个文件里的 `api.deepseek.com` 有逐文件放行条目。
 *   所以 `__API_ORIGIN__` 由调用方传入（值不变），本模块只校验它非空。
 * - **不读环境变量做「版本号优先级」**：`APP_VERSION` 覆盖只发生在 `rspack.config.ts`（原来就在那里），
 *   由它把结果当 `__APP_VERSION__` 覆盖值传进来；babel / metro 保持「只读 package.json」的原行为。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { ENDPOINTS_FILE } from './endpointsSchema.mjs'

/** 端点表的规范位置（与 `endpointsSchema.mjs` 同一份常量，不另写一遍路径） */
export { ENDPOINTS_FILE }

/** 根 `package.json`：版本号 / versionCode 的唯一来源 */
export const ROOT_PACKAGE_FILE = path.resolve(path.dirname(ENDPOINTS_FILE), '..', 'package.json')

/** 空值/缺失时的错误码（测试与调用方按这个码断言，别按文案匹配） */
export const BUILD_GLOBALS_EMPTY_CODE = 'E_BUILD_GLOBALS_EMPTY'

/** 五个构建期标识符（顺序即报错顺序，与 `src/env.d.ts` 的声明一致） */
export const BUILD_GLOBAL_NAMES = Object.freeze([
  '__ENDPOINTS__',
  '__API_ORIGIN__',
  '__INTERNAL_BUILD__',
  '__APP_VERSION__',
  '__APP_VERSION_CODE__',
])

/**
 * `__ENDPOINTS__` 的运行时子集 = `packages/app-config/src/schema.ts` 的 `InjectedEndpoints`。
 *
 * 每一项是 `[注入后的键, endpoints.json 里的字段路径]`：注入名与配置文件字段名不同（`download.primaryBase`
 * → `dlPrimaryBase`），这层映射也必须只有一处，否则三处注入点会各自漂移。
 */
export const ENDPOINT_KEYS = Object.freeze([
  ['chatBaseUrl', ['chatBaseUrl']],
  ['inviteBaseUrl', ['inviteBaseUrl']],
  ['feedbackUrl', ['feedbackUrl']],
  ['legacyHosts', ['legacyHosts']],
  ['dlPrimaryBase', ['download', 'primaryBase']],
  ['dlFallbackBase', ['download', 'fallbackBase']],
  // V2 预留（feat/v1-merge-core）：上下文压缩端点域。可选，不做非空校验（V1 为 window-only，不发请求）；
  // 只保证 Web / 移动端读同一份真源（src/env.d.ts `contextCompaction?: unknown`）。
  ['contextCompaction', ['contextCompaction']],
  ['consume', ['consume']],
  ['pay', ['pay']],
])

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const isNonEmptyStringArray = (value) =>
  Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
const isBoolean = (value) => typeof value === 'boolean'
/** versionCode：Android 侧要求正整数（`versionCode 0` 装不上，也不能作为「没配」的合法值） */
const isPositiveInteger = (value) => Number.isInteger(value) && value > 0

/** 报错里怎么称呼一份文件：仓库内的用相对路径（短、可复制），仓库外的用绝对路径 */
const showFile = (file) => {
  const rel = path.relative(process.cwd(), file)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file
}

/** 把任意值渲染成一句人能看懂的话（报错里要照抄「当前值是什么」） */
const describeValue = (value) => {
  if (typeof value === 'undefined') return '缺失（undefined）'
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (typeof text !== 'string') return String(value)
  const clipped = text.length > 120 ? `${text.slice(0, 117)}…` : text
  return typeof value === 'string' && value === '' ? '空串 `""`' : clipped
}

/**
 * 必需值清单：**「哪个注入名 ← 哪份文件的哪个字段 ← 空了怎么修」的唯一表述**。
 *
 * 新增一个必需注入值时只改这张表 + `BUILD_GLOBAL_NAMES`；三处注入点不需要任何改动。
 */
const REQUIRED_VALUES = Object.freeze([
  {
    name: '__API_ORIGIN__',
    read: (globals) => globals.__API_ORIGIN__,
    check: isNonEmptyString,
    source: () =>
      '注入点传入的 __API_ORIGIN__（rspack.config.ts 的 apiOrigin 默认参数、' +
      'apps/mobile/babel.config.js 与 apps/mobile/metro.config.js 的同名字面量）',
    fix: () =>
      '给注入点一个非空的公开 API origin（本仓库是上游 DeepSeek 官方 origin），' +
      '或在调用 loadBuildGlobals() 时显式传入 __API_ORIGIN__',
  },
  {
    name: '__ENDPOINTS__.chatBaseUrl',
    read: (globals) => globals.__ENDPOINTS__?.chatBaseUrl,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.endpointsFile)} 的 chatBaseUrl`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里把 chatBaseUrl 写成绝对 http(s) 地址（对话上游，本机是 60010 端口），` +
      '再跑 `pnpm check:endpoints` 确认主机 / 端口与 allowedHosts / allowedPorts 自洽',
  },
  {
    name: '__ENDPOINTS__.inviteBaseUrl',
    read: (globals) => globals.__ENDPOINTS__?.inviteBaseUrl,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.endpointsFile)} 的 inviteBaseUrl`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里把 inviteBaseUrl 写成绝对 http(s) 地址（邀请 / 额度 / 卡密服务，本机是 60013 端口），` +
      '再跑 `pnpm check:endpoints` 确认主机 / 端口与 allowedHosts / allowedPorts 自洽',
  },
  {
    name: '__ENDPOINTS__.feedbackUrl',
    read: (globals) => globals.__ENDPOINTS__?.feedbackUrl,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.endpointsFile)} 的 feedbackUrl`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里把 feedbackUrl 写成绝对 http(s) 地址（反馈上传，本机是 60012 端口的 /feedback），` +
      '再跑 `pnpm check:endpoints` 确认主机 / 端口与 allowedHosts / allowedPorts 自洽',
  },
  {
    name: '__ENDPOINTS__.legacyHosts',
    read: (globals) => globals.__ENDPOINTS__?.legacyHosts,
    check: isNonEmptyStringArray,
    source: (files) => `${showFile(files.endpointsFile)} 的 legacyHosts`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里给 legacyHosts 写至少一个已下线主机（空数组会让「旧域名重写表」失效，` +
      '老用户本地存的旧地址不再被识别），再跑 `pnpm check:endpoints`）',
  },
  {
    name: '__ENDPOINTS__.dlPrimaryBase',
    read: (globals) => globals.__ENDPOINTS__?.dlPrimaryBase,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.endpointsFile)} 的 download.primaryBase`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里给 download.primaryBase 写分发首选机（协议://主机[:端口]，不带路径与末尾 /），` +
      '再跑 `pnpm check:endpoints`',
  },
  {
    name: '__ENDPOINTS__.dlFallbackBase',
    read: (globals) => globals.__ENDPOINTS__?.dlFallbackBase,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.endpointsFile)} 的 download.fallbackBase`,
    fix: (files) =>
      `在 ${showFile(files.endpointsFile)} 里给 download.fallbackBase 写分发回退机（必须 https，协议://主机[:端口]，不带路径与末尾 /），` +
      '再跑 `pnpm check:endpoints`',
  },
  {
    name: '__APP_VERSION__',
    read: (globals) => globals.__APP_VERSION__,
    check: isNonEmptyString,
    source: (files) => `${showFile(files.packageFile)} 的 version（或注入点传入的 APP_VERSION 覆盖值）`,
    fix: (files) => `在 ${showFile(files.packageFile)} 里给 version 填一个非空版本号（发版只改这一处）`,
  },
  {
    name: '__APP_VERSION_CODE__',
    read: (globals) => globals.__APP_VERSION_CODE__,
    check: isPositiveInteger,
    source: (files) => `${showFile(files.packageFile)} 的 androidVersionCode`,
    fix: (files) =>
      `在 ${showFile(files.packageFile)} 里把 androidVersionCode 写成正整数（Android 的 versionCode 必须是正数，` +
      '缺了装不上 / 升不了级）',
  },
])

/** 组装带错误码的错误对象（`err.code` 是给测试与调用方断言的，文案是给人看的） */
const buildGlobalsError = (lines) => {
  const error = new Error(lines.join('\n'))
  error.code = BUILD_GLOBALS_EMPTY_CODE
  return error
}

/**
 * 断言一组构建期注入值**非空/非缺失**；有任何一处不满足就抛 `E_BUILD_GLOBALS_EMPTY`。
 *
 * 只判「有没有值」，不判 URL 形状（形状归 `endpointsSchema.mjs` 的 `validateEndpoints`，
 * 那是 `pnpm check:endpoints` 的规则，不在构建期重复一遍）。
 *
 * @param {Record<string, unknown>} globals 五个标识符的裸值（`__ENDPOINTS__` 为对象）
 * @param {{ endpointsFile?: string, packageFile?: string }} [files] 只影响报错文案里的出处
 * @returns {Record<string, unknown>} 原样返回（方便链式调用）
 */
export const assertBuildGlobals = (globals, files = {}) => {
  const where = {
    endpointsFile: files.endpointsFile ?? ENDPOINTS_FILE,
    packageFile: files.packageFile ?? ROOT_PACKAGE_FILE,
  }
  const problems = []
  for (const spec of REQUIRED_VALUES) {
    const value = spec.read(globals ?? {})
    if (!spec.check(value)) problems.push({ spec, value })
  }
  if (problems.length === 0) return globals

  const lines = [
    `${BUILD_GLOBALS_EMPTY_CODE}: 构建期注入值有 ${problems.length} 处为空/缺失，已中止构建（不产出空地址的包）`,
    '  为什么必须在这里拦：空值不会让打包器报错，它会被原样注入产物；运行时表现为「请求打到当前页面相对路径」，' +
      '没有异常、没有日志，只会在真机上静默失败。',
  ]
  for (const { spec, value } of problems) {
    lines.push(
      '',
      `  ▸ 变量名：${spec.name}`,
      `    出处：${spec.source(where)}`,
      `    当前值：${describeValue(value)}`,
      `    怎么修：${spec.fix(where)}`,
    )
  }
  lines.push(
    '',
    '  校验实现：scripts/lib/build-globals.mjs（rspack / babel / metro 三处注入点共用这一份）',
  )
  throw buildGlobalsError(lines)
}

/** 读一份 JSON 真源；读不到 / 解析不了时也走同一个错误码（「缺失」的一种） */
const readJsonFile = (file) => {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (cause) {
    throw buildGlobalsError([
      `${BUILD_GLOBALS_EMPTY_CODE}: 读不到构建期注入值的真源文件：${file}（${cause?.code ?? cause?.message ?? cause}）`,
      `  怎么修：确认在没有被裁剪的完整仓库里构建（${showFile(file)} 必须存在），` +
        '`tests/unit/gate-negative-controls.test.mjs` 的临时副本要把它一起拷过去。',
    ])
  }
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw buildGlobalsError([
      `${BUILD_GLOBALS_EMPTY_CODE}: 构建期注入值的真源文件不是合法 JSON：${file}（${cause?.message ?? cause}）`,
      `  怎么修：先把它改回合法 JSON（提交前可以跑 pnpm check:endpoints 复现同一条解析错误），` +
        `再看 ${showFile(file)} 的 diff 有没有漏掉的逗号 / 引号。`,
    ])
  }
}

/** 按路径取嵌套字段（`['download','primaryBase']`），缺字段返回 undefined（交给断言报错） */
const readPath = (source, segments) => {
  let cursor = source
  for (const segment of segments) {
    if (typeof cursor !== 'object' || cursor === null) return undefined
    cursor = cursor[segment]
  }
  return cursor
}

/**
 * 读真源 → 产出五个构建期常量 + `__ENDPOINTS__` 子集，并**总是**先做非空断言。
 *
 * `overrides` 的键就是注入名（`__API_ORIGIN__` / `__INTERNAL_BUILD__` / `__APP_VERSION__` /
 * `__APP_VERSION_CODE__`）：调用点传什么都写在调用处，可读性比抽象的 `apiOrigin` 参数好，
 * 也让 `check-config-parity.mjs` 在 `apps/mobile/babel.config.js` 里仍能逐字找到 `__API_ORIGIN__: '…'`。
 * `__ENDPOINTS__` 不可覆盖 —— 它只能来自 `config/endpoints.json`。
 *
 * @param {{ __API_ORIGIN__?: string, __INTERNAL_BUILD__?: boolean, __APP_VERSION__?: string, __APP_VERSION_CODE__?: number }} [overrides]
 * @returns {{ globals: Readonly<Record<string, unknown>>, defineValues: Record<string, string>, endpoints: Readonly<Record<string, unknown>> }}
 */
export const loadBuildGlobals = (overrides = {}) => {
  const endpointsRaw = readJsonFile(ENDPOINTS_FILE)
  const packageRaw = readJsonFile(ROOT_PACKAGE_FILE)

  const endpoints = {}
  for (const [injectedKey, segments] of ENDPOINT_KEYS) {
    endpoints[injectedKey] = readPath(endpointsRaw, segments)
  }

  const globals = {
    // 没有默认值：本模块不写这个字面量（理由见文件头「边界」），由调用点传入
    __API_ORIGIN__: overrides.__API_ORIGIN__,
    __INTERNAL_BUILD__: overrides.__INTERNAL_BUILD__ ?? process.env.INTERNAL_BUILD === '1',
    __APP_VERSION__: String(overrides.__APP_VERSION__ ?? packageRaw?.version ?? '').trim(),
    __APP_VERSION_CODE__: overrides.__APP_VERSION_CODE__ ?? packageRaw?.androidVersionCode,
    __ENDPOINTS__: endpoints,
  }

  assertBuildGlobals(globals, { endpointsFile: ENDPOINTS_FILE, packageFile: ROOT_PACKAGE_FILE })

  const defineValues = {}
  for (const name of BUILD_GLOBAL_NAMES) defineValues[name] = JSON.stringify(globals[name])

  return {
    globals: Object.freeze({ ...globals, __ENDPOINTS__: Object.freeze(endpoints) }),
    defineValues,
    endpoints: Object.freeze(endpoints),
  }
}
