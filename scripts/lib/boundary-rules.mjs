#!/usr/bin/env node
/**
 * boundary-rules.mjs —— 「谁能 import 谁」的依赖矩阵（Issue #19 第 4 项）。
 *
 * 这份表是**唯一**的规则真源：check-module-boundaries.mjs 只负责跑它、打印结果。
 * 表里的 allow 不是想象出来的，是按仓库真实 import 图核过一轮写下来的
 * （`node -e` 用 import-graph.mjs 打出模块级边清单后对照填写），下面每行都标了依据。
 *
 * 语义（务必按这个顺序读）：
 *   1. 通常只检查**仓库内**的边（相对路径 / 别名 / workspace 包名解析成功的）。独立 SDK
 *      明确要求零外部依赖，例外地也检查 React / Expo 等外部说明符与未解析的 workspace 引用。
 *   2. 同一模块内部的边不检查（模块内部怎么组织是模块自己的事）。
 *   3. 命中 forbid → 违规（forbid 比 allow 具体，先判，报告里也是这种最严重的形态）。
 *   4. 不在 allow 里 → 违规（「允许清单」是白名单语义：没写就是不许）。
 *   5. 没写规则的模块（如 packages/app-config、组合根 src/misc）不检查，但会被统计出来 ——
 *      「没规则」必须可见，否则新包进来会静默穿过门禁。
 *
 * 除独立 SDK 的封闭规则外，`// boundary-allow: <理由>` 可以行内豁免一条（理由必填），豁免数进统计。
 */
import fs from 'node:fs'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { buildGraph, moduleOf, allowDirectives, REPO_ROOT } from './import-graph.mjs'

// ───────────────────────── 矩阵 ─────────────────────────
/** 通配匹配：`packages/*` 匹配任意一层后的模块 id；其它按全等。 */
export const matchesModule = (pattern, id) => {
  if (pattern === '*') return true
  if (!pattern.includes('*')) return pattern === id
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
  return re.test(id)
}
const matchesAny = (patterns, id) => patterns.some((p) => matchesModule(p, id))

const BUSINESS = ['src/features', 'src/services', 'src/infrastructure']
/**
 * 内核包（feat/v1-merge-core 的拆包：Phase 1–6）。`src/features|services|infrastructure` 里的同名文件大多已退化成
 * 一行 `export *` 的过渡门面，真源在这三个包里 —— 业务层必须能依赖它们，否则门面本身就是违规。
 * 反向（包依赖业务层 / UI / 新壳）由下面三行专门的规则 + `check:mono`（check-mono-boundaries）守住。
 * `packages/testing` **不在此列**：测试替身只许 tests/** 引用（两个 Fake 门面走行内豁免，理由写在文件里）。
 */
const KERNEL_PACKAGES = ['packages/core', 'packages/contracts', 'packages/infrastructure']
const SHARED = ['src/i18n', 'src/utils', 'src/polyfills', 'shared/*', 'config/*']
const LEGACY_UI = ['src/components', 'src/app', 'src/styles']
const businessRow = (module) => ({
  module,
  allow: [...BUSINESS, ...SHARED, ...KERNEL_PACKAGES, 'packages/app-config', 'packages/design-tokens',
    ...(module === 'src/services' ? ['packages/responses-sdk'] : [])],
  forbid: [...LEGACY_UI, 'src/presentation', 'packages/ui-native', 'apps/*'],
  reason: '业务层（features/services/infrastructure）不许反向依赖任何 UI 层或应用壳：'
    + '这条边一旦存在，纯逻辑就没法在 Node 里跑单测，也没法被新壳/旧壳同时复用（与 check-architecture 的 services→UI 禁令同口径）',
  fixHint: (edge) => `把被依赖的纯逻辑下沉到 src/services 或 src/infrastructure，UI 侧只留渲染；若确实需要 ${edge.targetModule} 的常量，把它搬到 packages/design-tokens 或 src/services 下的纯模块`,
})

/** 规则表。forbid 先判，allow 兜底。`why` 写的是「这一行为什么长这样」，不是复述规则。 */
export const MATRIX = [
  {
    module: 'packages/design-tokens',
    allow: [],
    forbid: ['*'],
    reason: '零依赖是 design-tokens 存在的理由：它要给 RN / Web / 生成器三方共用，一旦依赖别人就不再中立（实测当前出边 0 条，这条规则是在保这个 0）',
    fixHint: () => '把需要的值在本包内声明成新的 token；不要 import 任何其它模块（连 src/utils 也不行）',
  },
  {
    module: 'packages/ui-native',
    allow: ['packages/design-tokens'],
    forbid: ['src/*', 'apps/*'],
    reason: 'RN 组件库给多个壳复用，只能向下依赖 tokens：反向依赖 src/** 会让组件库被业务代码绑死，反向依赖 apps/mobile 会把库变成某个壳的私有件（实测当前只有 ui-native→design-tokens 5 条边）',
    fixHint: (edge) => `把要复用的逻辑/类型在 ui-native 内定义（或提到 ${edge.targetModule} 的公共位置后由壳注入）；ui-native 不能 import ${edge.targetModule}`,
  },
  {
    module: 'packages/account',
    allow: ['packages/app-config', 'packages/contracts'],
    forbid: ['src/*', 'apps/*', 'packages/billing', 'packages/ui-native'],
    reason: '账号域核心包供 Web/RN 双端复用，只允许依赖 app-config 与最底层的 contracts（线上契约唯一真源）；反向依赖 src/*、apps/*、billing 或 ui-native 会破坏零平台依赖与单向分层',
    fixHint: (edge) => `把 ${edge.targetModule} 的能力抽象为端口注入（见 packages/account/src/ports.ts），不要在 packages/account 内直接 import ${edge.targetModule}`,
  },
  {
    module: 'packages/billing',
    allow: ['packages/account', 'packages/app-config', 'packages/contracts'],
    forbid: ['src/*', 'apps/*', 'packages/ui-native'],
    reason: '账单与钱包域核心包供 Web/RN 双端复用，只允许向下依赖 account 与 app-config；反向依赖 src/*、apps/* 或 ui-native 会破坏零平台依赖与单向分层',
    fixHint: (edge) => `把 ${edge.targetModule} 的能力抽象为端口注入（见 packages/billing/src/ports.ts），不要在 packages/billing 内直接 import ${edge.targetModule}`,
  },
  {
    module: 'apps/mobile',
    allow: ['packages/*', 'src/features', 'src/services', 'src/infrastructure', ...SHARED],
    forbid: [...LEGACY_UI, 'src/presentation'],
    reason: 'RN 新壳只消费业务层与新包：src/components、src/app、src/styles 是旧 Capacitor 网页壳的 UI，'
      + 'src/presentation 是旧壳的屏幕层 —— 新壳依赖它们等于把两套 UI 焊在一起，旧壳删不掉、新壳改不动',
    fixHint: (edge) => (edge.targetModule === 'src/presentation'
      ? '把该屏幕的 ViewModel/纯逻辑搬到 apps/mobile/src/presentation/…（可复用 src/services 的 port）；不要 import 旧壳屏幕'
      : `改用 packages/ui-native 的组件 + apps/mobile/src 下的实现，不要 import 旧壳的 ${edge.targetModule}`),
  },
  {
    module: 'packages/contracts',
    allow: [],
    forbid: ['src/*', 'apps/*', 'packages/core', 'packages/infrastructure', 'packages/ui-native', 'packages/design-tokens', 'packages/testing'],
    reason: '契约包（文件 / 存储 / 备份 / 迁移 / 压缩的类型与常量）是内核的最底层：它一旦依赖别人，core 与 infrastructure 就会通过它互相穿透',
    fixHint: () => '契约只放类型与常量；需要实现就放到 packages/core 或 packages/infrastructure',
  },
  {
    module: 'packages/core',
    allow: ['packages/contracts'],
    forbid: ['src/*', 'apps/*', 'packages/infrastructure', 'packages/ui-native', 'packages/design-tokens', 'packages/testing'],
    reason: '内核纯逻辑（资产 / 上下文 / 数据保护策略）只依赖契约：不许碰业务层、UI、新壳或具体平台实现，否则「纯逻辑在 Node 里直接测」这条前提就没了',
    fixHint: (edge) => `core 不能 import ${edge.targetModule}：把需要的能力定义成 contracts 里的端口，由 infrastructure / 壳注入`,
  },
  {
    module: 'packages/infrastructure',
    allow: ['packages/contracts', 'packages/core', 'packages/app-config'],
    forbid: [...LEGACY_UI, 'src/presentation', 'packages/ui-native', 'apps/*'],
    reason: '基础设施实现包可以实现 contracts 的端口、复用 core 的纯逻辑；但不许反向依赖 UI 层 / 新壳（与业务层同口径）',
    fixHint: (edge) => `基础设施不要 import ${edge.targetModule}：UI 侧的东西由壳注入进来`,
  },
  {
    module: 'packages/responses-sdk',
    allow: ['packages/contracts'],
    allowSpecifiers: ['@jingluo/contracts/apiWire'],
    forbid: ['src/*', 'apps/*', 'packages/attachment-sdk'],
    closedSpecifiers: true,
    reason: '独立 Responses 协议只依赖 apiWire 契约；网络与平台能力由宿主注入，不依赖 Attachment SDK 或第三方包',
    fixHint: () => '用 @jingluo/contracts/apiWire 共享协议类型；宿主在包外注入网络、平台与其它能力',
  },
  {
    module: 'packages/attachment-sdk',
    allow: ['packages/contracts', 'packages/infrastructure'],
    allowSpecifiers: ['@jingluo/contracts/attachments', '@jingluo/infrastructure/parsers'],
    forbid: ['src/*', 'apps/*', 'packages/responses-sdk'],
    closedSpecifiers: true,
    reason: '独立附件 SDK 只依赖附件契约与纯解析器入口；平台能力由宿主注入，不依赖 Responses SDK 或第三方包',
    fixHint: () => '复用 @jingluo/contracts/attachments 或 @jingluo/infrastructure/parsers；由包外宿主注入平台能力',
  },
  businessRow('src/features'),
  businessRow('src/services'),
  businessRow('src/infrastructure'),
  {
    module: 'src/presentation',
    allow: [...BUSINESS, ...SHARED, 'packages/*'],
    forbid: ['apps/*'],
    reason: '旧壳屏幕层可以消费业务层与新包（迁往 apps/mobile 时这些逻辑直接复用），但反向依赖新壳会把迁移方向倒过来',
    fixHint: (edge) => `把 ${edge.targetModule} 需要的东西放进 src/presentation 允许的层（业务层/packages），由新壳自己组合`,
  },
  {
    module: 'src/components',
    allow: [...LEGACY_UI, ...BUSINESS, ...SHARED],
    forbid: ['apps/*', 'packages/ui-native'],
    reason: '旧渲染组件属旧壳内部，三者互相引用是现状（components↔app 实测 24 条边）且它们会作为整体一起删除，'
      + '按「只许依赖业务层」判会产生 24 条没人会修的噪音；真正要守的是不许伸进新壳/新组件库',
    fixHint: (edge) => `旧组件不要 import ${edge.targetModule}：新壳里对应的组件在 packages/ui-native 或 apps/mobile/src`,
  },
  {
    module: 'src/app',
    allow: [...LEGACY_UI, ...BUSINESS, ...SHARED],
    forbid: ['apps/*', 'packages/ui-native'],
    reason: '同 src/components：旧壳应用层与旧组件/样式互依是既有形态，禁止的是伸进新壳',
    fixHint: (edge) => `旧壳应用层不要 import ${edge.targetModule}`,
  },
  {
    module: 'src/styles',
    allow: [...LEGACY_UI, ...BUSINESS, ...SHARED],
    forbid: ['apps/*', 'packages/ui-native'],
    reason: '样式层只被旧壳 UI 引用；禁止指向新壳与新组件库',
    fixHint: (edge) => `样式不要依赖 ${edge.targetModule}：新壳的样式真源是 packages/design-tokens`,
  },
  {
    module: 'shared/*',
    allow: [],
    forbid: ['*'],
    reason: '根 shared/ 是构建期常量（build-types.mjs 的 BuildType/构建类型映射），被 src/services、src/infrastructure、'
      + 'apps/mobile 与构建脚本同时引用：它必须保持零依赖，否则「构建脚本 → 应用代码」会绕回来（实测出边 0 条）',
    fixHint: () => 'shared/ 只放两端都要用的纯常量/类型；需要逻辑就放到消费方的模块里',
  },
  {
    module: 'config/*',
    allow: [],
    forbid: ['*'],
    reason: '根 config/ 是跨端配置数据（endpoints.json / appIdentity.json / compat.json），只被读取，不该 import 任何代码',
    fixHint: () => 'config/ 下只放 JSON 数据；需要派生逻辑就写到读它的模块里',
  },
  {
    module: 'src/i18n',
    allow: ['src/services'],
    forbid: [...LEGACY_UI, 'src/presentation', 'packages/ui-native', 'apps/*'],
    reason: 'i18n 只依赖 services 的格式化能力（实测 3 条边），保持叶子位置才能被任意壳复用',
    fixHint: (edge) => `i18n 不应依赖 ${edge.targetModule}；需要的能力用参数传入`,
  },
  {
    module: 'src/utils',
    allow: ['src/services', 'src/infrastructure'],
    forbid: [...LEGACY_UI, 'src/presentation', 'packages/ui-native', 'apps/*'],
    reason: '公共工具实测反向依赖 services(1) / infrastructure(1)；不许再往上长到 UI',
    fixHint: (edge) => `把 ${edge.targetModule} 的用法改成参数/纯函数注入，utils 保持无 UI 依赖`,
  },
]

const ROW_BY_MODULE = new Map(MATRIX.map((row) => [row.module, row]))

/** 规则 id：一行一个，报告里能一眼看出「哪一行的规矩被破了」。 */
const ruleIdOf = (module) => `BND-${module.replace(/^src\//, 'SRC-').replace(/^packages\//, 'PKG-').replace(/^apps\//, 'APP-').replace(/[^A-Za-z0-9]+/g, '-').toUpperCase()}`

/**
 * 跑矩阵。返回 { violations, exemptions, stats }。
 * violation: { rule, file, line, spec, from, target, msg, fixHint, detail }
 */
export const runMatrix = (root = REPO_ROOT, graph = null) => {
  const g = graph ?? buildGraph(root)
  const violations = []
  const exemptions = []
  let exemptionsUsed = 0
  const checkedEdges = 0
  const perRow = {}
  const moduleEdges = new Map()

  for (const file of g.files) {
    const row = ROW_BY_MODULE.get(file.module)
    if (!row) continue
    const abs = path.join(root, file.rel)
    let directives = []
    try { directives = allowDirectives(fs.readFileSync(abs, 'utf8')) } catch { directives = [] }
    for (const imp of file.imports) {
      if (!imp.target) {
        // 独立 SDK 对外部和未解析说明符也 fail closed，保留其它模块的现有口径。
        // 包内测试可使用 Node 内置测试工具；产品源码仍禁止 Node、React、Expo 等外部依赖。
        const testBuiltin = file.rel.startsWith(`${file.module}/__tests__/`) &&
          imp.spec.startsWith('node:') && isBuiltin(imp.spec)
        const externalForbidden = row.closedSpecifiers && imp.resolution === 'external' && !testBuiltin
        if (externalForbidden || (imp.resolution === 'unresolved' &&
          (row.closedSpecifiers || /^(\.{1,2}\/|@\/|~\/)/.test(imp.spec)))) {
          const rule = `${ruleIdOf(file.module)}-${externalForbidden ? 'EXTERNAL' : 'UNRESOLVED'}`
          const hit = !row.closedSpecifiers && directives.find((d) => d.line >= imp.stmtLine - 1 && d.line <= imp.line + 2)
          if (hit && hit.reason.length >= 2) {
            exemptionsUsed += 1
            exemptions.push({ rule, file: file.rel, line: imp.line, spec: imp.spec, target: '(解析不到)', reason: hit.reason })
            continue
          }
          perRow[row.module] = (perRow[row.module] ?? 0) + 1
          violations.push({
            rule,
            file: file.rel,
            line: imp.line,
            spec: imp.spec,
            from: file.module,
            target: '(解析不到)',
            targetModule: '(unknown)',
            detail: externalForbidden ? 'external' : 'unresolved',
            msg: externalForbidden
              ? `${file.module} 禁止外部依赖（'${imp.spec}'）：${row.reason}`
              : `${file.module} 的 import 无法解析到仓库内文件（'${imp.spec}'），边界门禁无法判断它指向哪个模块`,
            fixHint: row.closedSpecifiers ? row.fixHint() : '把路径改到真实存在的文件（相对仓库根的层数常见错一级）；确实要引用仓库外的东西就写包名，不要在相对路径里跨出仓库',
          })
        }
        continue
      }
      const targetModule = moduleOf(imp.target)
      if (targetModule === file.module) continue
      const key = `${file.module}->${targetModule}`
      moduleEdges.set(key, (moduleEdges.get(key) ?? 0) + 1)
      const forbidden = matchesAny(row.forbid, targetModule)
      const allowed = matchesAny(row.allow, targetModule) &&
        (row.allowSpecifiers === undefined || row.allowSpecifiers.includes(imp.spec))
      if (!forbidden && allowed) continue
      const rule = forbidden ? `${ruleIdOf(file.module)}-FORBIDDEN` : `${ruleIdOf(file.module)}-NOT-ALLOWED`
      const msg = forbidden
        ? `${file.module} 禁止依赖 ${targetModule}（'${imp.spec}' → ${imp.target}）：${row.reason}`
        : `${file.module} 的允许清单里没有 ${targetModule}（'${imp.spec}' → ${imp.target}）：${row.reason}`
      // 行内豁免：指令要么写在语句上一行（常见写法），要么写在语句内部/尾注
      // （多行 import 的 `} from '…' // boundary-allow: 理由`），两种都认
      const hit = !row.closedSpecifiers && directives.find((d) => d.line >= imp.stmtLine - 1 && d.line <= imp.line + 2)
      if (hit && hit.reason.length >= 2) {
        exemptionsUsed += 1
        exemptions.push({ rule, file: file.rel, line: imp.line, spec: imp.spec, target: imp.target, reason: hit.reason })
        continue
      }
      perRow[row.module] = (perRow[row.module] ?? 0) + 1
      violations.push({
        rule,
        file: file.rel,
        line: imp.line,
        spec: imp.spec,
        from: file.module,
        target: imp.target,
        targetModule,
        detail: forbidden ? 'forbidden' : 'not-allowed',
        msg,
        fixHint: row.fixHint({ file: file.rel, target: imp.target, targetModule, spec: imp.spec, module: file.module }),
      })
    }
  }

  const uncovered = [...g.modules.keys()].filter((m) => !ROW_BY_MODULE.has(m)).sort()

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  return {
    violations,
    exemptions,
    stats: {
      files: g.stats.files,
      rows: MATRIX.length,
      checkedFiles: [...g.modules.keys()].filter((m) => ROW_BY_MODULE.has(m)).length,
      moduleEdges: moduleEdges.size,
      exemptions: exemptionsUsed,
      perRow,
      uncovered,
      internalEdges: g.stats.internalEdges,
    },
  }
}

export { ROW_BY_MODULE, LEGACY_UI, BUSINESS, SHARED }
