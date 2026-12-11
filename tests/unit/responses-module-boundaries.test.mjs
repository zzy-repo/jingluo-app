// [layer: unit | 依赖: 无（临时目录 fixture） | 耗时: <1s]
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { runMatrix } from '../../scripts/lib/boundary-rules.mjs'

const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-matrix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  for (const name of ['responses-sdk', 'attachment-sdk', 'contracts', 'infrastructure']) {
    write(`packages/${name}/package.json`, JSON.stringify({ name: `@jingluo/${name}` }))
    write(`packages/${name}/src/index.ts`, 'export {}\n')
  }
  write('packages/contracts/src/apiWire.ts', 'export type Event = string\n')
  write('packages/contracts/src/attachments.ts', 'export type Parser = string\n')
  write('packages/infrastructure/src/parsers/index.ts', 'export const parse = () => {}\n')
  write('packages/infrastructure/src/native/index.ts', 'export {}\n')
  write('src/services/api/responses/index.ts', 'export * from "../../../../packages/responses-sdk/src/index.js"\n')
  return { write, check: () => runMatrix(root) }
}

test('SDK matrix permits only the existing direction and public dependency subpaths', (t) => {
  const { write, check } = fixture(t)
  write('packages/responses-sdk/src/index.ts', 'import type { Event } from "@jingluo/contracts/apiWire"\n')
  write('packages/attachment-sdk/src/index.ts', [
    'import type { Parser } from "@jingluo/contracts/attachments"',
    'import { parse } from "@jingluo/infrastructure/parsers"',
  ].join('\n'))
  write('packages/responses-sdk/__tests__/test.mjs', 'import "node:test"\n')
  const result = check()
  assert.deepEqual(result.violations, [])
  assert.deepEqual(result.stats.uncovered, [])
  write('src/features/chat/index.ts', 'import "@jingluo/responses-sdk"\n')
  assert.deepEqual(check().violations.map(({ rule }) => rule), ['BND-SRC-FEATURES-NOT-ALLOWED'])
})

test('SDK matrix rejects platform, other SDKs, wrong subpaths and unresolved workspace names', (t) => {
  const { write, check } = fixture(t)
  write('packages/responses-sdk/src/index.ts', [
    'import fs from "node:fs"',
    'import React from "react" // boundary-allow: cannot waive SDK dependency',
    'import "@jingluo/attachment-sdk"',
    'import "@jingluo/contracts/attachments"',
    'export * from "@jingluo/contracts/missing"',
  ].join('\n'))
  write('packages/attachment-sdk/src/index.ts', [
    'import "expo-file-system"',
    'import "@jingluo/responses-sdk"',
    'import "@jingluo/infrastructure/native"',
    'import "../../../src/services/api/responses/index.js"',
  ].join('\n'))
  const result = check()
  assert.deepEqual(result.exemptions, [])
  assert.deepEqual(Object.fromEntries(result.violations.map(({ spec, rule }) => [spec, rule])), {
    'expo-file-system': 'BND-PKG-ATTACHMENT-SDK-EXTERNAL',
    '@jingluo/responses-sdk': 'BND-PKG-ATTACHMENT-SDK-FORBIDDEN',
    '@jingluo/infrastructure/native': 'BND-PKG-ATTACHMENT-SDK-NOT-ALLOWED',
    '../../../src/services/api/responses/index.js': 'BND-PKG-ATTACHMENT-SDK-FORBIDDEN',
    'node:fs': 'BND-PKG-RESPONSES-SDK-EXTERNAL',
    react: 'BND-PKG-RESPONSES-SDK-EXTERNAL',
    '@jingluo/attachment-sdk': 'BND-PKG-RESPONSES-SDK-FORBIDDEN',
    '@jingluo/contracts/attachments': 'BND-PKG-RESPONSES-SDK-NOT-ALLOWED',
    '@jingluo/contracts/missing': 'BND-PKG-RESPONSES-SDK-UNRESOLVED',
  })
})
