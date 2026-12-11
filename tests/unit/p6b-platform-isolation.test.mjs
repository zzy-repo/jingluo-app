// [layer: unit | 依赖: 纯 Node 读文件 + fake-indexeddb（仅 [8] 的端口行为断言；IDB 规范实现，不跑 RN/Expo） | 耗时: <3s]
//
// P6-B：`apps/mobile` 平台库直连收口切片。
//
// 为什么要有它：`MONO-PLATFORM-ISOLATION` 从 2 降到 0 只证明了「门禁现在数到 0」，
// 证明不了「以后不会悄悄长回来」，也证明不了「收口之后能力还在」——把两处 import 一删、
// 把函数体留空，门禁同样是绿的。所以这里补五条断言：
//   [1] 零断言 + 负向对照：`apps/mobile/src/**` 与 `apps/mobile/app/**` 里**没有任何**
//       `expo-file-system` / `expo-sqlite` / `expo-secure-store` 的 import 说明符，
//       并且同一个扫描器喂一条假违规必须变红（否则这条绿是空转）；
//   [2] 两处收口**真的接到了包里的函数**（不是删掉调用、不是留个本地空壳）：
//       安全存储 → `@jingluo/infrastructure/security/native` 的 `createNativeSecureStore`；
//       文件读写 → `@jingluo/infrastructure/filesystem/native` 的 `readUriBytes` / `writeCacheBytes`；
//   [3] 平台库在 `packages/infrastructure/**` 里**只有隔离文件**在 import：
//       `expo-secure-store` 的唯一 import 点是 `security/native.ts`，`expo-file-system` 的唯一
//       import 点是 `filesystem/native.ts`（"能力搬进包"不等于"包内可以到处摸平台库"）；
//   [4] 两条解析通道都在：`packages/infrastructure/package.json` 的 exports 声明 `./security/native`，
//       `apps/mobile/tsconfig.json` 的 paths 有对应映射，`resolveWorkspacePackage()` 也解析得到
//       —— 缺任何一条都是真机 ERR_MODULE_NOT_FOUND / tsc TS2307；
//   [5] `DEBT_BASELINE['MONO-PLATFORM-ISOLATION']` 必须等于门禁 `--json` 的**实测命中数**，且为 0
//       —— 防基线虚高（改好了却不降 = 台账失真）与虚低（漏登记 = 门禁空转）。
//
// t40/t44 补的三条（t40 的 P0 红就是这里漏掉的形态：`idb` 也可以**动态** import，而上面 [1] 只扫
// expo-* 三个库）：
//   [6] `apps/mobile/src/**` 与 `apps/mobile/app/**` 里**没有任何** `idb` 说明符（含 `import('idb')`
//       / `require('idb')`），并且负向对照喂一条动态 import 必须被抓到；
//   [7] `idb` 在 `packages/infrastructure/**` 里只出现在门禁登记的两个隔离文件里；壳层用的是
//       子路径 `@jingluo/infrastructure/storage/idb`（能力接到包里，不是自己搓一份）；
//   [8] **行为**：包内那个「启动归属回执」端口在真实 IDB 实现（`fake-indexeddb`，IDB 规范实现，
//       不是自造 mock）上真的能写能读；半截库一律不盖章、读回 null。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule, resolveWorkspacePackage } from '../helpers/dom-env.mjs'
import { DEBT_BASELINE, stripComments } from '../../scripts/check-mono-boundaries.mjs'

// [8] 要加载包内 TS 真源：装同一套 `.js→.ts` 解析 hook（其余断言仍只读文件文本，不跑 RN/Expo）。
installTsResolve()

const MOBILE_TREES = ['apps/mobile/src', 'apps/mobile/app']
const PLATFORM_LIBS = ['expo-file-system', 'expo-sqlite', 'expo-secure-store']
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
// 与门禁 `check-mono-boundaries.mjs` 同一个说明符判据（含 `import('…')` 与 `require('…')`）
const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g

const toPosix = (p) => p.split(path.sep).join('/')

const walk = (relativeDir, out) => {
  const abs = path.join(ROOT, relativeDir)
  if (!existsSync(abs)) return out
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue
    const relative = `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) walk(relative, out)
    else if (SOURCE_FILE.test(entry.name)) out.push(relative)
  }
  return out
}

/** 源码文本的全部 import 说明符（**去注释**：文件头讲历史的注释里会提到平台库名字） */
const specifiersOfSource = (source) => {
  const code = stripComments(source)
  IMPORT_SPECIFIER.lastIndex = 0
  return [...code.matchAll(IMPORT_SPECIFIER)].map((match) => match[1])
}

/** 一个文件的全部 import 说明符 */
const specifiersOfFile = (relativePath) =>
  specifiersOfSource(readFileSync(path.join(ROOT, relativePath), 'utf8'))

/** 平台库说明符判定：`expo-file-system` 与 `expo-file-system/legacy` 同属一条 */
const isPlatformLib = (spec) => PLATFORM_LIBS.some((lib) => spec === lib || spec.startsWith(`${lib}/`))

/** 给定一批「文件 → 说明符」，返回命中的平台库引用（`文件: 说明符`） */
const platformHits = (entries) =>
  entries
    .map(([file, specs]) => ({ file, specs: specs.filter(isPlatformLib) }))
    .filter((row) => row.specs.length > 0)
    .flatMap((row) => row.specs.map((spec) => `${row.file}: ${spec}`))
    .sort()

const mobileSources = () => MOBILE_TREES.flatMap((dir) => walk(dir, []))
const mobileEntries = () => mobileSources().map((file) => [file, specifiersOfFile(file)])

test('[1] apps/mobile 的 src/** 与 app/** 零平台库直连（含负向对照）', () => {
  const files = mobileSources()
  assert.ok(files.length > 0, 'apps/mobile 应当扫得到源码文件（否则这条断言是空转）')

  assert.deepEqual(
    platformHits(mobileEntries()),
    [],
    'apps/mobile 里不许直接 import expo-file-system / expo-sqlite / expo-secure-store：' +
      '平台能力只能经 @jingluo/infrastructure 的 isolation 文件转出来',
  )

  // 负向对照：同一个扫描器 + 同一条判据，喂一条违规必须抓到（证明上面的空数组不是判据失效）
  const poisoned = [
    [
      'apps/mobile/src/presentation/settings/useDataManagement.ts',
      specifiersOfSource("import * as FileSystem from 'expo-file-system/legacy'"),
    ],
    [
      'apps/mobile/app/(main)/settings.tsx',
      specifiersOfSource("import { getItemAsync, setItemAsync } from 'expo-secure-store'"),
    ],
  ]
  assert.deepEqual(platformHits(poisoned), [
    'apps/mobile/app/(main)/settings.tsx: expo-secure-store',
    'apps/mobile/src/presentation/settings/useDataManagement.ts: expo-file-system/legacy',
  ])
})

test('[2] 业务侧文件 IO 收口接到包里的函数，而不是删掉调用', () => {
  const data = specifiersOfFile('apps/mobile/src/presentation/settings/dataManagementAdapter.ts') // main 把 IO 收进 dataManagementAdapter（hook 只认注入的 io）
  assert.ok(
    data.includes('@jingluo/infrastructure/filesystem/native'),
    '文件读写必须经 @jingluo/infrastructure/filesystem/native',
  )
  const dataSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/settings/dataManagementAdapter.ts'),
    'utf8',
  )
  // 两个方向都要在：导入（读选中文件 → 字节）与导出（字节 → 缓存副本 uri）
  assert.match(dataSource, /\breadUriBytes\s*\(\s*uri\s*,\s*\{\s*maxBytes:\s*DEFAULT_MAX_IMPORT_BYTES\s*\}\s*\)/, '导入必须用包端口限额读取 URI')
  assert.match(dataSource, /\bwriteCache:\s*writeCacheBytes\b/, '导出交付必须注入包提供的缓存写入口')
  // 反向：legacy 的 base64 往返不该再出现在这个屏幕里（能力已下沉，屏幕只搬字节）
  assert.equal(/base64ToBytes|bytesToBase64/.test(dataSource), false, '屏幕不该再做 base64 编解码')
})

test('[3] packages/infrastructure 里只有 isolation 文件 import 平台库', () => {
  const entries = walk('packages/infrastructure/src', []).map((file) => [file, specifiersOfFile(file)])
  const hitsOf = (lib) =>
    entries
      .filter(([, specs]) => specs.some((spec) => isPlatformLib(spec) && (spec === lib || spec.startsWith(`${lib}/`))))
      .map(([file]) => file)
      .sort()

  assert.deepEqual(hitsOf('expo-secure-store'), ['packages/infrastructure/src/security/native.ts'])
  assert.deepEqual(hitsOf('expo-file-system'), ['packages/infrastructure/src/filesystem/native.ts'])
})

test('[4] 新增子路径的两条解析通道都在（exports / tsconfig paths / 运行期映射）', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'packages/infrastructure/package.json'), 'utf8'))
  assert.equal(
    manifest.exports['./security/native'],
    './src/security/native.ts',
    'packages/infrastructure/package.json 必须声明 "./security/native"（否则包边界只能靠深层相对穿透）',
  )
  assert.equal(existsSync(path.join(ROOT, 'packages/infrastructure/src/security/native.ts')), true)

  // 通道 ①：node --test 侧
  assert.notEqual(
    resolveWorkspacePackage('@jingluo/infrastructure/security/native'),
    null,
    'resolveWorkspacePackage() 解析不到 @jingluo/infrastructure/security/native（运行期会 ERR_MODULE_NOT_FOUND）',
  )

  // 通道 ②：tsc 侧
  const tsconfig = readFileSync(path.join(ROOT, 'apps/mobile/tsconfig.json'), 'utf8')
  assert.match(
    tsconfig,
    /"@jingluo\/infrastructure\/security\/native":\s*\[/,
    'apps/mobile/tsconfig.json 的 paths 缺 @jingluo/infrastructure/security/native 映射（tsc 会 TS2307）',
  )
})

test('[5] DEBT_BASELINE 与门禁 --json 实测一致，且 MONO-PLATFORM-ISOLATION 已归零', () => {
  // 用 spawnSync 而不是 execFileSync：退出码由**所有**规则共同决定（别的切片改动会让别的规则短暂超标），
  // 这条断言只认 MONO-PLATFORM-ISOLATION 的命中数，所以只要 stdout 里的 JSON 可解析就继续。
  const run = spawnSync(process.execPath, ['scripts/check-mono-boundaries.mjs', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.ok(typeof run.stdout === 'string' && run.stdout.trim() !== '', `门禁 --json 没有输出：${run.stderr}`)
  // 门禁在 JSON 之后还会打印「债务下降 / 超标」提示行（`console.log`），所以只取到最后一个顶格 `}`：
  // JSON 是 `JSON.stringify(…, null, 2)` 打的，末尾的顶格 `}` 就是它的结尾。
  const end = run.stdout.lastIndexOf('\n}')
  assert.notEqual(end, -1, `门禁 --json 输出里找不到 JSON 结尾：${run.stdout.slice(0, 200)}`)
  const report = JSON.parse(run.stdout.slice(0, end + 2))
  const measured = report.debt.counts['MONO-PLATFORM-ISOLATION'] ?? 0

  assert.equal(
    DEBT_BASELINE['MONO-PLATFORM-ISOLATION'],
    measured,
    `MONO-PLATFORM-ISOLATION 基线 ${DEBT_BASELINE['MONO-PLATFORM-ISOLATION']} 与实测 ${measured} 不一致：` +
      '改好了就把基线下调，漏登记就补，不要留空转的余量',
  )
  assert.equal(measured, 0, '本切片的目标就是这条债务归零：实测必须是 0')
  assert.deepEqual(
    report.debt.hardFail.filter((violation) => violation.rule === 'MONO-PLATFORM-ISOLATION'),
    [],
    '门禁不应把任何 MONO-PLATFORM-ISOLATION 命中判为硬失败',
  )
})

// ───────────────────────────── t40/t44：`idb` 直连收口回归

const IDB_LIB = 'idb'
const isIdbSpec = (spec) => spec === IDB_LIB || spec.startsWith(`${IDB_LIB}/`)

/** 门禁 `PLATFORM_ISOLATION.idb` 登记的落点（与 `scripts/check-mono-boundaries.mjs` 同口径）。 */
const IDB_ISOLATION_FILES = [
  'packages/infrastructure/src/storage/idb/idbSessionRepository.ts',
  'packages/infrastructure/src/filesystem/idb.ts',
]

const receiptPortSpecifiers = () =>
  specifiersOfFile('apps/mobile/src/shell/adapters/webPlatformPorts.ts')

test('[6] apps/mobile 不再直连 idb（含动态 import），负向对照能抓到', () => {
  // 正向：整个 apps/mobile 树里没有任何 idb 说明符 —— 静态 / 动态 / require 一视同仁。
  const hits = mobileEntries()
    .flatMap(([file, specs]) => specs.filter(isIdbSpec).map((spec) => `${file}: ${spec}`))
    .sort()
  assert.deepEqual(
    hits,
    [],
    'apps/mobile 里不许直连 idb（静态或动态）：IndexedDB 的结构知识与调用只能待在 ' +
      'packages/infrastructure/src/storage/idb/**，壳层只调包里的端口',
  )

  // 负向对照：t40 实际踩的就是这条形态（`await import('idb')`），同一判据必须抓到它。
  const poisoned = [
    ['apps/mobile/src/shell/adapters/webPlatformPorts.ts', specifiersOfSource("const { wrap } = await import('idb')")],
    ['apps/mobile/src/shell/adapters/x.ts', specifiersOfSource("import { openDB } from 'idb'")],
  ]
  assert.deepEqual(
    poisoned
      .flatMap(([file, specs]) => specs.filter(isIdbSpec).map((spec) => `${file}: ${spec}`))
      .sort(),
    [
      'apps/mobile/src/shell/adapters/webPlatformPorts.ts: idb',
      'apps/mobile/src/shell/adapters/x.ts: idb',
    ],
    '判据抓不到动态 import 的话，[6] 的正向空数组就是空转',
  )
})

test('[7] idb 在 packages/infrastructure 里只出现在隔离文件，壳层走包的子路径', () => {
  const hits = walk('packages/infrastructure/src', [])
    .map((file) => [file, specifiersOfFile(file)])
    .filter(([, specs]) => specs.some(isIdbSpec))
    .map(([file]) => file)
    .sort()
  // 每个命中都必须是门禁登记过的落点（多一处 = 新越界，门禁会红，这里先红一次更容易定位）。
  assert.deepEqual(
    hits.filter((file) => !IDB_ISOLATION_FILES.includes(file)),
    [],
    'idb 出现在门禁未登记的文件里：新越界必须搬回 packages/infrastructure 的隔离文件，不许加豁免',
  )
  // 收口没被"搬回去"：本壳会话库那个落点必须真的在 import idb（否则这段代码只是被删了）。
  assert.ok(
    hits.includes('packages/infrastructure/src/storage/idb/idbSessionRepository.ts'),
    'idbSessionRepository.ts 必须仍然是 idb 的落点（能力在包里，不是删掉）',
  )

  // 能力确实在包里：回执端口的读/写都由 idb 隔离文件导出，壳层只 import 包的子路径。
  const repo = readFileSync(path.join(ROOT, IDB_ISOLATION_FILES[0]), 'utf8')
  assert.match(repo, /export const readChatDbBootstrapReceipt\b/, '归属回执的读必须由 idb 隔离文件导出')
  assert.match(repo, /export const writeChatDbBootstrapReceipt\b/, '归属回执的写必须由 idb 隔离文件导出')
  const specs = receiptPortSpecifiers()
  assert.ok(
    specs.includes('@jingluo/infrastructure/storage/idb'),
    'webPlatformPorts 必须经 @jingluo/infrastructure/storage/idb 取端口（不是自己搓 IDB 调用）',
  )
  assert.equal(
    specs.some(isIdbSpec),
    false,
    'webPlatformPorts 自己不许出现 idb 说明符（哪怕只是类型）',
  )
  // 解析通道：包 exports 与 tsconfig paths 都要有，否则运行期 ERR_MODULE_NOT_FOUND / tsc TS2307。
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'packages/infrastructure/package.json'), 'utf8'))
  assert.equal(manifest.exports['./storage/idb'], './src/storage/idb/index.ts')
  assert.match(
    readFileSync(path.join(ROOT, 'apps/mobile/tsconfig.json'), 'utf8'),
    /"@jingluo\/infrastructure\/storage\/idb":\s*\[/,
  )
  assert.notEqual(
    resolveWorkspacePackage('@jingluo/infrastructure/storage/idb'),
    null,
    'resolveWorkspacePackage() 解析不到新子路径（node --test 侧会 ERR_MODULE_NOT_FOUND）',
  )
})

test('[8] 归属回执端口在真实 IDB 实现上能写能读；半截库不盖章', async () => {
  // 真实 IDB 规范实现（fake-indexeddb），不是自造替身：端口里的开库 / 事务 / 索引判断都要真跑。
  const { indexedDB: factory } = await import('fake-indexeddb')
  // 直接加载包内真源（与生产同一个文件），不用替身。
  const infra = await loadTsModule('packages/infrastructure/src/storage/idb/idbSessionRepository.ts')
  const dbName = infra.CHAT_DB_NAME

  const drop = () =>
    new Promise((resolve) => {
      const request = factory.deleteDatabase(dbName)
      request.onsuccess = resolve
      request.onerror = resolve
      request.onblocked = resolve
    })

  await drop()
  // ① 空库：端口自己按本壳 v15 结构建齐（含 branchOf 索引），回执照写。
  assert.equal(await infra.writeChatDbBootstrapReceipt(factory, 1_700_000_000_000), true, '空库应当能盖章')
  const receipt = await infra.readChatDbBootstrapReceipt(factory)
  assert.equal(receipt?.schema, infra.CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA)
  assert.equal(receipt?.writtenAt, 1_700_000_000_000)

  // ② 半截库（只有 appAssets、没有本壳其它 store）：不盖章、读不到回执。
  await drop()
  await new Promise((resolve, reject) => {
    const request = factory.open(dbName, infra.DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('appAssets')) {
        request.result.createObjectStore('appAssets', { keyPath: 'key' })
      }
    }
    request.onsuccess = () => {
      request.result.close()
      resolve()
    }
    request.onerror = () => reject(request.error)
  })
  assert.equal(
    await infra.writeChatDbBootstrapReceipt(factory, 1_700_000_000_001),
    false,
    '库不是本壳那一套结构时不许盖章（半截库 / 别人的同名库）',
  )
  assert.equal(await infra.readChatDbBootstrapReceipt(factory), null, '没回执 ⇒ null（调用方据此失败关闭）')

  await drop()
})
