/**
 * Config plugin：为 release R8 保留本地 Expo Module `jingluo-native`（类名与 @JavascriptInterface 方法）。
 * 幂等哨兵 `JINGLUO_NATIVE_KEEP`，重复 prebuild 不会重复追加。
 */
const fs = require('fs')
const path = require('path')
const { createRunOncePlugin, withDangerousMod } = require('@expo/config-plugins')
const { appendIfMissing } = require('./_shared.cjs')

const SENTINEL = 'JINGLUO_NATIVE_KEEP'

const rulesBlock = `
# -------------------- ${SENTINEL} begin --------------------
# 由 apps/mobile/plugins/withJingluoProguardRules.js 注入；prebuild 会重写本文件，不要手改。
-keep class expo.modules.jingluonative.** { *; }
-keepnames class expo.modules.jingluonative.** { *; }
-keepclassmembers class expo.modules.jingluonative.** {
    @android.webkit.JavascriptInterface <methods>;
}
# -------------------- ${SENTINEL} end --------------------
`

const injectKeepRules = (contents) => appendIfMissing(contents, SENTINEL, rulesBlock)

const withJingluoProguardRules = (config) =>
  withDangerousMod(config, [
    'android',
    async (cfg) => {
      const rulesFile = path.join(cfg.modRequest.platformProjectRoot, 'app', 'proguard-rules.pro')
      const existing = fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, 'utf8') : ''
      const next = injectKeepRules(existing)
      if (next !== existing || !fs.existsSync(rulesFile)) {
        fs.mkdirSync(path.dirname(rulesFile), { recursive: true })
        fs.writeFileSync(rulesFile, next, 'utf8')
      }
      return cfg
    },
  ])

module.exports = createRunOncePlugin(withJingluoProguardRules, 'with-jingluo-proguard-rules', '0.1.0')
module.exports.injectKeepRules = injectKeepRules
module.exports.SENTINEL = SENTINEL
