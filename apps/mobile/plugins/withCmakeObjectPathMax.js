/**
 * Config plugin：为 app 级 codegen CMake 工程注入 `-DCMAKE_OBJECT_PATH_MAX=128`（CMake 3.22 硬下限，
 * 绕开 Windows 260 字符路径限制；幂等哨兵 `CMAKE_OBJECT_PATH_MAX`）。
 */
const { createRunOncePlugin, withAppBuildGradle } = require('@expo/config-plugins')

const CMAKE_ARGUMENT = '-DCMAKE_OBJECT_PATH_MAX=128'
const SENTINEL = 'CMAKE_OBJECT_PATH_MAX'

const findMatchingBrace = (source, openBraceIndex) => {
  let depth = 0
  for (let i = openBraceIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}' && --depth === 0) return i
  }
  return -1
}

const injectedBlock = (indent) =>
  `${indent}externalNativeBuild {\n${indent}    cmake {\n${indent}        arguments "${CMAKE_ARGUMENT}"\n${indent}    }\n${indent}}\n`

const injectCmakeArgument = (contents) => {
  if (contents.includes(SENTINEL)) return contents
  const androidOpen = /^android\s*\{/m.exec(contents)
  if (!androidOpen) throw new Error('withCmakeObjectPathMax：app/build.gradle 里找不到顶层 `android {` 块')
  const androidClose = findMatchingBrace(contents, androidOpen.index + androidOpen[0].length - 1)
  if (androidClose === -1) throw new Error('withCmakeObjectPathMax：`android {` 块花括号不配对')

  const androidBody = contents.slice(androidOpen.index, androidClose)
  const dcMatch = /^[ \t]*defaultConfig\s*\{/m.exec(androidBody)
  if (dcMatch) {
    const start = androidOpen.index + dcMatch.index
    const nl = contents.indexOf('\n', start)
    const lineEnd = nl === -1 ? contents.length : nl
    const innerIndent = `${/^[ \t]*/.exec(dcMatch[0])[0]}    `
    return contents.slice(0, lineEnd + 1) + injectedBlock(innerIndent) + contents.slice(lineEnd + 1)
  }

  const closeLineStart = contents.lastIndexOf('\n', androidClose) + 1
  const blockIndent = /^[ \t]*/.exec(contents.slice(closeLineStart, androidClose))[0]
  const created = `${blockIndent}    defaultConfig {\n${injectedBlock(`${blockIndent}        `)}${blockIndent}    }\n`
  return contents.slice(0, closeLineStart) + created + contents.slice(closeLineStart)
}

const withCmakeObjectPathMax = (config) =>
  withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error(`withCmakeObjectPathMax：app/build.gradle 不是 groovy（language=${cfg.modResults.language}）`)
    }
    cfg.modResults.contents = injectCmakeArgument(cfg.modResults.contents)
    return cfg
  })

module.exports = createRunOncePlugin(withCmakeObjectPathMax, 'with-cmake-object-path-max', '0.1.0')
module.exports.injectCmakeArgument = injectCmakeArgument
module.exports.CMAKE_ARGUMENT = CMAKE_ARGUMENT
