/**
 * Config plugin：将仓库根 src/ 与 packages/ 纳入 Android JS bundle 任务的输入指纹（防假 UP-TO-DATE）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createRunOncePlugin, withAppBuildGradle } from '@expo/config-plugins'
import type { ConfigPlugin } from '@expo/config-plugins'
import shared from './_shared.cjs'

export const MARKER_BEGIN = '// >>> jingluo:shared-source-bundle-inputs >>>'
export const MARKER_END = '// <<< jingluo:shared-source-bundle-inputs <<<'
export const SNIPPET_RELATIVE_PATH = 'apps/mobile/plugins/android/shared-source-bundle-inputs.gradle'

export type SharedSourceBundleInputsProps = {
  readonly snippetPath?: string
}

/** 幂等注入：已有 marker 则整块替换，否则追加到文件末尾。 */
export const injectSnippet = (contents: string, snippet: string): string =>
  shared.upsertSentinelBlock(contents, {
    begin: MARKER_BEGIN,
    end: MARKER_END,
    body: snippet.trimEnd(),
  }) as string

const withPatchedAppBuildGradle: ConfigPlugin<SharedSourceBundleInputsProps> = (config, props) =>
  withAppBuildGradle(config, (cfg) => {
    const snippetPath = props?.snippetPath ?? path.join(shared.findRepoRoot(), SNIPPET_RELATIVE_PATH)
    let snippet: string
    try {
      snippet = readFileSync(snippetPath, 'utf8')
    } catch (error) {
      throw new Error(
        `withSharedSourceBundleInputs：读不到 Gradle 片段 ${snippetPath}` +
          `（${error instanceof Error ? error.message : String(error)}）`,
      )
    }
    cfg.modResults.contents = injectSnippet(cfg.modResults.contents, snippet)
    return cfg
  })

export const withSharedSourceBundleInputs: ConfigPlugin<SharedSourceBundleInputsProps> =
  createRunOncePlugin(withPatchedAppBuildGradle, 'with-shared-source-bundle-inputs', '0.1.0')

export default withSharedSourceBundleInputs
