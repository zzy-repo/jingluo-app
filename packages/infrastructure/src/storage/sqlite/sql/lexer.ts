/**
 * 内存 SQL 替身的词法分析：只有一份职责 —— 把 SQL 文本切成带位置的 token。
 *
 * 为什么要单独一层：解析器要能报「第几个字符附近不对」。只按正则切词再拼，位置信息就丢了，
 * 而内存替身读的是**新增的 DDL 与仓储 SQL**，出错时最需要的恰恰是哪一句、错在哪。
 */
import { SqliteError } from '../driver.js'

export type Token =
  | { readonly type: 'ident'; readonly text: string; readonly offset: number }
  | { readonly type: 'number'; readonly value: number; readonly offset: number }
  | { readonly type: 'string'; readonly value: string; readonly offset: number }
  | { readonly type: 'param'; readonly index: number | null; readonly offset: number }
  | { readonly type: 'punct'; readonly text: string; readonly offset: number }
  | { readonly type: 'eof'; readonly offset: number }

/** 长符号在前：`<=` 必须先于 `<` 匹配，否则 `a <= b` 会被切成 `<` + `=`。 */
const PUNCTUATION = ['<=', '>=', '<>', '!=', '=', '<', '>', '(', ')', ',', ';', '*', '+', '-', '.'] as const

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
const isIdentStart = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_'
const isIdentPart = (ch: string): boolean => isIdentStart(ch) || isDigit(ch) || ch === '$'

/** 单引号字符串：SQL 的转义是写两遍（`''` = 一个单引号），不是反斜杠。 */
const readQuoted = (sql: string, start: number, close: string): { readonly value: string; readonly next: number } => {
  let index = start + 1
  let value = ''
  while (index < sql.length) {
    const ch = sql[index]
    if (ch === close) {
      if (sql[index + 1] === close) {
        value += close
        index += 2
        continue
      }
      return { value, next: index + 1 }
    }
    value += ch
    index += 1
  }
  throw new SqliteError('sql-unsupported', `引号没有闭合（位置 ${start}）`)
}

export const tokenize = (sql: string): readonly Token[] => {
  const tokens: Token[] = []
  let index = 0
  while (index < sql.length) {
    const ch = sql[index]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      index += 1
      continue
    }
    if (ch === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') {
        index += 1
      }
      continue
    }
    if (ch === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      if (end === -1) {
        throw new SqliteError('sql-unsupported', `块注释没有闭合（位置 ${index}）`)
      }
      index = end + 2
      continue
    }
    if (ch === "'") {
      const read = readQuoted(sql, index, "'")
      tokens.push({ type: 'string', value: read.value, offset: index })
      index = read.next
      continue
    }
    if (ch === '"' || ch === '`') {
      const read = readQuoted(sql, index, ch)
      tokens.push({ type: 'ident', text: read.value, offset: index })
      index = read.next
      continue
    }
    if (ch === '[') {
      const end = sql.indexOf(']', index + 1)
      if (end === -1) {
        throw new SqliteError('sql-unsupported', `方括号标识符没有闭合（位置 ${index}）`)
      }
      tokens.push({ type: 'ident', text: sql.slice(index + 1, end), offset: index })
      index = end + 1
      continue
    }
    if (isDigit(ch)) {
      let end = index
      while (end < sql.length && (isDigit(sql[end]) || sql[end] === '.')) {
        end += 1
      }
      const text = sql.slice(index, end)
      const value = Number(text)
      if (!Number.isFinite(value)) {
        throw new SqliteError('sql-unsupported', `数字字面量无法解析：${text}`)
      }
      tokens.push({ type: 'number', value, offset: index })
      index = end
      continue
    }
    if (isIdentStart(ch)) {
      let end = index
      while (end < sql.length && isIdentPart(sql[end])) {
        end += 1
      }
      tokens.push({ type: 'ident', text: sql.slice(index, end), offset: index })
      index = end
      continue
    }
    if (ch === '?') {
      let end = index + 1
      while (end < sql.length && isDigit(sql[end])) {
        end += 1
      }
      const digits = sql.slice(index + 1, end)
      tokens.push({ type: 'param', index: digits === '' ? null : Number(digits), offset: index })
      index = end
      continue
    }
    const punct = PUNCTUATION.find((candidate) => sql.startsWith(candidate, index))
    if (punct === undefined) {
      throw new SqliteError('sql-unsupported', `无法识别的字符 "${ch}"（位置 ${index}）`)
    }
    tokens.push({ type: 'punct', text: punct, offset: index })
    index += punct.length
  }
  tokens.push({ type: 'eof', offset: sql.length })
  return tokens
}
