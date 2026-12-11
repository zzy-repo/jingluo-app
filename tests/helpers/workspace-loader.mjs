/**
 * Node ESM loader 的「工作区包名 → 源码」映射片段 —— 移动端装配类用例共用的那一段。
 *
 * 为什么要这个文件：仓库**没有 pnpm workspace link**（`pnpm install` 禁用），`@jingluo/*` 裸包名只能靠
 * 各处的 paths / resolve hook 手工映射。`mobile-account-billing-assembly` 与 `mobile-presentation-contract`
 * 两个用例各自持有一份 `LOADER_SOURCE`（宿主桩不同：前者要 fflate / capacitor / zustand / idb / expo-constants /
 * react-native，后者只要其中一部分），但那 10 行 `WORKSPACE_MAP` 是逐字相同的，
 * 于是 check:test-duplication 的 R1 判了一处 21 行重复。
 *
 * 这里只放**逐字相同**的那一段：仓库根 URL + 10 条包名映射。各用例自己的宿主桩与兜底解析规则仍留在各自文件里。
 */

/** 仓库根（`tests/helpers/` 的上两级）；loader 源码里用它拼 `new URL(相对路径, REPO_ROOT)` */
export const REPO_ROOT_URL = new URL('../../', import.meta.url).href

/**
 * 包名 → 源码相对路径（顺序即 `new Map([...])` 的书写顺序，与 dom-env.mjs 的同口径映射保持一致）。
 * 加一条时两边一起加：这里与 `tests/helpers/dom-env.mjs:resolveWorkspacePackage`。
 */
export const WORKSPACE_PACKAGE_PATHS = [
  ['@jingluo/account', 'packages/account/src/index.ts'],
  ['@jingluo/account/ports', 'packages/account/src/ports.ts'],
  ['@jingluo/account/errors', 'packages/account/src/errors.ts'],
  ['@jingluo/account/transport', 'packages/account/src/transport/authTransport.ts'],
  ['@jingluo/billing', 'packages/billing/src/index.ts'],
  ['@jingluo/billing/wallet', 'packages/billing/src/wallet/service.ts'],
  ['@jingluo/billing/purchases', 'packages/billing/src/purchases/service.ts'],
  ['@jingluo/billing/ports', 'packages/billing/src/ports.ts'],
  ['@jingluo/billing/security', 'packages/billing/src/security/redact.ts'],
  ['@jingluo/app-config', 'packages/app-config/src/index.ts'],
]

/**
 * loader 里 `resolve()` 的**工作区解析尾段**（生成的是源码文本，loader 在 register 的 data: 模块里求值）：
 *   1. 其余 `@jingluo/*`（contracts / core / infrastructure…）按 `packages/<pkg>/src/<rel>.ts` 三候选解析，
 *      口径与 `tests/helpers/dom-env.mjs:resolveWorkspacePackage` 同一份（含 exports 名 ≠ 文件名的两处不规则）；
 *   2. `WORKSPACE_MAP` 里那几条显式入口；
 *   3. 相对 `./x.js` → 同目录 `x.ts` 的改写。
 *
 * 宿主桩（fflate / react-native / expo-* 之类）每个用例不一样，留在各自文件的 resolve 开头；
 * 这一段是逐字相同的，所以从这里生成。
 */
export const workspaceResolveBody = () => `  // 其余 @jingluo 包（contracts / core / infrastructure）：与 dom-env.mjs 同口径解析
  if (specifier.startsWith('@jingluo/') && !WORKSPACE_MAP.has(specifier)) {
    const parts = specifier.slice('@jingluo/'.length).split('/')
    const pkg = parts[0]
    let rel = parts.length === 1 ? 'index' : parts.slice(1).join('/')
    // exports 名 ≠ 文件名的入口（与 dom-env.mjs 的 irregular 同一份）
    if (pkg === 'infrastructure' && rel === 'backup/private-dir') rel = 'backup/private-dir-adapter'
    if (pkg === 'infrastructure' && rel === 'storage/sqlite/compaction') rel = 'storage/sqlite/compactionStore'
    for (const cand of [
      'packages/' + pkg + '/src/' + rel + '.ts',
      'packages/' + pkg + '/src/' + rel + '/index.ts',
      'packages/' + pkg + '/' + rel + '.ts',
    ]) {
      const url = new URL(cand, REPO_ROOT)
      if (existsSync(fileURLToPath(url))) {
        return nextResolve(url.href, context)
      }
    }
  }
  const mapped = WORKSPACE_MAP.get(specifier)
  if (mapped && existsSync(fileURLToPath(mapped))) {
    return nextResolve(mapped.href, context)
  }

  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    specifier.endsWith('.js') &&
    context.parentURL
  ) {
    const tsSpecifier = specifier.slice(0, -3) + '.ts'
    const candidate = new URL(tsSpecifier, context.parentURL)
    if (candidate.protocol === 'file:' && existsSync(fileURLToPath(candidate))) {
      return nextResolve(tsSpecifier, context)
    }
  }
`

/**
 * 生成 loader 源码里的 `const WORKSPACE_MAP = new Map([...])` 字面量。
 * 生成出来的是**源码文本**（loader 在 register 的 data: 模块里求值），不是运行期对象。
 */
export const workspaceMapSource = () =>
  [
    'const WORKSPACE_MAP = new Map([',
    ...WORKSPACE_PACKAGE_PATHS.map(
      ([specifier, relative]) => `  [${JSON.stringify(specifier)}, new URL(${JSON.stringify(relative)}, REPO_ROOT)],`,
    ),
    '])',
  ].join('\n')
