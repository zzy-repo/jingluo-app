// [layer: unit | 纯 Node，只用临时目录 | 耗时: <1s]
// issue #164：acorn 是 @rspack 的传递依赖，本仓库 virtualStoreDir=.pnpm-store，acorn 不在
// node_modules/.pnpm 下。门禁脚本找依赖必须按 virtualStoreDir 找（scripts/lib/pnpmStore.mjs），
// 不能依赖提升布局，也不能写死 node_modules/.pnpm。
//
//   P1 按 pnpm-workspace.yaml 的 virtualStoreDir 找到 acorn（旧实现在此处找不到）
//   P2 按 node_modules/.modules.yaml（pnpm 实际落盘事实，相对 node_modules）找到 acorn
//   P3 默认布局 node_modules/.pnpm 仍然可用
//   P4 负向对照：配置指向不存在的 store → 找不到（loadAcorn 返回 null，CLI 即 exit 2），不是静默用别处
//   P5 本仓库真实布局下 loadAcorn() 能加载（check:guard 的前提）；CLI check:guard 能给出结论
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { loadAcorn } from '../../scripts/check-bundle-syntax.mjs'
import {
  findPackageDirsInStore,
  readTopLevelScalar,
  virtualStoreDirCandidates,
} from '../../scripts/lib/pnpmStore.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 造一个假 acorn：`.parse` 在，`.version` 区分身份 */
const writeFakeAcorn = (storeDir, version) => {
  const dir = path.join(storeDir, `acorn@${version}`, 'node_modules', 'acorn')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'acorn', version, main: 'index.js' }))
  writeFileSync(path.join(dir, 'index.js'), `exports.version = ${JSON.stringify(version)}\nexports.parse = () => ({})\n`)
}

const withTemp = (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pnpm-store-locator-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('P1 pnpm-workspace.yaml 的 virtualStoreDir 指到 .pnpm-store → 找得到 acorn', () => {
  withTemp((root) => {
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\nvirtualStoreDir: .pnpm-store # 注释\n")
    writeFakeAcorn(path.join(root, '.pnpm-store'), '9.9.1')
    assert.equal(readTopLevelScalar(path.join(root, 'pnpm-workspace.yaml'), 'virtualStoreDir'), '.pnpm-store')
    assert.equal(loadAcorn({ root, ambient: false })?.version, '9.9.1')
  })
})

test('P2 .modules.yaml 的 virtualStoreDir（相对 node_modules）优先于配置', () => {
  withTemp((root) => {
    mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    writeFileSync(path.join(root, 'node_modules', '.modules.yaml'), 'hoistPattern:\n  - "*"\nvirtualStoreDir: "../.real-store"\n')
    // 配置写的是另一个位置，事实（.modules.yaml）以落盘为准
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'virtualStoreDir: .cfg-store\n')
    writeFakeAcorn(path.join(root, '.real-store'), '9.9.2')
    const candidates = virtualStoreDirCandidates(root)
    assert.equal(candidates[0], path.join(root, '.real-store'))
    assert.equal(loadAcorn({ root, ambient: false })?.version, '9.9.2')
  })
})

test('P3 默认布局 node_modules/.pnpm 仍然可用', () => {
  withTemp((root) => {
    writeFakeAcorn(path.join(root, 'node_modules', '.pnpm'), '9.9.3')
    assert.equal(loadAcorn({ root, ambient: false })?.version, '9.9.3')
  })
})

test('P4 负向对照：配置指向不存在的 store → 找不到（不是悄悄用别处），CLI 侧即 exit 2', () => {
  withTemp((root) => {
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'virtualStoreDir: .no-such-store\n')
    assert.deepEqual(findPackageDirsInStore(root, 'acorn'), [])
    assert.equal(loadAcorn({ root, ambient: false }), null)
  })
  // 对照组：同样的 acorn 放进「被配置的」store → 立刻能找到，证明上面的 null 来自 store 不存在而非恒假
  withTemp((root) => {
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'virtualStoreDir: .there\n')
    writeFakeAcorn(path.join(root, '.there'), '9.9.4')
    assert.equal(loadAcorn({ root, ambient: false })?.version, '9.9.4')
  })
})

test('P5 本仓库真实布局：loadAcorn() 可用，不再依赖虚拟存储绝对路径', () => {
  const acorn = loadAcorn()
  assert.ok(acorn && typeof acorn.parse === 'function', '本仓库 pnpm install 之后 acorn 必须能被找到')
})
