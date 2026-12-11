/**
 * NO-CROSS-SDK —— `@jingluo/responses-sdk` 必须与 `@jingluo/attachment-sdk` 互不依赖。
 *
 * 为什么要有这条断言（而不只靠 check-mono-boundaries 的 MONO-SDK-ISOLATION）：
 * 门禁只在跑 CI 时说话，而「独立 SDK」这个卖点是在**写代码的那一刻**被破坏的 ——
 * 有人为了让 Responses 的请求体带上一份附件正文，顺手 `import '@jingluo/attachment-sdk'`，
 * 两个包当场绑死：换附件实现就要连带发布 Responses 包，反向也一样。
 *
 * 本测试是**静态**的：只读文本，不 import 被测包（不需要 ts 转译、不依赖 node_modules）。
 * 三条断言：
 *   ① 包内 `src/**` 任何文件都不出现 attachment 字样（含注释与注释里的路径）；
 *   ② `package.json` 的 dependencies 为空，且 exports 只开放 "." —— 不留后门子路径；
 *   ③ 反向：兄弟包若已存在，其 `src/**` 也不得出现本包的名字。
 *
 * 用法：node packages/responses-sdk/__tests__/no-cross-sdk.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..')
const SELF = fileURLToPath(import.meta.url)

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      walk(full, out)
    } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const files = walk(path.join(PKG_ROOT, 'src')).filter((file) => file !== SELF)

// ① 包内源码不得出现另一个 SDK 的名字
assert.ok(files.length > 0, 'src/ 下应当有源码文件')
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(
    /attachment/i.test(text),
    false,
    `${path.relative(REPO_ROOT, file)} 出现了 attachment 字样：Responses SDK 不得依赖附件解析 SDK`
  )
}

// ② package.json：零依赖 + 只开放根入口
const manifest = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))
assert.deepEqual(manifest.dependencies ?? {}, {}, 'responses-sdk 的 dependencies 必须为空')
assert.equal(manifest.private, true, 'responses-sdk 必须 private: true（不进发布链路）')
assert.equal(manifest.type, 'module', 'responses-sdk 必须是 ESM（包内引用全是 ./xxx.js）')
assert.deepEqual(
  Object.keys(manifest.exports ?? {}),
  ['.'],
  'exports 只开放 "."：子路径会把内部文件变成对外契约，也会留出穿透的缝'
)
assert.equal(manifest.exports['.'], './src/index.ts', 'exports["."] 必须指向 ./src/index.ts')

// ③ 反向：附件 SDK 若已落地，它也不得依赖本包（读它的源码，不改它）
const sibling = path.join(REPO_ROOT, 'packages', 'attachment-sdk', 'src')
if (fs.existsSync(sibling)) {
  for (const file of walk(sibling)) {
    const text = fs.readFileSync(file, 'utf8')
    assert.equal(
      /responses-sdk/.test(text),
      false,
      `${path.relative(REPO_ROOT, file)} 出现了 responses-sdk：附件 SDK 不得依赖 Responses SDK`
    )
  }
}

console.log(`✓ no-cross-sdk：${files.length} 个源文件、package.json 与兄弟包均未出现跨 SDK 引用`)
