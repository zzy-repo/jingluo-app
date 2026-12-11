// [layer: unit | 依赖: 无（纯文本扫描） | 耗时: <100ms]
// 双 SDK 零依赖门禁（attachment-sdk 侧）：
//   · 本包任何文件的 **import 说明符**里都不许出现 responses；
//   · package.json 的 dependencies / peerDependencies / devDependencies 里都不许出现 @jingluo/responses-sdk。
//
// 注意：只扫 import 说明符与依赖字段，**不扫散文注释** —— 源码里「本包与 Responses 无关」这类
// 说明是有价值的文档，扫全文会把它们判成违规。
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const listTsFiles = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)))
    } else if (entry.name.endsWith('.ts')) {
      files.push(full)
    }
  }
  return files
}

// import / export / 动态 import / require 的说明符
const SPECIFIER_PATTERNS = [
  /(?:^|[\s;{(])import\s+(?:type\s+)?[^'"()]*?from\s*['"]([^'"]+)['"]/g,
  /(?:^|[\s;{(])export\s+(?:type\s+)?[^'"()]*?from\s*['"]([^'"]+)['"]/g,
  /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

const specifiersOf = (source) => {
  const found = []
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      found.push(match[1])
    }
  }
  return found
}

test('SDK-A1 源码的 import 说明符里不出现 responses', async () => {
  const files = await listTsFiles(path.join(PACKAGE_ROOT, 'src'))
  assert.ok(files.length > 0, '没有扫到任何源文件，门禁形同虚设')
  const offenders = []
  for (const file of files) {
    for (const specifier of specifiersOf(await readFile(file, 'utf8'))) {
      if (specifier.toLowerCase().includes('responses')) {
        offenders.push(`${path.relative(PACKAGE_ROOT, file)} → ${specifier}`)
      }
    }
  }
  assert.deepEqual(offenders, [])
})

test('SDK-A2 package.json 的依赖字段里不出现 responses-sdk，且第三方依赖为空', async () => {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  const names = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']
  for (const field of names) {
    const block = manifest[field] ?? {}
    for (const name of Object.keys(block)) {
      assert.ok(!name.includes('responses'), `${field} 里出现了 ${name}`)
    }
  }
  // 零第三方依赖是设计约束（唯一的非 workspace 依赖 fflate 属于 @jingluo/infrastructure）
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), [])
})

test('SDK-A3 exports 只开放 . 与 ./ports，不写通配', async () => {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './ports'])
})
