/**
 * Babel 配置：
 * 1. `injectBuildGlobals`：为消费构建期常量的文件顶部补 `globalThis.__X = <字面量>`（Web/Native 统一真源）；
 *    入口用白名单集合提前短路，跳过无关业务文件。
 * 2. `injectAndroidPlatformIdentity`：仅 `JINGLUO_ANDROID_IDENTITY=1`（8086）时挂载，将仓内源码的
 *    `react-native` 导入指向 `web/androidPlatformShim.js`；默认构建与 8085 不入 plugins 数组。
 */
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..', '..')
const SEP = path.sep

const rawBuildGlobals = require(path.join(repoRoot, 'scripts', 'lib', 'build-globals.mjs')).loadBuildGlobals({
  // check-config-parity.mjs ⑤ 与 check-config-single-source.mjs 要求保留该字面量
  __API_ORIGIN__: 'https://api.deepseek.com',
}).globals

const devConsumeBaseUrl = String(process.env.JINGLUO_DEV_CONSUME_BASE_URL || '').trim()
const devPayBaseUrl = String(process.env.JINGLUO_DEV_PAY_BASE_URL || '').trim()
const BUILD_GLOBALS =
  devConsumeBaseUrl || devPayBaseUrl
    ? {
        ...rawBuildGlobals,
        __ENDPOINTS__: {
          ...rawBuildGlobals.__ENDPOINTS__,
          consume: {
            ...rawBuildGlobals.__ENDPOINTS__.consume,
            baseUrl: devConsumeBaseUrl || rawBuildGlobals.__ENDPOINTS__.consume.baseUrl,
          },
          pay: {
            ...rawBuildGlobals.__ENDPOINTS__.pay,
            baseUrl: devPayBaseUrl || rawBuildGlobals.__ENDPOINTS__.pay.baseUrl,
          },
        },
      }
    : rawBuildGlobals

const GLOBAL_NAMES = Object.keys(BUILD_GLOBALS)

// 全仓实际读取 __ENDPOINTS__ / __API_ORIGIN__ / __APP_VERSION__ / __APP_VERSION_CODE__ / __INTERNAL_BUILD__ 的文件白名单
const BUILD_GLOBAL_CONSUMERS = new Set([
  path.join(repoRoot, 'packages', 'app-config', 'src', 'runtime.ts'),
  path.join(repoRoot, 'apps', 'mobile', 'src', 'presentation', 'settings', 'SettingsScreen.tsx'),
  path.join(repoRoot, 'apps', 'mobile', 'src', 'shell', 'useStartupUpdateGate.ts'),
])

const injectBuildGlobals = ({ types: t }) => ({
  name: 'jingluo-inject-build-globals',
  visitor: {
    Program: {
      enter(programPath, state) {
        const filename = String(state.filename || '')
        if (!BUILD_GLOBAL_CONSUMERS.has(filename)) return
        const code = state.file && state.file.code
        if (typeof code !== 'string') return
        const used = GLOBAL_NAMES.filter((name) => code.includes(name))
        if (used.length === 0) return
        const statements = used.map((name) => {
          const member = t.memberExpression(t.identifier('globalThis'), t.identifier(name))
          return t.ifStatement(
            t.binaryExpression('===', t.unaryExpression('typeof', member), t.stringLiteral('undefined')),
            t.expressionStatement(t.assignmentExpression('=', member, t.valueToNode(BUILD_GLOBALS[name]))),
          )
        })
        programPath.unshiftContainer('body', statements)
      },
    },
  },
})

const presetExpo = require.resolve('babel-preset-expo', {
  paths: [path.dirname(require.resolve('expo/package.json'))],
})

const ANDROID_PLATFORM_SHIM = path.join(__dirname, 'web', 'androidPlatformShim.js')
const ANDROID_IDENTITY_ENABLED = process.env.JINGLUO_ANDROID_IDENTITY === '1'

const injectAndroidPlatformIdentity = ({ types: t }) => {
  const shimSpecifierFor = (state) => {
    const filename = String(state.filename || '')
    if (!filename || !filename.startsWith(repoRoot) || filename.includes(`${SEP}node_modules${SEP}`)) return null
    if (filename === ANDROID_PLATFORM_SHIM) return null
    const relative = path.relative(path.dirname(filename), ANDROID_PLATFORM_SHIM).split(SEP).join('/')
    return relative.startsWith('.') ? relative : `./${relative}`
  }

  const onDeclaration = (nodePath, state) => {
    const source = nodePath.node.source
    if (!source || source.value !== 'react-native') return
    const specifier = shimSpecifierFor(state)
    if (specifier !== null) nodePath.node.source = t.stringLiteral(specifier)
  }

  return {
    name: 'jingluo-android-platform-identity',
    visitor: {
      ImportDeclaration: onDeclaration,
      ExportNamedDeclaration: onDeclaration,
      ExportAllDeclaration: onDeclaration,
      CallExpression(nodePath, state) {
        const callee = nodePath.node.callee
        if (!t.isIdentifier(callee, { name: 'require' }) && !t.isImport(callee)) return
        const [argument] = nodePath.node.arguments
        if (!t.isStringLiteral(argument) || argument.value !== 'react-native') return
        const specifier = shimSpecifierFor(state)
        if (specifier !== null) nodePath.node.arguments[0] = t.stringLiteral(specifier)
      },
    },
  }
}

// 注入值纳入 Babel 缓存键，避免版本号/端点变更后命中旧缓存
const BUILD_GLOBALS_CACHE_KEY = `${JSON.stringify(BUILD_GLOBALS)}:${ANDROID_IDENTITY_ENABLED ? 1 : 0}`

module.exports = function (api) {
  api.cache.using(() => BUILD_GLOBALS_CACHE_KEY)
  return {
    presets: [[presetExpo, {}]],
    plugins: ANDROID_IDENTITY_ENABLED ? [injectBuildGlobals, injectAndroidPlatformIdentity] : [injectBuildGlobals],
  }
}
