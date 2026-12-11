/**
 * Config plugin：将带 CMakeLists.txt 的库级 C++ 模块 buildStagingDirectory 设为短 ASCII 路径（默认 C:/jl-cxx），
 * 避免 Windows 260 字符路径上限导致 ninja mkdir 失败。需用 plugins.withId（不能用 afterEvaluate）。
 */
const { createRunOncePlugin, withProjectBuildGradle } = require('@expo/config-plugins')
const { appendIfMissing } = require('./_shared.cjs')

const SENTINEL = 'JINGLUO_CMAKE_STAGING'
const STAGING_ROOT = process.env.JINGLUO_CXX_STAGING || 'C:/jl-cxx'

const injectedBlock = `
// -------------------- ${SENTINEL} begin --------------------
// 由 apps/mobile/plugins/withCmakeStagingDir.js 注入；prebuild 会重写本文件，不要手改。
def jingluoCxxStagingRoot = new File('${STAGING_ROOT}')
def jingluoApplyStaging = { jingluoSub ->
  if (!new File(jingluoSub.projectDir, 'CMakeLists.txt').exists()) { return }
  def jingluoAndroid = jingluoSub.extensions.findByName('android')
  if (jingluoAndroid == null) { return }
  def jingluoStaging = new File(jingluoCxxStagingRoot, jingluoSub.name)
  jingluoStaging.mkdirs()
  try {
    jingluoAndroid.externalNativeBuild.cmake.buildStagingDirectory = jingluoStaging
    println '[' + '${SENTINEL}' + '] ' + jingluoSub.name + ' -> ' + jingluoStaging
  } catch (Exception jingluoStagingError) {
    println '[' + '${SENTINEL}' + '] 跳过 ' + jingluoSub.name + '：' + jingluoStagingError.message
  }
}
subprojects { jingluoSub ->
  jingluoSub.plugins.withId('com.android.library') { jingluoApplyStaging(jingluoSub) }
  jingluoSub.plugins.withId('com.android.application') { jingluoApplyStaging(jingluoSub) }
}
// -------------------- ${SENTINEL} end --------------------
`

const injectStagingDir = (contents) => appendIfMissing(contents, SENTINEL, injectedBlock, '\n')

const withCmakeStagingDir = (config) =>
  withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error(`withCmakeStagingDir：android/build.gradle 不是 groovy（language=${cfg.modResults.language}）`)
    }
    cfg.modResults.contents = injectStagingDir(cfg.modResults.contents)
    return cfg
  })

module.exports = createRunOncePlugin(withCmakeStagingDir, 'with-cmake-staging-dir', '0.1.0')
module.exports.injectStagingDir = injectStagingDir
module.exports.STAGING_ROOT = STAGING_ROOT
