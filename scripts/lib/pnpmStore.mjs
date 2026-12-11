/**
 * pnpm 虚拟 store（virtualStoreDir）的定位器 —— 让门禁脚本不依赖「依赖被提升到哪」。
 *
 * 背景（issue #164，#54 的修复 eedf284 从未落地）：本仓库 `pnpm-workspace.yaml` 把
 * `virtualStoreDir` 设成 `.pnpm-store`（#8，缩短 Windows 长路径），于是 acorn 这类「@rspack 的传递依赖、
 * 不在 package.json 里」的包实际落在 `<root>/.pnpm-store/acorn@x/node_modules/acorn`，而
 * 旧代码只查 `require.resolve('acorn')` 和写死的 `node_modules/.pnpm`，两处都落空 → check:guard /
 * check:legacy / check:matrix 全部 exit 2。
 *
 * 虚拟 store 的位置按可信度依次取（找到第一个存在的目录就用，也都会返回供调用方逐个尝试）：
 *   1. `node_modules/.modules.yaml` 的 `virtualStoreDir`（pnpm 实际落盘的事实，相对 node_modules 解析）
 *   2. `pnpm-workspace.yaml` 的 `virtualStoreDir`（配置，相对仓库根）
 *   3. 默认的 `node_modules/.pnpm`
 *
 * 这里只读文件、不起 pnpm 子进程（快、可在测试里指向临时目录），也不写任何东西。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

/** 取 YAML 顶层 `key: value` 的标量值（去引号与行尾注释）；没有就 null。只服务这两份简单文件，不是通用 YAML 解析 */
export const readTopLevelScalar = (file, key) => {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(new RegExp(`^\\s{0,2}"?${key}"?\\s*:\\s*(.*?)\\s*$`))
    if (!match) continue
    let value = match[1].replace(/\s+#.*$/, '').trim()
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    return value === '' ? null : value
  }
  return null
}

/**
 * 返回候选 virtualStoreDir（绝对路径，去重，保持可信度顺序）。**不检查是否存在** —— 由调用方决定
 * 「配置指向不存在的 store」算不算失败（check:guard 的负向对照就靠这个：找不到 → exit 2）。
 */
export const virtualStoreDirCandidates = (root) => {
  const candidates = []
  const push = (dir) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir)
  }
  const modulesDir = path.join(root, 'node_modules')
  const actual = readTopLevelScalar(path.join(modulesDir, '.modules.yaml'), 'virtualStoreDir')
  if (actual) push(path.resolve(modulesDir, actual))
  const configured = readTopLevelScalar(path.join(root, 'pnpm-workspace.yaml'), 'virtualStoreDir')
  if (configured) push(path.resolve(root, configured))
  push(path.join(modulesDir, '.pnpm'))
  return candidates
}

/**
 * 在各候选 store 里找名为 `<name>@…` 的包目录，返回包根目录列表（`<store>/<name>@x/node_modules/<name>`）。
 * pnpm 的「私有提升」目录 `<store>/node_modules/<name>` 也算一个落点。
 */
export const findPackageDirsInStore = (root, name) => {
  const found = []
  for (const store of virtualStoreDirCandidates(root)) {
    let entries
    try {
      entries = readdirSync(store)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.startsWith(`${name}@`)) continue
      const dir = path.join(store, entry, 'node_modules', name)
      if (existsSync(dir)) found.push(dir)
    }
    const hoisted = path.join(store, 'node_modules', name)
    if (existsSync(hoisted)) found.push(hoisted)
  }
  return found
}
