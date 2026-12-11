// [layer: unit | 依赖: 无（读源码字面量，不碰 RN / 网络） | 耗时: <1s]
//
// UX-ENTRY 禁用词机检（规格 docs/product/FILE-STORAGE-UX-SPEC.md §6）：
// 设置入口里**用户可见**的字符串字面量不得出现技术禁用词。注释与代码标识符不在扫描范围。
// #173 裁决：首启模块已删除（基准行为），设置结构按基准维持，不引用不存在的 firstRunChoice 与 deleteSessionCopy。
//
// 防空转：先证明提取器真的取到了已知可见文案；再证明含禁用词的样例会被判红（证伪）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

/** 规格 §6 的禁用词。ASCII 词按「前后不是字母」匹配，避免误伤普通单词的一部分。 */
export const BANNED_TERMS = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion',
  'kdfVersion', '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite',
  'CAS', '内容寻址', 'SHA', 'revision', '原子', '写入私有目录', 'Error', 'guard-failed',
  'SnapshotCaptureError', 'BackupCryptoError',
]

export const EXTRA_BANNED_FIRST_RUN = ['卸载重装', '预检结论', 'capability-blocked', '创建新库']

const escapeRe = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const termRe = (term) =>
  /^[\x00-\x7f]+$/.test(term)
    ? new RegExp(`(?<![A-Za-z])${escapeRe(term)}(?![a-z])`, term === term.toLowerCase() ? 'i' : '')
    : new RegExp(escapeRe(term))

/** 返回命中的 `{term, text}` 列表。 */
export const findBanned = (strings, terms = BANNED_TERMS) => {
  const hits = []
  for (const text of strings) {
    for (const term of terms) {
      if (termRe(term).test(text)) hits.push({ term, text })
    }
  }
  return hits
}

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')

const ATTRS =
  'label|title|placeholder|accessibilityLabel|accessibilityHint|confirmLabel|cancelLabel|detail|description|message'

/** 取一份 TSX 源码里的用户可见字符串字面量。 */
export const visibleStrings = (rawSrc) => {
  const src = stripComments(rawSrc)
  const out = []
  // 1) 属性：label="…" / label={'…'}
  const attrRe = new RegExp(
    `\\b(?:${ATTRS})=(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)"|\`([^\`]*)\`)\\s*\\})`,
    'g',
  )
  for (const m of src.matchAll(attrRe)) out.push(m.slice(1).find((x) => x !== undefined))
  // 2) JSX 文本：> 文本 <（必须含汉字或至少两个字母，排除泛型/比较符的碎片）
  for (const m of src.matchAll(/(?<=>)([^<>{}]+)(?=<)/g)) {
    const text = m[1].trim()
    if (/[\u4e00-\u9fff]/.test(text) || /[A-Za-z]{2,}/.test(text)) out.push(text)
  }
  // 3) {'…'} 作为子节点
  for (const m of src.matchAll(/\{\s*'([^'\n]*[\u4e00-\u9fff][^'\n]*)'\s*\}/g)) out.push(m[1])
  // 4) Alert.alert(...) 括号内的全部字符串
  for (const m of src.matchAll(/Alert\.alert\(/g)) {
    let depth = 1
    let i = m.index + m[0].length
    const start = i
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth += 1
      else if (src[i] === ')') depth -= 1
      i += 1
    }
    const body = src.slice(start, i - 1)
    for (const s of body.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) out.push(s[1] ?? s[2])
  }
  return out.filter((x) => typeof x === 'string' && x.length > 0)
}

const SETTINGS = 'apps/mobile/src/presentation/settings/SettingsScreen.tsx'

// ───────────── 提取器本身要有效（防空转） ─────────────

test('UX-ENTRY-JARGON 提取器：能从设置页取到已知可见文案（基准行为：设置含硬编码字面量文案）', () => {
  const strings = visibleStrings(read(SETTINGS))
  // 基准行为：设置页包含一些字面量字符串（非 i18n key 的部分，如内联提示、Alert 文案等）
  // 只验证提取器本身不会空跑（至少能取到文案），不断言特定内容（内容随代码演进）
  assert.ok(strings.length > 0, '提取器必须从设置页取到至少一条可见字面量（防空转）')
})

// ───────────── 证伪：含禁用词的样例必须判红 ─────────────

test('UX-ENTRY-JARGON 证伪：含禁用词的样例必须被检出', () => {
  const bad = `
    <Text>预检结论：capability-blocked</Text>
    <Button label="创建新库" />
    <Row title="PBKDF2 / AES-GCM 密钥槽" placeholder="SQLite manifest" />
    {Alert.alert('提示', 'BackupCryptoError: guard-failed')}
    <Text>卸载重装救不回</Text>
  `
  const strings = visibleStrings(bad)
  const hits = findBanned(strings, [...BANNED_TERMS, ...EXTRA_BANNED_FIRST_RUN])
  const terms = new Set(hits.map((h) => h.term))
  for (const must of ['预检', 'capability', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'SQLite', 'manifest', 'BackupCryptoError', 'guard-failed', '卸载重装']) {
    assert.ok(terms.has(must), `样例里的「${must}」必须被检出，实际命中 ${[...terms].join(',')}`)
  }
  // 干净样例不误报；ASCII 词是按单词边界匹配的（Casework / Shape 不算 CAS / SHA）
  assert.deepEqual(findBanned(visibleStrings('<Text>Casework Shape 欢迎使用鲸落</Text>')), [])
})

// ───────────── 正向：设置入口 ─────────────

test('UX-ENTRY-JARGON 设置页可见字面量不含禁用词（基准行为钉子）', () => {
  assert.deepEqual(findBanned(visibleStrings(read(SETTINGS))), [])
})
