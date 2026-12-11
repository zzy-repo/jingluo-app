#!/usr/bin/env node
/**
 * check-mono-boundaries.mjs —— Monorepo 包边界门禁（Phase 1 起生效；零依赖纯 Node）。
 *
 * 为什么要有它：`check-architecture.mjs` 只扫根 `src/`，`check-module-boundaries.mjs` 只扫
 * `src/features/`。于是 `apps/mobile` 越界 import `src/infrastructure/**`、把测试 Fake 塞进生产
 * 入口、或者下一轮 AI 直接 `../../packages/infrastructure/src/.../internal.ts` 穿透包边界，
 * 现有门禁一条都拦不住（方案 §1.2 病灶 4/6）。本脚本把「包边界」从文档搬进 CI。
 *
 * 与既有门禁的分工（不重复造轮子）：
 *   · check-architecture.mjs        —— 根 src/ 的分层（UI 不碰基础设施等）
 *   · check-module-boundaries.mjs   —— src/features/<模块> 之间只走公开 index.ts
 *   · 本脚本                        —— packages/* 与 apps/* 的**包级**边界，以及 Fake/平台库隔离
 *
 * 规则（全部 error；allowlist 为空且上限为 0，只能改代码不能加豁免）：
 *   MONO-CROSS-PKG-REL      包内文件不得用相对路径逃出本包根（必须走包名）
 *   MONO-CONTRACTS-ZERO     packages/contracts 必须纯 TS 零依赖（不得 import 任何外部包/其它 workspace 包）
 *   MONO-CORE-PURE          packages/core 不得 import infrastructure/testing/react/expo/idb/capacitor/DOM/Node 内置
 *   MONO-INFRA-NO-DOMAIN    packages/infrastructure 不得 import packages/core（基础设施不得反向依赖业务）
 *   MONO-NO-FAKE-IN-PROD    生产代码（apps/*、packages/{core,infrastructure,contracts}）不得 import 测试替身
 *   MONO-PLATFORM-ISOLATION 平台库只能出现在约定的隔离文件里（expo-file-system / expo-sqlite / expo-secure-store / idb）
 *   MONO-SDK-ISOLATION      packages/{attachment-sdk,responses-sdk} 互不依赖：一个 SDK 不得出现另一个 SDK 的包名
 *
 * 退出码：0 通过（含债务未超标）；1 有新增违规或债务超标；2 工具故障（packages/ 不存在或一个源码都没扫到）。
 *
 * 棘轮（ratchet）口径（Phase 1 起，与仓库既有 ALLOW_MAX 同思路）：
 *   Phase 1 之前就存在的越界记为「既有债务」，冻结在 DEBT_BASELINE 里，只减不增 ——
 *   实际命中数 > 基线即 exit 1（新增越界必须当场改代码修掉）；
 *   实际命中数 < 基线时只提示下调基线，不阻断；
 *   未登记在基线里的规则一律 hard fail，新规则不留债。
 *
 * 用法：node scripts/check-mono-boundaries.mjs [--root <dir>] [--json] [--self-test]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULES = [
  { id: 'MONO-CROSS-PKG-REL', level: 'error', text: '包内文件不得用相对路径逃出本包根；跨包必须走包名' },
  { id: 'MONO-CONTRACTS-ZERO', level: 'error', text: 'packages/contracts 必须纯 TS 零依赖：不得 import 第三方/平台/其它 workspace 包' },
  { id: 'MONO-CORE-PURE', level: 'error', text: 'packages/core 不得 import infrastructure/testing/react/expo/idb/capacitor/DOM/Node 内置' },
  { id: 'MONO-INFRA-NO-DOMAIN', level: 'error', text: 'packages/infrastructure 不得 import packages/core（基础设施不得依赖业务用例）' },
  { id: 'MONO-NO-FAKE-IN-PROD', level: 'error', text: '生产代码不得 import 测试替身（*Fake* / memoryDriver / @jingluo/testing / services/platform/*Fake 过渡门面）' },
  { id: 'MONO-PLATFORM-ISOLATION', level: 'error', text: '平台库只能出现在约定的隔离文件里' },
  { id: 'MONO-SDK-ISOLATION', level: 'error',
    text: 'packages/{attachment-sdk,responses-sdk} 互不依赖，且不得 import 对方包名' },
]

/** allowlist 上限：全部 0。改这条上限是一次需要 review 的动作，不是随手放行。 */
export const ALLOW_MAX = {}

// Phase 1 基线（2026-11-30，commit fdf703f 的既有债务）：只减不增。
// 采集：node scripts/check-mono-boundaries.mjs --json 统计各 rule 命中数。
// 减到 0 后把这里改成 0 —— 但只允许下调，上调必须在 PR 里说明为什么债务变多。
// Phase 6 起基线 = 209，剩余两部分（都不在本切片的写域里）：
//   · 目标仍在根 src/ 的 import —— 208 条，等「根 src 收口」切片；
//   · apps/mobile/app/_layout.tsx 引 config/endpoints.json 的 1 条（跨的是仓库根配置，不是包）。
// 注：packages/ui-native 与 packages/design-tokens 现在都已被包名引用，跨包相对 import 在这两个包里为 0。
export const DEBT_BASELINE = {
  // ⚠ 209 → 331（上调，集成 main 的结果，不是新增了某种越界方式；#172）：
  //   v1 分支上实测 209（208 条目标在根 src/ + 1 条 config）。合入 main 后，main 在 fork 之后新增 / 重写的
  //   apps/mobile 文件（设置 / 钱包 / 账号 / 模型来源的基准对齐）用同一种写法 import 根 src/**
  //   （目标全部是 src/services | features | infrastructure | i18n，实测 122 条净增）。这些目标**没有包名可换**，
  //   和 v1 的 208 条是同一类债务，等「根 src 收口」切片一并清；本次没有新增任何指向包内部的相对 import。
  //   上调只发生在这一次集成里：之后仍然只减不增。
  // ⚠ 331 → 279（2026-12-02 下调，只减不增；账面 331 早已虚高）：
  //   331 是集成那次上调后的账面值（04ee05ea 实测 332，1045d60d 扣掉 1 条后写成 331），此后**再没降过** ——
  //   但阶段 1 的深引削减切片（s2p/s3a/s4c）与「contracts 端口收口」把实测一路压下来，它们只重记了另一本
  //   台账（scripts/mobile-imports-baseline.json，8293dca5 收紧到 280 边 / 161 深引），本表没跟着降，
  //   于是 p5a / p6c 的「基线 == 实测」断言转红（不是代码变差，是台账空转）。
  //   逐 commit 实测（把旧树 tar 出来跑本脚本 --root，判据未改）：
  //     04ee05ea 332 → f47714d3 304 → 8293dca5 282 → 8b8215f8 280 → 6b355083 279 → 279（本切片之前）
  //   279 的构成：apps/mobile 里 277 条指向根 src/ + 1 条 apps/mobile/app/_layout.tsx 引 config/endpoints.json
  //   + 1 条引 packages/app-config；packages/* 自身 0 条。
  //
  //   与 scripts/mobile-imports-baseline.json 的两套口径（量的是同一堆边，但定义不同，别互相换算）：
  //     · 本表 MONO-CROSS-PKG-REL：相对说明符**文本归一后**逃出本包根（packages/<包> 或 apps/mobile）即计入，
  //       不判存在性、不做 `.js→.ts` / 目录→index 解析 —— 目标落在根 src/、config/、packages/ 都算；
  //     · check-mobile-imports：只算能解析成**真实文件**且落在根 `src/` 的边，目标在 config/ 或 packages/ 的不算。
  //   实测两口径在「apps/mobile → 根 src/」子集上逐条一致（277 = 277，逐边比对差集两侧均为空），
  //   故本表 = mobile-imports 的 277 边 + 2 条非 src/ 目标；apps/mobile **内部**的自身相对 import 两边都不算。
  //   两边都只在「只减不增」方向强制，偏高不会拦人、只会让下一刀对着假余额扫，所以降下来必须同步降。
  // 238 → 236（2026-12-03 下调，只减不增）：账号域的四个 ViewModel 各自用
  //   `../../../../../src/services/api/retryAfter.js` 引同一个 429 帮手，四条一样的越界边；
  //   收口到 `apps/mobile/src/presentation/accounts/rateLimit.ts` 一层门面后变成 1 条，净减 3。
  //   同一改动把 check-mobile-imports 的 presentation 边也减了 3，两本台账同步下降。
  // 236 → 224（2026-12-03 下调，只减不增）：移动壳把根 `src/services/diagnostics/` 的日志函数
  //   收口到唯一出口 —— 根侧新建公开桶 `src/services/diagnostics/public.ts`，`apps/mobile` 侧新建门面
  //   `apps/mobile/src/shell/logging.ts`（整份门面只写一条 export，因为本规则按「相对说明符出现次数」记账，
  //   拆成 7 段就是 7 条边）。此前 18 条越界边：10 条是本轮并发改动（c37aff89 / b2c721b4 / 7b23a938 /
  //   6ec0bf81）在 providers.tsx / updateGateRuntime.ts / walletRuntime.ts / useShareImport.ts 里新加的，
  //   8 条是既有（shell/adapters 四个文件 + presentation/settings 两个文件）；现在全壳只剩门面这 1 条。
  //   同一改动顺带合并三处「同一个模块被 import 两次（值 + 类型）」的重复说明符：
  //   composeRoot.ts 两处（chat/storage/migration、chat/protection）、deletionTombstoneWiring.ts 一处
  //   （chat/protection/deletionContract），以及 updateGateRuntime.ts 的 features/updates —— 一处合并 = 一条边。
  //   再把 startupRecovery.ts 的 `import type { RecoveredCheckpoint } from .../chat/store.js` 换成
  //   文件内的结构类型（同 presentation/chat/checkpointRecovery.ts 的既有口径）：只借一个类型却
  //   连 zustand + idb 一起拖进包边界的账，不值得留。
  //   逐项实测：246（改前）→ 224（改后）；apps/mobile 侧 18 条诊断越界 → 1 条门面，-17；
  //   重复说明符合并 -3；startupRecovery 类型内联 -1；合计 -22，与实测一致。
  //   两本台账同步下降：scripts/mobile-imports-baseline.json 231→219 边 / 106→97 深引。
  //   Issue #195：`apps/mobile/app/(screen)/_layout.tsx` 那个显式返回按钮（`BackToChatButton`）随
  //   「钱包 / 模型来源 / 数据保护搬回 (main) 透明蒙版栈」一起删掉，它身上那条
  //   `../../../../src/i18n/index.js` 跨包相对 import 也一起没了 → 224 再降 1 到 223（只降不升）。
  'MONO-CROSS-PKG-REL': 194,      // 198 → 196。Wave 2 统一 settingsI18n 入口后净降 2 条。
                                  //   · packages/design-tokens 新建 package.json（tokens/presentation/webVars）：
                                  //     ui-native 自己逃出包根的 5 条 + apps/mobile 的 4 条 → 包名；
                                  //   · packages/ui-native 补 ./settings、./update、./theme/themePreference 三个 exports：
                                  //     apps/mobile 的 6 条深层相对 import → 包名（settings 3 / update 2 / themePreference 1）。
  'MONO-PLATFORM-ISOLATION': 0,   // 2 → 0。Phase 6「平台库直连收口」切片把最后两处收进 infrastructure：
                                  //   · accounts/expoSecureStoreKv.ts 不再 import expo-secure-store，改走
                                  //     @jingluo/infrastructure/security/native 的 createNativeSecureStore()
                                  //     （端口 SecureKvPort：get / set / remove，不含 keys()—— 平台没有枚举 API）；
                                  //   · settings/useDataManagement.ts 不再 import expo-file-system/legacy，改走
                                  //     @jingluo/infrastructure/filesystem/native 的 readUriBytes / writeCacheBytes
                                  //     （SDK 52+ File API 直接搬字节，省掉 legacy 的 base64 编解码）。
                                  // 平台库因此只出现在 PLATFORM_ISOLATION 登记的那几个文件里，实测 0 命中。
}

/**
 * 平台库 → 唯一允许出现的文件（相对仓库根，posix）。
 *
 * 按路径字符串比较，不要求文件此刻存在：Phase 2 的新路径先在这里登记，实现落地时就不用再改门禁
 * （反过来更常见——先写实现后补门禁，于是平台库在落地的那一轮是「无人看守」的）。
 * Phase 2 落点：文件系统从 `src/services/platform/*` 下沉到 `packages/infrastructure/src/filesystem/`。
 */
const PLATFORM_ISOLATION = {
  'expo-file-system': [
    // 全仓唯一 import expo-file-system 之处（native / SAF 之下再没有第二处）
    'packages/infrastructure/src/filesystem/native.ts',
    // Phase 2 迁入：外部文件导入（SAF / DocumentPicker）同样直接摸 expo-file-system
    'packages/infrastructure/src/filesystem/external-import.ts',
  ],
  'expo-sqlite': ['packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts'],
  'expo-secure-store': ['packages/infrastructure/src/security/native.ts'],
  'wa-sqlite': ['packages/infrastructure/src/storage/sqlite/waSqliteWorkerRuntime.ts'],
  'pdfjs-dist': ['apps/mobile/src/shell/adapters/webPdfAttachmentHost.ts'],
  idb: [
    'packages/infrastructure/src/storage/idb/idbSessionRepository.ts',
    // Phase 2 落点：IDB 字节库（Web FilePort 的持久后端）
    'packages/infrastructure/src/filesystem/idb.ts',
  ],
}

/**
 * 测试替身特征：命中即视为生产代码里引用了 Fake。三条口径，任一命中即拦：
 *   ① 按文件名 —— `*Fake.ts` / `*Fake.js`（`filePortFake.ts`、`secureStoreFake.js`）；
 *   ② 按包名   —— `@jingluo/testing`（含子路径），Phase 2 之后替身的唯一合法住处；
 *   ③ 按门面   —— `packages/testing` 的深层相对穿透，以及 Phase 2 的过渡门面
 *                 `src/services/platform/*Fake.ts`（`../../../src/services/platform/filePortFake.js`）。
 *
 * 为什么必须补 ②③：Phase 2 把真源搬进 `packages/testing/` 之后，仓库里会同时存在
 * 「包名引用」与「一行 export * 的过渡门面」两种形态。只按文件名匹配时，`@jingluo/testing/fakes/file-port`
 * 只能靠包名规则兜（旧版已有一条），而**不含 Fake 字样的深层路径**（如 `packages/testing/src/fakes/file-port.js`）
 * 会整条漏过 —— 生产代码照样能把内存替身拖进产物，等于门禁形同虚设。
 */
const FAKE_PATTERN = new RegExp(
  [
    '(^|/)[A-Za-z0-9_-]*Fake[A-Za-z0-9_-]*(\\.js|\\.ts)?$',
    '(^|/)memoryDriver(\\.js)?$',
    '^@jingluo/testing(/|$)',
    '(^|/)packages/testing(/|$)',
    '(^|/)services/platform/[A-Za-z0-9_-]*Fake(\\.js|\\.ts)?$',
  ].join('|'),
)

/** 单个 import 说明符是否指向测试替身（--self-test 与主扫描共用同一判据）。 */
export const isFakeSpecifier = (spec) => FAKE_PATTERN.test(spec)

/** Node 内置与 DOM 全局（只用于判定 contracts/core 的纯净性）。 */
const NODE_BUILTINS = new Set([
  'fs', 'path', 'node:fs', 'node:path', 'node:os', 'node:crypto', 'crypto', 'os', 'child_process', 'node:child_process',
  'node:url', 'url', 'node:buffer', 'buffer', 'node:stream', 'stream', 'node:process', 'process',
])

const DOM_GLOBALS = [/\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bindexedDB\b/, /\bnavigator\./]

const toPosix = (p) => p.split(path.sep).join('/')

/** 去注释（识别字符串，注释换成空白但保留换行，行号不漂移）。与既有门禁同口径。 */
export const stripComments = (source) => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < source.length) { out += next; i += 2; continue }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = ''
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, '')
      i = stop
      continue
    }
    if (ch === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i += 1; continue }
    out += ch
    i += 1
  }
  return out
}

const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g

const specifiersOf = (code) => {
  const found = []
  let m
  IMPORT_SPECIFIER.lastIndex = 0
  while ((m = IMPORT_SPECIFIER.exec(code)) !== null) found.push(m[1])
  return found
}

const lineOf = (code, index) => {
  let n = 1
  for (let i = 0; i < index; i += 1) if (code.charCodeAt(i) === 10) n += 1
  return n
}

const walk = (dir, out) => {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'coverage') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(e.name)) out.push(p)
  }
  return out
}

/** 包根：packages/<name> 或 apps/<name>。根 src/ 不算包（它由 check-architecture 覆盖）。 */
const packageRootOf = (relPath) => {
  const parts = relPath.split('/')
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length > 2) return `${parts[0]}/${parts[1]}`
  return null
}

/**
 * MONO-CROSS-PKG-REL 的唯一判据：相对 specifier 是否逃出本包根。
 * 返回逃出后的目标路径（用于报错定位）；未逃出 / 非相对路径返回 null。
 * --self-test 直接喂字符串调它，用来证明棘轮确实会拦「新增」越界。
 */
export const crossPackageTarget = (relPath, spec) => {
  if (!spec.startsWith('.')) return null
  const pkg = packageRootOf(relPath)
  if (pkg === null) return null
  const resolved = toPosix(path.normalize(path.join(path.dirname(relPath), spec)))
  if (resolved.startsWith(pkg)) return null
  return resolved
}

export const scan = (root) => {
  const packagesDir = path.join(root, 'packages')
  if (!fs.existsSync(packagesDir)) {
    return { fault: 'packages/ 不存在：本门禁没有可扫的包（Phase 1 之前会这样）' }
  }
  const files = walk(packagesDir, [])
  for (const sub of ['core', 'infrastructure', 'testing']) {
    const d = path.join(root, 'packages', sub, 'src')
    if (fs.existsSync(d)) walk(d, files)
  }
  const appsDir = path.join(root, 'apps')
  if (fs.existsSync(appsDir)) {
    const mobile = path.join(appsDir, 'mobile')
    if (fs.existsSync(mobile)) walk(mobile, files)
  }
  if (files.length === 0) return { fault: 'packages/ 下没有任何源码文件' }

  const violations = []
  const stats = { files: files.length, byPackage: {} }

  for (const abs of files) {
    const rel = toPosix(path.relative(root, abs))
    const pkg = packageRootOf(rel)
    if (pkg === null) continue
    stats.byPackage[pkg] = (stats.byPackage[pkg] ?? 0) + 1

    const raw = fs.readFileSync(abs, 'utf8')
    const code = stripComments(raw)
    const isTestFile = /(^|\/)(tests?|__tests__)\//.test(rel) || /\.test\.(mjs|js|ts|tsx)$/.test(rel)
    const isContract = pkg === 'packages/contracts'
    const isCore = pkg === 'packages/core'
    const isInfra = pkg === 'packages/infrastructure'

    for (const spec of specifiersOf(code)) {
      const index = code.indexOf(spec)
      const line = lineOf(code, index)

      // ① 相对路径逃出本包根（判据见 crossPackageTarget，--self-test 复用同一函数）
      if (spec.startsWith('.')) {
        const target = crossPackageTarget(rel, spec)
        if (target !== null) {
          violations.push({ rule: 'MONO-CROSS-PKG-REL', file: rel, line, detail: `${spec} → ${target}` })
        }
        continue
      }

      // ② contracts 纯净性
      if (isContract && !spec.startsWith('node:')) {
        violations.push({ rule: 'MONO-CONTRACTS-ZERO', file: rel, line, detail: spec })
        continue
      }
      if (isContract && spec.startsWith('node:')) {
        violations.push({ rule: 'MONO-CONTRACTS-ZERO', file: rel, line, detail: spec })
        continue
      }

      // ③ core 纯净性
      if (isCore && !isTestFile) {
        const banned =
          spec.startsWith('@jingluo/infrastructure') ||
          spec.startsWith('@jingluo/testing') ||
          spec === 'react' || spec.startsWith('react/') || spec.startsWith('react-') ||
          spec === 'expo' || spec.startsWith('expo-') || spec.startsWith('expo/') ||
          spec === 'idb' || spec.startsWith('idb/') ||
          spec.startsWith('@capacitor/') ||
          spec === 'fflate' ||
          NODE_BUILTINS.has(spec)
        if (banned) {
          violations.push({ rule: 'MONO-CORE-PURE', file: rel, line, detail: spec })
          continue
        }
      }

      // ④ infrastructure 不得依赖 core
      if (isInfra && spec.startsWith('@jingluo/core')) {
        violations.push({ rule: 'MONO-INFRA-NO-DOMAIN', file: rel, line, detail: spec })
        continue
      }

      // ④b 两个独立 SDK 包互不依赖（判据与 ④ 同型：只解析 specifier 文本，命中即计入）
      //     为什么要单独一条：attachment-sdk / responses-sdk 的卖点就是「可以各自被替换」。
      //     只要其中一个开始 import 另一个的名字，两者就绑死了 —— 换哪个都得连带换另一个，
      //     「独立 SDK」当场退化成「一个包的两个目录」。不判存在性（包可以还没落地）。
      const sdkSibling =
        pkg === 'packages/attachment-sdk'
          ? 'responses'
          : pkg === 'packages/responses-sdk'
            ? 'attachment'
            : null
      if (sdkSibling !== null && spec.toLowerCase().includes(sdkSibling)) {
        violations.push({ rule: 'MONO-SDK-ISOLATION', file: rel, line, detail: spec })
        continue
      }

      // ⑤ 生产代码不得引用测试替身
      if (!isTestFile && pkg !== 'packages/testing' && isFakeSpecifier(spec)) {
        violations.push({ rule: 'MONO-NO-FAKE-IN-PROD', file: rel, line, detail: spec })
        continue
      }

      // ⑥ 平台库隔离
      const isolated = PLATFORM_ISOLATION[spec] ?? PLATFORM_ISOLATION[spec.split('/')[0]]
      if (isolated !== undefined && !isolated.includes(rel)) {
        violations.push({
          rule: 'MONO-PLATFORM-ISOLATION',
          file: rel,
          line,
          detail: `${spec} 只允许出现在 ${isolated.join(' / ')}`,
        })
      }
    }

    // ⑦ DOM / Node 全局（仅 contracts 与 core 这类纯包）
    if (isContract || (isCore && !isTestFile)) {
      for (const rx of DOM_GLOBALS) {
        if (rx.test(code)) {
          violations.push({ rule: isContract ? 'MONO-CONTRACTS-ZERO' : 'MONO-CORE-PURE', file: rel, line: 1, detail: `DOM 全局 ${rx}` })
        }
      }
    }
  }

  return { violations, stats }
}

const main = () => {
  const argv = process.argv.slice(2)
  const rootArgIdx = argv.indexOf('--root')
  const root = rootArgIdx >= 0 ? path.resolve(argv[rootArgIdx + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const asJson = argv.includes('--json')

  if (argv.includes('--self-test')) {
    runSelfTest()
    return
  }

  const result = scan(root)
  if (result.fault !== undefined) {
    console.error(`check-mono-boundaries: 工具故障 —— ${result.fault}`)
    process.exit(2)
  }

  const { violations, stats } = result
  const allowed = Object.keys(ALLOW_MAX)
  const real = violations.filter((v) => !allowed.includes(v.rule))

  const byRule = new Map()
  for (const v of real) {
    if (!byRule.has(v.rule)) byRule.set(v.rule, [])
    byRule.get(v.rule).push(v)
  }

  const hardFail = []   // 真正要修的：未登记规则的命中 + 超出基线的部分
  const trend = []      // 债务上升/下降提示
  const balance = []    // 债务余额（只列登记在基线里的规则）
  let otherCount = 0

  for (const rule of RULES.map((r) => r.id)) {
    const list = byRule.get(rule) ?? []
    const actual = list.length
    const hasBaseline = Object.prototype.hasOwnProperty.call(DEBT_BASELINE, rule)

    if (!hasBaseline) {
      // 未登记的规则不留债：有任何命中都是新增违规。
      otherCount += actual
      hardFail.push(...list)
      continue
    }

    const baseline = DEBT_BASELINE[rule]
    balance.push(`${rule} ${actual}/${baseline}`)
    if (actual > baseline) {
      // 超出部分才是真正要修的：稳定排序后取基线之后的那一段。
      const sorted = [...list].sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
      hardFail.push(...sorted.slice(baseline))
      trend.push(`债务上限超标：${rule} 实际 ${actual} > 基线 ${baseline}`)
    } else if (actual < baseline) {
      trend.push(`债务下降：${rule} ${actual} < 基线 ${baseline}，请把基线下调到 ${actual}`)
    }
  }

  if (asJson) {
    const counts = {}
    for (const [rule, list] of byRule) counts[rule] = list.length
    console.log(JSON.stringify({ stats, violations: real, debt: { baseline: DEBT_BASELINE, counts, hardFail } }, null, 2))
  } else {
    console.log(`check-mono-boundaries：扫描 ${stats.files} 个文件，包分布 ${JSON.stringify(stats.byPackage)}`)
    for (const v of hardFail) console.log(`${v.file}:${v.line}  ${v.rule}  ${v.detail}`)
  }

  for (const t of trend) console.log(t)

  if (hardFail.length > 0) {
    console.error(`\n✗ ${hardFail.length} 处新增/超标违规（棘轮：既有债务只减不增；新增越界请改代码，不要加豁免）`)
    process.exit(1)
  }
  console.log(`债务余额：${balance.join('，')}，其它规则 ${otherCount} 违例`)
  process.exit(0)
}

/** --self-test：证明棘轮判据真的会拦「新增」越界，而不是永远返回空。 */
const runSelfTest = () => {
  const cases = [
    // 必须拦：apps/mobile 用相对路径逃出包根去够根 src/（Phase 1 既有债务的真实形态）
    { rel: 'apps/mobile/src/shell/adapters/x.ts', spec: '../../../../../src/services/platform/filePort.js', expectBlocked: true, why: '逃出 apps/mobile 包根够根 src/' },
    // 必须拦：包内文件用相对路径够另一个包
    { rel: 'packages/ui-native/src/theme/tokens.ts', spec: '../../../design-tokens/tokens.js', expectBlocked: true, why: '逃出 packages/ui-native 包根够 design-tokens' },
    // 必须放：包内相对 import 合法
    { rel: 'packages/ui-native/src/theme/tokens.ts', spec: './colors.js', expectBlocked: false, why: '包内相对 import' },
    // 必须放：包名 import 不是相对路径
    { rel: 'apps/mobile/src/shell/adapters/x.ts', spec: '@jingluo/contracts/files', expectBlocked: false, why: '包名 import' },
  ]

  let failed = 0
  for (const c of cases) {
    const target = crossPackageTarget(c.rel, c.spec)
    const blocked = target !== null
    if (blocked !== c.expectBlocked) {
      failed += 1
      console.error(`✗ self-test 断言失败：${c.why}（${c.rel} → ${c.spec}）期望 blocked=${c.expectBlocked} 实际 ${blocked}`)
    }
  }
  if (failed > 0) {
    console.error(`\n✗ self-test：${failed} 个断言失败，棘轮判据失效`)
    process.exit(1)
  }

  // ② FAKE 判据（Phase 2c）：三类形态都必须拦得住，正常实现文件必须放行。
  //    这一组守的是「替身搬进 packages/testing 之后，门禁没有跟着变瞎」。
  const fakeCases = [
    { spec: '../platform/filePortFake.js', expectFake: true, why: '按文件名：*Fake.js' },
    { spec: '../../../src/services/platform/secureStoreFake.ts', expectFake: true, why: '过渡门面：services/platform/*Fake(.ts)' },
    { spec: '@jingluo/testing', expectFake: true, why: '按包名：@jingluo/testing 本身' },
    { spec: '@jingluo/testing/fakes/file-port', expectFake: true, why: '按包名：@jingluo/testing 子路径' },
    { spec: '../../../packages/testing/src/fakes/file-port.js', expectFake: true, why: '包名失效时的深层相对穿透' },
    { spec: './filePortWeb.js', expectFake: false, why: '正常实现文件（不含 Fake）' },
    { spec: '@jingluo/contracts/files', expectFake: false, why: '契约包不是替身' },
    { spec: '@jingluo/infrastructure/filesystem/web', expectFake: false, why: '基础设施实现不是替身' },
  ]

  for (const c of fakeCases) {
    const hit = isFakeSpecifier(c.spec)
    if (hit !== c.expectFake) {
      failed += 1
      console.error(`✗ self-test 断言失败：${c.why}（${c.spec}）期望 fake=${c.expectFake} 实际 ${hit}`)
    }
  }
  if (failed > 0) {
    console.error(`\n✗ self-test：${failed} 个断言失败，替身判据失效`)
    process.exit(1)
  }
  console.log(
    `✓ self-test：${cases.length} 条断言通过（棘轮判据能拦住新增跨包相对 import），` +
      `${fakeCases.length} 条断言通过（替身判据覆盖文件名 / 包名 / 过渡门面三种形态）`,
  )
  process.exit(0)
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) main()
