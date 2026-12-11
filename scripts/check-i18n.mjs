#!/usr/bin/env node
/**
 * i18n 编译期门禁（Issue #314）。
 *
 * `src/i18n/en.ts` 的 `satisfies Record<keyof typeof zh, string>` 已经挡住了「zh 有、en 没」，
 * 但 tsc 看不见下面这几类（这正是本脚本的增量价值）：
 *
 *   R1 key 集合相等        —— 双向齐平，并把差异列成人话（tsc 的 TS2741 只报类型，不报清单）
 *   R2 占位符对齐          —— 同一 key 的 `{name}` 集合必须一致；`{count}` / `{total}` 错位不会报错，
 *                             界面直接把「共 {total} 笔」端给用户，和缺 key 是同一类病
 *   R3 代码引用的 key 存在 —— `t('...')` / `translate('...')` 里的字面量必须真的在 zh 里
 *                             （类型系统只在字面量位置生效，动态拼出来的 key 它管不到）
 *   R4 无孤立 key          —— 定义了但 src/** 里没人引用；存量死 key 登记在 ORPHAN_BASELINE，
 *                             **只许减不许增**（新增孤立 key 即失败）
 *   R5 空值 / 纯空白       —— 空文案会让界面出现「有块地方是空的」，比缺 key 更难查
 *
 * 刻意不 import 任何 .ts：脚本要能被 CI 单独跑，不依赖打包器 / ts 运行时。
 * 解析只认 zh.ts / en.ts 的「顶层 key: '字符串'」形态（含跨行字符串），不写完整 TS 解析器。
 *
 *   node scripts/check-i18n.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VENDORED_DIR_PREFIXES = [
  'apps/mobile/src/presentation/chat/whalefall/controlled-html/vendor',
  'apps/mobile/src/presentation/chat/whalefall/math-mermaid/offline-katex',
  'apps/mobile/src/presentation/chat/whalefall/math-mermaid/offline-mathjax',
  'apps/mobile/src/presentation/chat/whalefall/math-mermaid/offline-mermaid',
]

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ZH_FILE = 'src/i18n/zh.ts'
const EN_FILE = 'src/i18n/en.ts'
const I18N_DIR = path.join(ROOT, 'src/i18n')

/**
 * R4 基线：当前 main 上「已定义、但 src/** 里没有引用」的存量 key。
 *
 * 本单（#314）只允许往 zh/en 追加自己的 key，不删别人的文案，所以存量先登记在这里；
 * 它们各自的清理归对应单子。**新增孤立 key 会直接失败**；基线里的 key 一旦被引用，
 * 脚本会提示把它从基线删掉（登记簿只能减，和 `check-log-coverage` 的 metaDebt 同一套规矩）。
 */
const ORPHAN_BASELINE = new Set([
  'apiKeyStart',
  'compatBootFooter',
  'compatBootHowTo',
  'compatBootLead',
  'compatBootMissing',
  'compatBootRuntimeError',
  'compatBootTimeout',
  'compatBootTitle',
  'completionServerBusyToast',
  'historyImportUrlRestarted',
  'historyImportUrlResumed',
  'settingsLocation',
  'settingsLocationCity',
  'settingsLocationProvince',
  'settingsLocationRegion',
  // 重构中，UI 落地后移除（#487 铺路）：登录注册 / 账户与消费 / 卡密兑换 / 邀请 / 邮箱绑定
  // 四条链路的词条骨架。这批 key 的引用方由 #487 的 UI 线接入，接入一个就从这里删一个（基线只许减）。
  // `inviteCode` 不在此列：它已经是既有代码里的字段名（src/services/invite/**），R4 视为已引用。
  'consumeBalance',
  'consumeBalanceApprox',
  'consumeCopyKey',
  'consumeCreateKey',
  'consumeDeleteConfirm',
  'consumeDeleteKey',
  'consumeKeyCopied',
  'consumeKeyExpiresAt',
  'consumeKeyList',
  'consumeKeyName',
  'consumeKeyStatus',
  'consumeKeyStatusInactive',
  'consumeKeyStatusActive',
  'consumeRedeemCodeInvalid',
  'consumeRedeemCodeUsed',
  'consumeUsage',
  'consumeUsageMonth',
  'consumeUsageToday',
  'emailBindCodeSent',
  'emailBindFailed',
  'emailBindSuccess',
  'emailBindUnbindSuccess',
  'inviteDisabled',
  'sub2authCodeInvalid',
  'sub2authCodeSent',
  'sub2authConfirmPassword',
  'sub2authEmailInvalid',
  'sub2authForgotPassword',
  'sub2authLoginFailed',
  'sub2authLogout',
  'sub2authNetworkError',
  'sub2authPassword',
  'sub2authRegister',
  'sub2authRegisterSuccess',
  'sub2authSendCode',
  'sub2authSwitchAccount',
  'sub2authTwoFactorHint',
  // ── W14 片段（src/i18n/fragments/*.ts，经 zh.ts/en.ts 顶层 `...xxxZh` 展开并入）里「已定义、UI 还没接」的存量 key。
  // 登记原因（#182）：解析器以前遇到 `...` 就中断，片段 key 从未受 R4 约束，这 37 个在纳入检查的那一刻
  // 才暴露为孤立。它们是 W14-02/03/04/05 并行工作包预置的文案骨架，引用方由各自 UI 线接入。
  // 过期判据：接入一个，R4 就会提示「基线可减」，必须从这里删掉；基线只许减不许增。
  // 没有接入计划的 key 应该直接从片段里删（而不是继续挂在这里）。
  'auth.field.autofillEmail',
  'auth.field.autofillCurrentPassword',
  'auth.field.autofillNewPassword',
  'auth.field.autofillOneTimeCode',
  'auth.validation.fixBeforeSubmit',
  'auth.login.title',
  'auth.login.submitting',
  'auth.login.toRegister',
  'auth.login.noEntryWired',
  'auth.register.title',
  'auth.register.submitting',
  'auth.register.codeSentHint',
  'auth.profile.balanceValue',
  'auth.switch.title',
  'auth.switch.clearedCache',
  'models.back',
  'models.managedKeyIssuedBy',
  'models.managedKeySignedOutHint',
  'models.managedKeyRealignAction',
  'models.probeUnwired',
  'models.modelsAvailable',
  'wallet.orderList',
  'wallet.orderAmount',
  'wallet.orderStatus',
  'wallet.orderTime',
  'chat.code.toolbar.copied',
  'chat.attachment.unavailable',
  'settings.badge.wiredHint',
  'settings.badge.unsupportedHint',
  'settings.action.resetPreferences',
  'settings.storage.title',
  'settings.storage.migration.detail',
  'protection.archive.import.ok',
])

/**
 * 「本地补充文案表」：页面自己的 `t()` 先查这张表、查不到才走全局 i18n（如钱包页 `useWalletT()`），
 * 所以 `t('wallet.balanceUnwired')` 引用的 key 不在 zh.ts 里、却是合法的。
 * 这里把它们当成**已知 key 的另一个来源**（R3 不再误报），同时对它们自己做 zh/en 齐平与占位符对齐
 * （不能因为「不在全局表里」就脱离 R1/R2）。新增这类表必须在此登记，不是「凡是 wallet.* 都放行」。
 */
const LOCAL_COPY_TABLES = [
  // 「旧版鲸落备份导入」的文案表（导入提速工作包）：与原 walletCopy 同一条理由 ——
  // `apps/mobile/**` 相对 import `src/i18n/**` 会新增 `MONO-CROSS-PKG-REL` 边（该基线只许降），
  // 所以文案就近放在表现层边界内，这里登记后照受 R1 齐平 / R2 占位符对齐约束。
  { file: 'apps/mobile/src/presentation/settings/legacyImportCopy.ts', zh: 'ZH', en: 'EN' },
]

const failures = []
const notes = []
/** @type {string[]} */
const fail = (rule, message) => failures.push(`[${rule}] ${message}`)

// ------------------------------------------------------------------ 解析
/**
 * 从 `export const <name>[: 类型] = [Object.freeze(]{ ... }` 里解析「顶层 key → 字符串值」。
 *
 * 认的条目形态（issue #182）：
 *   · `key: '文案'` / `"key": '文案'` / `'a.b.c': '文案'`（单/双引号、跨行字符串、`'a' + 'b'` 拼接）
 *   · `...ident` 顶层展开：`ident` 必须是本文件 `import { X as ident } from './fragments/y.js'`
 *     引进来的片段，片段文件里 `export const X = {…}`（或 `Object.freeze({…})`）的 key 并入同一张表。
 *     解析不出来（ident 不是 import / 文件不存在 / 片段里找不到该导出）一律记为解析失败，不静默跳过 ——
 *     以前遇到 `...` 就 break，于是门禁恒红，而且片段里的 key 根本不受 R1–R5 约束。
 * 值不是字符串字面量时记为解析失败（交给门禁报）。
 *
 * @returns {{ table: Map<string, string | null>, origin: Map<string, string>, duplicated: string[], broken: string[], spreads: string[] }}
 */
const parseTable = (relFile, name, seen = new Set()) => {
  let source
  try {
    source = fs.readFileSync(path.join(ROOT, relFile), 'utf8')
  } catch {
    return {
      table: new Map(),
      origin: new Map(),
      duplicated: [],
      broken: [`${relFile}：文件读不出来（被移走/改名了？门禁登记的 i18n 来源必须存在）`],
      spreads: [],
    }
  }
  const table = new Map()
  /** key → 定义它的文件（主表 / 片段），报错点名用 */
  const origin = new Map()
  const duplicated = []
  const broken = []
  const spreads = []
  const result = { table, origin, duplicated, broken, spreads }
  // 同一导出被多处展开会递归，防环
  const guard = `${relFile}#${name}`
  if (seen.has(guard)) {
    broken.push(`${relFile}：\`${name}\` 的展开成环`)
    return result
  }
  const nextSeen = new Set(seen).add(guard)
  const marker = new RegExp(
    `(?:export\\s+)?const ${name.replace(/[$]/g, '\\$&')}\\s*(?::[^=]*?)?=\\s*(?:Object\\.freeze\\(\\s*)?\\{`
  ).exec(source)
  if (marker === null) {
    broken.push(`${relFile}：找不到 \`export const ${name} = {\`（含 Object.freeze({ 形态）`)
    return result
  }
  const isSpace = (char) => char === ' ' || char === '\n' || char === '\r' || char === '\t'
  let index = marker.index + marker[0].length
  const skipTrivia = () => {
    for (;;) {
      while (index < source.length && (isSpace(source[index]) || source[index] === ',')) {
        index += 1
      }
      // 条目之间允许注释（本仓在 zh.ts 里用 /* ... */ 标注分组）
      if (source.startsWith('//', index)) {
        const end = source.indexOf('\n', index)
        index = end < 0 ? source.length : end + 1
        continue
      }
      if (source.startsWith('/*', index)) {
        const end = source.indexOf('*/', index + 2)
        index = end < 0 ? source.length : end + 2
        continue
      }
      return
    }
  }
  /** 读一个字符串字面量（index 指向引号）；失败返回 null */
  const readString = () => {
    const quote = source[index]
    index += 1
    let value = ''
    while (index < source.length) {
      const char = source[index]
      if (char === '\\') {
        const next = source[index + 1] ?? ''
        value += next === 'n' ? '\n' : next === 't' ? '\t' : next
        index += 2
        continue
      }
      if (char === quote) {
        index += 1
        return value
      }
      value += char
      index += 1
    }
    return null
  }
  const skipSpaces = () => {
    while (index < source.length && isSpace(source[index])) {
      index += 1
    }
  }
  while (index < source.length) {
    skipTrivia()
    if (source[index] === '}') {
      break
    }
    // ---- 顶层展开 `...ident`
    if (source.startsWith('...', index)) {
      const spread = /^\.\.\.\s*([A-Za-z_$][\w$]*)/.exec(source.slice(index))
      if (spread === null) {
        broken.push(`${relFile}：偏移 ${index} 处是 \`...\` 但后面不是标识符（只认 \`...ident\` 顶层展开）`)
        break
      }
      index += spread[0].length
      const ident = spread[1]
      spreads.push(ident)
      const imported = new RegExp(
        `import\\s*\\{([^}]*)\\}\\s*from\\s*['"]([^'"]+)['"]`,
        'g'
      )
      let target = null
      for (const match of source.matchAll(imported)) {
        for (const part of match[1].split(',')) {
          const alias = /^\s*([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part)
          if (alias !== null && (alias[2] ?? alias[1]) === ident) {
            target = { exported: alias[1], from: match[2] }
          }
        }
      }
      if (target === null || !target.from.startsWith('.')) {
        broken.push(`${relFile}：\`...${ident}\` 不是从相对路径 import 进来的片段，读不出它的 key`)
        break
      }
      const fragmentFile = path
        .relative(ROOT, path.resolve(path.dirname(path.join(ROOT, relFile)), target.from))
        .split(path.sep)
        .join('/')
        .replace(/\.js$/, '.ts')
      if (!fs.existsSync(path.join(ROOT, fragmentFile))) {
        broken.push(`${relFile}：\`...${ident}\` 指向的片段文件 ${fragmentFile} 不存在`)
        break
      }
      const fragment = parseTable(fragmentFile, target.exported, nextSeen)
      broken.push(...fragment.broken)
      if (fragment.table.size === 0 && fragment.broken.length === 0) {
        broken.push(`${fragmentFile}：\`${target.exported}\` 解析出 0 个 key（展开了一个空片段，门禁不该静默放过）`)
      }
      for (const [key, value] of fragment.table) {
        if (table.has(key)) {
          duplicated.push(key)
        }
        table.set(key, value)
        origin.set(key, fragmentFile)
      }
      duplicated.push(...fragment.duplicated)
      continue
    }
    // ---- 普通条目：key 可以是标识符，也可以是带引号的字符串
    let key
    if (source[index] === "'" || source[index] === '"') {
      key = readString()
      if (key === null) {
        broken.push(`${relFile}：偏移 ${index} 处的带引号 key 没有闭合`)
        break
      }
    } else {
      const keyMatch = /^[A-Za-z_$][\w$]*/.exec(source.slice(index))
      if (keyMatch === null) {
        broken.push(`${relFile}：偏移 ${index} 处读不出 key（不是「key: '文案'」或「...片段」的形态）`)
        break
      }
      key = keyMatch[0]
      index += key.length
    }
    skipSpaces()
    if (source[index] !== ':') {
      broken.push(`${relFile}：key \`${key}\` 后面不是冒号`)
      break
    }
    index += 1
    skipSpaces()
    const quote = source[index]
    if (quote !== "'" && quote !== '"') {
      // 不是字符串字面量：值为 null，R5 会报「不是非空字符串」
      table.set(key, null)
      // 跳过这个值，直到行尾逗号 / 下一个顶层 key；这类写法在本仓不存在，保守起见直接停
      broken.push(`${relFile}：key \`${key}\` 的值不是字符串字面量`)
      break
    }
    let value = readString()
    if (value === null) {
      broken.push(`${relFile}：key \`${key}\` 的字符串没有闭合`)
      break
    }
    // `'a' + 'b'` 拼接（片段里为了换行好看会这么写）
    for (;;) {
      const save = index
      skipTrivia()
      // skipTrivia 会吞逗号：只有紧跟 `+` 才算拼接，否则回退
      if (source[save] === ',' || source[index] !== '+') {
        index = save
        break
      }
      index += 1
      skipSpaces()
      if (source[index] !== "'" && source[index] !== '"') {
        broken.push(`${relFile}：key \`${key}\` 的值是「字符串 + 非字符串字面量」，读不出`)
        value = null
        break
      }
      const more = readString()
      if (more === null) {
        broken.push(`${relFile}：key \`${key}\` 拼接的字符串没有闭合`)
        value = null
        break
      }
      value += more
    }
    if (value === null) {
      break
    }
    if (table.has(key)) {
      duplicated.push(key)
    }
    table.set(key, value)
    origin.set(key, relFile)
  }
  return result
}

const zh = parseTable(ZH_FILE, 'zh')
const en = parseTable(EN_FILE, 'en')

/** 本地补充文案表的 key → 值（zh/en 各一张） */
const localKeys = new Set()
const localParsed = LOCAL_COPY_TABLES.map((entry) => ({
  entry,
  zh: parseTable(entry.file, entry.zh),
  en: parseTable(entry.file, entry.en),
}))
for (const { entry, zh: localZh, en: localEn } of localParsed) {
  for (const message of [...localZh.broken, ...localEn.broken]) {
    fail('解析', message)
  }
  for (const key of localZh.table.keys()) {
    localKeys.add(key)
    if (!localEn.table.has(key)) {
      fail('R1', `${entry.file} 的本地文案 \`${key}\` 只在 ${entry.zh} 里，${entry.en} 缺`)
    }
  }
  for (const key of localEn.table.keys()) {
    localKeys.add(key)
    if (!localZh.table.has(key)) {
      fail('R1', `${entry.file} 的本地文案 \`${key}\` 只在 ${entry.en} 里，${entry.zh} 缺`)
    }
  }
}

for (const message of [...zh.broken, ...en.broken]) {
  fail('解析', message)
}
for (const [file, parsed] of [
  [ZH_FILE, zh],
  [EN_FILE, en],
]) {
  for (const key of parsed.duplicated) {
    fail('R1', `${file} 里 key \`${key}\` 重复定义（后面的会覆盖前面的）`)
  }
}

// ------------------------------------------------------------------ R1 key 集合相等
const onlyInZh = [...zh.table.keys()].filter((key) => !en.table.has(key))
const onlyInEn = [...en.table.keys()].filter((key) => !zh.table.has(key))
for (const key of onlyInZh) {
  fail('R1', `\`${key}\` 只在 zh 里，en 缺`)
}
for (const key of onlyInEn) {
  fail('R1', `\`${key}\` 只在 en 里，zh 缺`)
}

// ------------------------------------------------------------------ R2 占位符对齐
const PLACEHOLDER = /\{(\w+)\}/g
const placeholders = (value) => {
  if (typeof value !== 'string') {
    return ''
  }
  return [...new Set([...value.matchAll(PLACEHOLDER)].map((match) => match[1]))].sort().join(', ')
}
for (const [key, zhValue] of zh.table) {
  if (!en.table.has(key)) {
    continue
  }
  const zhPlaceholders = placeholders(zhValue)
  const enPlaceholders = placeholders(en.table.get(key))
  if (zhPlaceholders !== enPlaceholders) {
    fail(
      'R2',
      `\`${key}\` 占位符不一致：zh(${zhPlaceholders || '无'}) vs en(${enPlaceholders || '无'})`
    )
  }
}

// ------------------------------------------------------------------ R3/R4 代码引用
const walk = (dir) => {
  if (!fs.existsSync(dir)) {
    return []
  }
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const rel = path.relative(ROOT, full).split(path.sep).join('/')
      if (full === I18N_DIR || VENDORED_DIR_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
        continue
      }
      out.push(...walk(full))
      continue
    }
    if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

// 引用面不止 `src/**`：迁移之后一多半设置界面在 `apps/mobile/src/**`，
// 设计系统组件在 `packages/ui-native/src/**`，它们同样按 `t('key')` 取文案。
// 只扫 `src/**` 会把「已经接上界面」的新 key 判成孤立 key。
const codeFiles = [
  ...walk(path.join(ROOT, 'src')),
  ...walk(path.join(ROOT, 'apps/mobile/src')),
  // 路由层（expo-router 的 app/）同样渲染文案：`_layout.tsx` 的启动提示就在这里取词
  ...walk(path.join(ROOT, 'apps/mobile/app')),
  ...walk(path.join(ROOT, 'packages/ui-native/src')),
  ...walk(path.join(ROOT, 'packages/account/src')),
  ...walk(path.join(ROOT, 'packages/billing/src')),
]
const toRel = (full) => path.relative(ROOT, full).split(path.sep).join('/')

/** 从 `(` 开始按括号配平取出实参文本（字符串 / 模板里的括号不计数） */
const readCallArgs = (source, openIndex) => {
  let depth = 0
  let quote = null
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === '\\') {
        index += 1
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
    } else if (char === '(' || char === '[' || char === '{') {
      depth += 1
    } else if (char === ')' || char === ']' || char === '}') {
      depth -= 1
      if (depth === 0) {
        return { text: source.slice(openIndex + 1, index), end: index }
      }
    }
  }
  return { text: source.slice(openIndex + 1), end: source.length }
}

/** 一行里第 index 个字符的行号（1 基），报错用 */
const lineOf = (source, index) => {
  let line = 1
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source[cursor] === '\n') {
      line += 1
    }
  }
  return line
}

// 为什么这样写（2026-12 修补 R3 漏报）：
// `t` 经 props 往下传的组件很常见，调用点写成 `props.t('key')`（如 QuotaPanel.tsx）。
// 原正则 `(^|[^\w$.])(t|translate)\s*\(` 把 `.` 排除在边界字符类外 —— 这是有意的，
// 为的是不误吃 `foo.t(` / `i18n.t(` / `moment.t(` 这类别的对象的同名方法；
// 但 `props.t(` 与 `foo.t(` 形式相同，于是 props 下传的调用点一个都匹配不到，
// 这类漏翻永远不会被 R3 发现（检查工具自己的漏报，比报错更严重）。
// 改法：`.` 仍留在边界类外（不放宽对任意 `x.t(` 的匹配），另加一条零宽后视断言，
// 只在接收者正好是 `prop.` / `props.` 时才从句中点放行；后视不消耗字符，
// 所以下面用 `call.index + call[0].length - 1` 求 `(` 位置的算法不受影响。
// `\b` 保证 `someprops.t(` 之类的后缀词不被误认。
const CALL = /(^|[^\w$.]|(?<=\bprops?\.))(t|translate)\s*\(/g
/** `x === 'done'` 这类状态字面量不是 key：比较运算符两侧的字面量一律不算引用 */
const COMPARISON_BEFORE = /(?:===|!==|==|!=)\s*$/
const COMPARISON_AFTER = /^\s*(?:===|!==|==|!=)/
const LITERAL = /'([^'\\]*)'|"([^"\\]*)"/g

const referencedKeys = new Set()
const dynamicCallFiles = new Set()

for (const full of codeFiles) {
  const source = fs.readFileSync(full, 'utf8')
  for (const call of source.matchAll(CALL)) {
    const openIndex = call.index + call[0].length - 1
    const { text } = readCallArgs(source, openIndex)
    if (text.includes('`')) {
      dynamicCallFiles.add(toRel(full))
    }
    for (const literal of text.matchAll(LITERAL)) {
      const value = literal[1] ?? literal[2] ?? ''
      const at = openIndex + 1 + literal.index
      const before = source.slice(Math.max(0, at - 16), at)
      const after = source.slice(at + literal[0].length, at + literal[0].length + 16)
      if (COMPARISON_BEFORE.test(before) || COMPARISON_AFTER.test(after)) {
        continue
      }
      referencedKeys.add(value)
      if (!zh.table.has(value) && !localKeys.has(value) && /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*$/.test(value)) {
        fail('R3', `${toRel(full)}:${lineOf(source, at)} 引用了不存在的 key \`${value}\``)
      }
    }
  }
}

// ------------------------------------------------------------------ R4 孤立 key
/** 全量引用语料：引号里的字面量 + `zh.xxx` / `en.xxx` 形式的属性访问 */
const quotedLiterals = new Set()
const propertyNames = new Set()
for (const full of codeFiles) {
  const source = fs.readFileSync(full, 'utf8')
  for (const match of source.matchAll(/(['"`])([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\1/g)) {
    quotedLiterals.add(match[2])
  }
  for (const match of source.matchAll(/\.([A-Za-z_$][\w$]*)\b/g)) {
    propertyNames.add(match[1])
  }
}

const orphans = [...zh.table.keys()].filter(
  (key) => !quotedLiterals.has(key) && !propertyNames.has(key)
)
const orphanSet = new Set(orphans)
for (const key of orphans) {
  if (!ORPHAN_BASELINE.has(key)) {
    fail('R4', `\`${key}\` 定义了但 src/** 里没人引用（新增孤立 key）`)
  }
}
for (const key of ORPHAN_BASELINE) {
  if (!orphanSet.has(key)) {
    notes.push(`ℹ R4 基线可减：\`${key}\` 已经被引用了，从 ORPHAN_BASELINE 删掉它`)
  }
}

// ------------------------------------------------------------------ R5 空值 / 纯空白
for (const [file, parsed] of [
  [ZH_FILE, zh],
  [EN_FILE, en],
]) {
  for (const [key, value] of parsed.table) {
    if (typeof value !== 'string') {
      fail('R5', `${file} 的 \`${key}\` 不是字符串字面量`)
      continue
    }
    if (value.trim() === '') {
      fail('R5', `${file} 的 \`${key}\` 是空值 / 纯空白`)
    }
  }
}

// ------------------------------------------------------------------ 输出
for (const note of notes) {
  console.log(note)
}
if (dynamicCallFiles.size > 0) {
  console.log(
    `ℹ R3 有 ${dynamicCallFiles.size} 个文件在 t()/translate() 里用了模板字符串，动态 key 无法静态校验（已知边界）`
  )
}

if (failures.length > 0) {
  for (const message of failures) {
    console.error(`✗ ${message}`)
  }
  console.error(
    `\ni18n 门禁失败：zh ${zh.table.size} / en ${en.table.size} keys，failures: ${failures.length}`
  )
  process.exit(1)
}

console.log(
  `R1 key 集合：zh ${zh.table.size} / en ${en.table.size} ✓  ` +
    `R2 占位符对齐 ✓  R3 代码引用 ${referencedKeys.size} 个 key 全部存在 ✓  ` +
    `R4 孤立 key：0 个新增（基线 ${orphans.length} 个存量）✓  R5 无空值 ✓`
)
console.log(`i18n OK：${zh.table.size}/${en.table.size} keys，failures: 0`)
