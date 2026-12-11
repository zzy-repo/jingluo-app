#!/usr/bin/env node
/**
 * check-config-parity.mjs —— 配置**只有一个真源**的门禁（Issue #6）。
 *
 * 三份真源文件 ↔ 一份类型定义，逐字段对齐：
 *
 *   config/endpoints.json    ←→  packages/app-config/src/schema.ts 的 `EndpointsFile`
 *   config/appIdentity.json  ←→  `AppIdentityFile`
 *   根 package.json          ←→  `RootIdentity`（只比 version / androidVersionCode）
 *
 * 少字段、多字段都报错。为什么值得单开一条门禁：
 *   「唯一真源」失效的方式从来不是有人故意写两份，而是**改文件不改类型**（或反过来）：
 *   JSON 里加了一个 `pay.timeoutMs.redeem`，类型里没有 → 新代码读不到、tsc 也不报；
 *   类型里加了字段、JSON 没加 → 运行时只能拿到默认值，而且没有任何地方会红。
 *   这条门禁把两种漂移都变成 exit 1。
 *
 * 顺带守住三件容易各写一份的小事（都是「副本」而不是「真源」）：
 *
 *   1. **注入子集必须真在文件里存在**：`InjectedEndpoints` 的六个字段与 endpoints.json 的对应键
 *      写死在 {@link INJECTION} 里（`download.primaryBase → dlPrimaryBase` 这种改名只有这层知道）。
 *      键被改名而这里没跟着改 → 运行时只会拿到空串，不红就永远没人发现。
 *   2. **公开 API 地址的默认值多处一致**（#6；#64 补齐盲区）：`packages/app-config/src/runtime.ts` 的
 *      `DEFAULT_API_ORIGIN`、同包 `app-config.test.ts` 的测试镜像、`rspack.config.ts` 的 `apiOrigin`
 *      默认参数、`apps/mobile/babel.config.js` 的 `__API_ORIGIN__`、`apps/mobile/metro.config.js` 的
 *      `g.__API_ORIGIN__` 兜底、`ModelsScreen.tsx` 展示的 `OFFICIAL_BASE_URL`（两处注入实现 + 运行时
 *      兜底 + 测试镜像 + 展示副本）。#64：`packages/app-config/src/index.ts` 曾多出一份同值
 *      `DEEPSEEK_OFFICIAL_BASE_URL` 而这里只盯三处 —— 那是「改一边忘一边不红」的门禁盲区；
 *      清单现在就是 {@link ORIGIN_COPIES}，新增一份地址字面量必须同时登记。
 *   3. **版本号只有一个来源**：根 package.json 的 `version` / `androidVersionCode`，
 *      真源文件里不许再出现这两者的副本（gradle / app.json 由各自脚本从 package.json 生成，不在本门禁口径内）。
 *
 * 用法：
 *   node scripts/check-config-parity.mjs
 *   pnpm run check:config
 *
 * 退出码：0 通过 / 1 有漂移（逐条打印字段路径）/ 2 环境错误（读不到文件、解析不出类型）
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const FILES = {
  endpoints: path.join(ROOT, 'config', 'endpoints.json'),
  identity: path.join(ROOT, 'config', 'appIdentity.json'),
  packageJson: path.join(ROOT, 'package.json'),
  schema: path.join(ROOT, 'packages', 'app-config', 'src', 'schema.ts'),
  runtime: path.join(ROOT, 'packages', 'app-config', 'src', 'runtime.ts'),
  appConfigTest: path.join(ROOT, 'packages', 'app-config', 'src', 'app-config.test.ts'),
  babel: path.join(ROOT, 'apps', 'mobile', 'babel.config.js'),
  metro: path.join(ROOT, 'apps', 'mobile', 'metro.config.js'),
  modelsScreen: path.join(ROOT, 'apps', 'mobile', 'src', 'presentation', 'models', 'ModelsScreen.tsx'),
}

/**
 * 注入子集：`InjectedEndpoints` 的字段 → endpoints.json 里的取值路径。
 * 只有这层知道「dlPrimaryBase 来自 download.primaryBase」这类改名，所以写死在这里。
 */
const INJECTION = {
  chatBaseUrl: 'chatBaseUrl',
  inviteBaseUrl: 'inviteBaseUrl',
  feedbackUrl: 'feedbackUrl',
  legacyHosts: 'legacyHosts',
  dlPrimaryBase: 'download.primaryBase',
  dlFallbackBase: 'download.fallbackBase',
  'consume.baseUrl': 'consume.baseUrl',
  'consume.apiV1Prefix': 'consume.apiV1Prefix',
  'consume.gatewayPrefix': 'consume.gatewayPrefix',
  'consume.timeoutMs.read': 'consume.timeoutMs.read',
  'consume.timeoutMs.write': 'consume.timeoutMs.write',
  'consume.timeoutMs.redeem': 'consume.timeoutMs.redeem',
  'pay.baseUrl': 'pay.baseUrl',
  'pay.timeoutMs.read': 'pay.timeoutMs.read',
  'pay.timeoutMs.write': 'pay.timeoutMs.write',
  // 可选域：`InjectedEndpoints.contextCompaction?` 是**整块**透传（形状由 `@jingluo/contracts/context`
  // 规整），所以映射到 endpoints.json 的同名整块，而不是逐个叶子。缺省 = 本构建不接压缩，不报缺失。
  contextCompaction: 'contextCompaction',
}

const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    console.error(`读不到 ${path.relative(ROOT, file)}：${error.message}`)
    process.exit(2)
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(read(file))
  } catch (error) {
    console.error(`${path.relative(ROOT, file)} 不是合法 JSON：${error.message}`)
    process.exit(2)
  }
}

/**
 * 从 schema.ts 里取出一个 interface 的**全部叶子字段路径**（`a.b.c`）。
 *
 * 只认本文件刻意的排版：`export interface X {` 顶格、字段两格缩进、嵌套块写成 `key: {` … `}`。
 * 够用且零依赖 —— 为了读一份自家类型去引 TypeScript 编译器不值得（本仓库没有 ts 运行时依赖）。
 */
const interfacePaths = (source, name) => {
  const marker = `export interface ${name} {`
  const start = source.indexOf(marker)
  if (start < 0) {
    console.error(`schema.ts 里找不到 \`export interface ${name} {\`，无法比对`)
    process.exit(2)
  }
  const lines = source.slice(start + marker.length).split('\n')
  const paths = []
  const stack = []
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '').trim()
    if (!line) {
      continue
    }
    const nested = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??:\s*\{$/.exec(line)
    if (nested) {
      stack.push(nested[1])
      continue
    }
    if (line === '}') {
      if (stack.length > 0) {
        stack.pop()
        continue
      }
      break
    }
    const field = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??:\s*(.+)$/.exec(line)
    if (field) {
      const [, fieldName, rawType] = field
      const typeName = rawType.replace(/;$/, '').trim()
      if (/^[A-Z][\w$]*$/.test(typeName) && source.includes(`export interface ${typeName} {`)) {
        for (const subPath of interfacePaths(source, typeName)) {
          paths.push([...stack, fieldName, subPath].join('.'))
        }
      } else {
        paths.push([...stack, fieldName].join('.'))
      }
    }
  }
  return paths
}

/** 取一个 JSON 对象的全部叶子路径（数组/标量算叶子；空对象算叶子，免得「加了个空块」漏过去） */
const jsonPaths = (value, prefix = '', out = []) => {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) {
      out.push(prefix)
      return out
    }
    for (const key of keys) {
      jsonPaths(value[key], prefix ? `${prefix}.${key}` : key, out)
    }
    return out
  }
  if (prefix) {
    out.push(prefix)
  }
  return out
}

const hasPath = (object, dotted) => {
  let cursor = object
  for (const segment of dotted.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || !(segment in cursor)) {
      return false
    }
    cursor = cursor[segment]
  }
  return true
}

const problems = []
const log = (message) => console.log(message)

const compare = ({ label, declared, actual, actualLabel }) => {
  const declaredSet = new Set(declared)
  const actualSet = new Set(actual)
  for (const field of declared) {
    if (!actualSet.has(field)) {
      problems.push(`${actualLabel} 缺字段 \`${field}\`（schema.ts 的 ${label} 里声明了）`)
    }
  }
  for (const field of actual) {
    if (!declaredSet.has(field)) {
      problems.push(`${actualLabel} 多字段 \`${field}\`（schema.ts 的 ${label} 里没有声明）`)
    }
  }
}

const main = () => {
  const schema = read(FILES.schema)
  const endpoints = readJson(FILES.endpoints)
  const identity = readJson(FILES.identity)
  const pkg = readJson(FILES.packageJson)

  // ① endpoints.json ↔ EndpointsFile
  const endpointsDeclared = interfacePaths(schema, 'EndpointsFile')
  compare({
    label: 'EndpointsFile',
    declared: endpointsDeclared,
    actual: jsonPaths(endpoints),
    actualLabel: 'config/endpoints.json',
  })

  // ② appIdentity.json ↔ AppIdentityFile
  compare({
    label: 'AppIdentityFile',
    declared: interfacePaths(schema, 'AppIdentityFile'),
    actual: jsonPaths(identity),
    actualLabel: 'config/appIdentity.json',
  })

  // ③ 根 package.json ↔ RootIdentity
  const rootIdentity = { version: pkg.version, androidVersionCode: pkg.androidVersionCode }
  compare({
    label: 'RootIdentity',
    declared: interfacePaths(schema, 'RootIdentity'),
    actual: jsonPaths(rootIdentity),
    actualLabel: 'package.json（version / androidVersionCode）',
  })

  // ④ 注入子集必须真在 endpoints.json 里存在
  const injected = interfacePaths(schema, 'InjectedEndpoints')
  for (const field of injected) {
    const sourcePath = INJECTION[field]
    if (!sourcePath) {
      problems.push(
        `InjectedEndpoints 多了 \`${field}\`：请同时在 scripts/check-config-parity.mjs 的 INJECTION 里写明它来自 endpoints.json 的哪个键`,
      )
      continue
    }
    if (!hasPath(endpoints, sourcePath)) {
      problems.push(`config/endpoints.json 里没有 \`${sourcePath}\`，但运行时要从它取 \`${field}\``)
    }
  }
  for (const field of Object.keys(INJECTION)) {
    if (!injected.includes(field)) {
      problems.push(`INJECTION 声明了 \`${field}\`，但 schema.ts 的 InjectedEndpoints 里已经没有了（映射该删）`)
    }
  }

  // ⑤ 公开 API 地址的默认值多处一致（清单见 ORIGIN_COPIES，#64）
  const pick = (file, pattern, hint) => {
    const match = pattern.exec(read(file))
    if (!match) {
      problems.push(`${path.relative(ROOT, file)} 里解析不出${hint}`)
      return null
    }
    return match[1]
  }
  /**
   * ⑤ 的逐处清单（#64）。每一处都是**副本**：真源是「部署时注入」，这些字面量只是「没注入时的兜底」。
   * 少登记一处 = 那一处改脏了永远不红 —— #64 就是 `packages/app-config/src/index.ts` 曾多出一份
   * `DEEPSEEK_OFFICIAL_BASE_URL`，而规则 ⑤ 只知道三处。**新增任何一份地址字面量，必须同时登记到这里**。
   *
   * 为什么测试镜像（app-config.test.ts）也纳进来：它也是同一个值的副本，且没有别的守卫
   * （单元测试只有被人跑到才红）。#64 验收要的是「改一处就红」。
   * 模型来源页的展示常量原先也在这张清单里，`#146` 之后见下面 ⑤-b。
   */
  const ORIGIN_COPIES = [
    ['packages/app-config/src/runtime.ts 的 DEFAULT_API_ORIGIN', FILES.runtime, /const\s+DEFAULT_API_ORIGIN\s*=\s*'([^']+)'/, ' DEFAULT_API_ORIGIN'],
    ['packages/app-config/src/app-config.test.ts 的 DEFAULT_API_ORIGIN（测试镜像）', FILES.appConfigTest, /const\s+DEFAULT_API_ORIGIN\s*=\s*'([^']+)'/, ' DEFAULT_API_ORIGIN'],
    ['apps/mobile/babel.config.js 的 __API_ORIGIN__', FILES.babel, /__API_ORIGIN__\s*:\s*'([^']+)'/, ' __API_ORIGIN__'],
    ['apps/mobile/metro.config.js 的 __API_ORIGIN__ 兜底', FILES.metro, /loadBuildGlobals\(\s*\{[^}]*?__API_ORIGIN__\s*:\s*'([^']+)'/, ' loadBuildGlobals({ __API_ORIGIN__: ... }) 的字面量'],
  ]
  /**
   * ⑤-b 模型来源页的展示常量（`#146` 之后**不再是副本**）。
   *
   * 它原来是一份地址字面量兜底，和上面四处一起参与比对。`#146` 把它改成直接派生
   * `const OFFICIAL_BASE_URL = getApiOrigin()` —— 界面里不再持有任何地址字面量，
   * 「改一边忘一边」在这个文件上已经不可能发生；再把它留在 ORIGIN_COPIES 里，只会让本门禁
   * 因为「解析不出字面量」而误报（不是漂移，是那一份副本已经被删掉了）。
   *
   * 但要盯住**写法**：下面这条断言保证它没被退回成字面量 —— 退回去等于悄悄多出第 5 份副本，
   * 这里与 `check-config-single-source` 都会立刻红。
   */
  if (!/const\s+OFFICIAL_BASE_URL\s*=\s*getApiOrigin\(\)/.test(read(FILES.modelsScreen))) {
    problems.push(
      'apps/mobile/src/presentation/models/ModelsScreen.tsx 的 OFFICIAL_BASE_URL 必须写成 ' +
        '`const OFFICIAL_BASE_URL = getApiOrigin()`（派生自真源，不持有字面量副本）',
    )
  }
  const origins = ORIGIN_COPIES
    .map(([label, file, pattern, hint]) => [label, pick(file, pattern, hint)])
    .filter(([, value]) => value !== null)
  if (origins.length > 1) {
    const [firstLabel, firstValue] = origins[0]
    for (const [label, value] of origins.slice(1)) {
      if (value !== firstValue) {
        problems.push(`公开 API 地址默认值不一致：${firstLabel} = ${firstValue}，${label} = ${value}`)
      }
    }
  }

  if (problems.length > 0) {
    console.error(`配置一致性门禁不通过，${problems.length} 处漂移：`)
    for (const problem of problems) {
      console.error(`  ${problem}`)
    }
    console.error(
      '\n唯一真源是 config/endpoints.json、config/appIdentity.json 与根 package.json；' +
        '字段形状的唯一声明是 packages/app-config/src/schema.ts。改一边就必须改另一边。',
    )
    process.exit(1)
  }

  log(
    `配置一致性检查通过：EndpointsFile ${endpointsDeclared.length} 个字段 ↔ config/endpoints.json；` +
      `AppIdentityFile ↔ config/appIdentity.json；RootIdentity ↔ package.json 的 version ${pkg.version} / ` +
      `androidVersionCode ${pkg.androidVersionCode}；注入子集 ${injected.length} 个键全部落在 endpoints.json；` +
      `公开 API 默认地址 ${origins[0]?.[1] ?? '(未比对)'} 在 ${origins.length} 处一致（清单见脚本里的 ORIGIN_COPIES）。`,
  )
  process.exit(0)
}

main()
