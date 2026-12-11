/**
 * `scripts/lib/build-globals.mjs` 的类型声明（Issue #65）。
 *
 * 为什么要有这个文件：实现必须是 `node` 能直接跑、也能被 `.mjs` 脚本 / `babel.config.js` /
 * `metro.config.js` `require()` 的 `.mjs`（没有构建步骤）；而 `rspack.config.ts` 是 TypeScript，
 * tsc 在 NodeNext 下把 `./scripts/lib/build-globals.mjs` 解析到本文件。
 * 声明与实现一一对应，改导出名 / 签名必须同步改这里，否则 `pnpm type` 直接红
 * （与 `compatBaseline.d.mts` 同一套约定）。
 */

export declare const ENDPOINTS_FILE: string
export declare const ROOT_PACKAGE_FILE: string

/** 空值/缺失时的错误码：`err.code` 恒等于这个字符串 */
export declare const BUILD_GLOBALS_EMPTY_CODE: 'E_BUILD_GLOBALS_EMPTY'

export declare const BUILD_GLOBAL_NAMES: readonly string[]

/** `__ENDPOINTS__` 的运行时子集（= packages/app-config/src/schema.ts 的 InjectedEndpoints） */
export interface InjectedEndpoints {
  chatBaseUrl: string
  inviteBaseUrl: string
  feedbackUrl: string
  legacyHosts: string[]
  dlPrimaryBase: string
  dlFallbackBase: string
}

/** 五个构建期标识符的裸值 */
export interface BuildGlobals {
  __ENDPOINTS__: InjectedEndpoints
  __API_ORIGIN__: string
  __INTERNAL_BUILD__: boolean
  __APP_VERSION__: string
  __APP_VERSION_CODE__: number
}

/** 调用点可以覆盖的值；`__ENDPOINTS__` 不可覆盖（只能来自 config/endpoints.json） */
export type BuildGlobalsOverrides = Partial<BuildGlobals>

/** 报错文案里的出处（默认就是仓库里的那两份真源） */
export interface BuildGlobalsSources {
  endpointsFile: string
  packageFile: string
}

/** `loadBuildGlobals()` 的返回值 */
export interface BuildGlobalsBundle {
  /** 裸值（babel / metro 的运行时注入用） */
  globals: Readonly<BuildGlobals>
  /** 已 `JSON.stringify` 的值（rspack DefinePlugin 用） */
  defineValues: Record<string, string>
  /** `__ENDPOINTS__` 子集 */
  endpoints: Readonly<InjectedEndpoints>
}

export declare const assertBuildGlobals: (
  globals: BuildGlobalsOverrides,
  files?: Partial<BuildGlobalsSources>
) => BuildGlobalsOverrides

export declare const loadBuildGlobals: (overrides?: BuildGlobalsOverrides) => BuildGlobalsBundle
