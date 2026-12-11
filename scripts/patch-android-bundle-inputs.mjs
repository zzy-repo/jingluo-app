#!/usr/bin/env node
/**
 * patch-android-bundle-inputs.mjs —— 把「共享源码进 bundle 输入指纹」的 Gradle 补丁写回
 * **已生成的** `apps/mobile/android/app/build.gradle`（幂等）。
 *
 * 为什么需要一个独立脚本（而不是只靠 config plugin）：
 *   · `apps/mobile/android/` 是 `expo prebuild` 的生成物（`.gitignore` 第 67 行），config plugin
 *     （`apps/mobile/plugins/withSharedSourceBundleInputs.ts`）只在**下次 prebuild 时**才生效；
 *   · 但日常出包不会每次 prebuild（`scripts/build-android.mjs --gradle-only`、直接 gradlew、
 *     `scripts/build-android-release.sh` 都是对现成的 android/ 跑 Gradle）。这段窗口里补丁必须有人补，
 *     否则「改了根 src/ 却把旧 JS 打进 APK」立刻复发。
 *
 * 与 config plugin 的分工：两者读**同一份**片段
 * `apps/mobile/plugins/android/shared-source-bundle-inputs.gradle`（唯一真源），
 * 用同一对 marker 做幂等替换。片段内容只改那一个文件，这里不用跟着改。
 *
 * 用法：
 *   node scripts/patch-android-bundle-inputs.mjs                # 幂等补丁（已是最新则什么都不做）
 *   node scripts/patch-android-bundle-inputs.mjs --check        # 只检查；缺补丁 / 片段过期 → exit 1
 *   node scripts/patch-android-bundle-inputs.mjs --print         # 只打印片段，不写盘
 *   node scripts/patch-android-bundle-inputs.mjs --gradle-file <path>   # 指定生成物路径
 *
 * 退出码：0 通过 / 1 生成物或片段不满足（会写明原因）/ 2 用法错误
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const SNIPPET_PATH = path.join(ROOT, 'apps', 'mobile', 'plugins', 'android', 'shared-source-bundle-inputs.gradle')
const DEFAULT_GRADLE_FILE = path.join(ROOT, 'apps', 'mobile', 'android', 'app', 'build.gradle')

/** 与 apps/mobile/plugins/withSharedSourceBundleInputs.ts 的 MARKER_BEGIN / MARKER_END 必须逐字一致。 */
const MARKER_BEGIN = '// >>> jingluo:shared-source-bundle-inputs >>>'
const MARKER_END = '// <<< jingluo:shared-source-bundle-inputs <<<'

const USAGE = `用法：
  node scripts/patch-android-bundle-inputs.mjs [--check | --print] [--gradle-file <path>]

  （无参数）            幂等写入补丁；已是最新则不改文件
  --check               只检查，缺补丁或片段过期 → exit 1（给 CI / 出包脚本当闸门用）
  --print               打印将要内联的片段，不写盘
  --gradle-file <path>  指定生成物（默认 apps/mobile/android/app/build.gradle）
  -h, --help            这份说明`

const die = (message) => {
  process.stderr.write(`[patch-android-bundle-inputs] ${message}\n`)
  process.exit(1)
}

const parseArgs = (argv) => {
  const options = { check: false, print: false, gradleFile: DEFAULT_GRADLE_FILE, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') options.help = true
    else if (arg === '--check') options.check = true
    else if (arg === '--print') options.print = true
    else if (arg === '--gradle-file') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) die('--gradle-file 缺少取值')
      options.gradleFile = path.resolve(value)
      i += 1
    } else die(`未知参数 ${arg}（用 --help 看用法)\n\n${USAGE}`)
  }
  return options
}

/** 与 config plugin 里的 injectSnippet 同一算法：有 marker 整块替换，没有就追加。 */
const injectSnippet = (contents, snippet) => {
  const block = `${MARKER_BEGIN}\n${snippet.trimEnd()}\n${MARKER_END}`
  const begin = contents.indexOf(MARKER_BEGIN)
  const end = contents.indexOf(MARKER_END)
  if (begin >= 0 && end > begin) {
    return `${contents.slice(0, begin)}${block}${contents.slice(end + MARKER_END.length)}`
  }
  return `${contents.trimEnd()}\n\n${block}\n`
}

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }

  if (!fs.existsSync(SNIPPET_PATH)) die(`缺少 Gradle 片段：${SNIPPET_PATH}`)
  const snippet = fs.readFileSync(SNIPPET_PATH, 'utf8')

  if (options.print) {
    process.stdout.write(`${MARKER_BEGIN}\n${snippet.trimEnd()}\n${MARKER_END}\n`)
    return
  }

  if (!fs.existsSync(options.gradleFile)) {
    die(
      `找不到生成物 ${options.gradleFile}。\n` +
        '  先跑一次 prebuild（node scripts/build-android.mjs，或 pnpm --filter @jingluo/mobile prebuild），' +
        '再回来补丁 —— 对不存在的文件「成功」是最坏的一种通过。',
    )
  }

  const before = fs.readFileSync(options.gradleFile, 'utf8')
  const after = injectSnippet(before, snippet)

  if (after === before) {
    process.stdout.write(`[patch-android-bundle-inputs] 已是最新，无需改动：${options.gradleFile}\n`)
    return
  }

  if (options.check) {
    die(
      `补丁缺失或过期：${options.gradleFile}\n` +
        '  没有这段补丁时，改仓库根 src/ 或 packages/ 之后 assembleRelease 会判 ' +
        'createBundleReleaseJsAndAssets UP-TO-DATE，把旧 JS 打进 APK。\n' +
        '  修复：node scripts/patch-android-bundle-inputs.mjs',
    )
  }

  fs.writeFileSync(options.gradleFile, after, 'utf8')
  process.stdout.write(
    `[patch-android-bundle-inputs] 已写入 ${options.gradleFile}\n` +
      `  片段来源：${path.relative(ROOT, SNIPPET_PATH)}（${snippet.split('\n').length} 行）\n`,
  )
}

main()
