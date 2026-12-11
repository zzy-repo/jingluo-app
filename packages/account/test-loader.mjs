import { register } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  // 工作区没有 node_modules 链接：`@jingluo/contracts/<sub>` 直接映射到契约包源码（零依赖纯 TS）。
  const contracts = /^@jingluo\/contracts\/([A-Za-z0-9_-]+)$/.exec(specifier)
  if (contracts) {
    const target = new URL(`../contracts/src/${contracts[1]}.ts`, import.meta.url)
    if (existsSync(fileURLToPath(target))) {
      return nextResolve(target.href, context)
    }
  }
  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    specifier.endsWith('.js') &&
    context.parentURL
  ) {
    const tsSpecifier = `${specifier.slice(0, -3)}.ts`
    const candidate = new URL(tsSpecifier, context.parentURL)
    if (candidate.protocol === 'file:' && existsSync(fileURLToPath(candidate))) {
      return nextResolve(tsSpecifier, context)
    }
  }
  return nextResolve(specifier, context)
}

if (!import.meta.url.endsWith('?hook')) {
  register(new URL('./test-loader.mjs?hook', import.meta.url))
}
