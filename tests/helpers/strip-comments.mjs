/**
 * 源码「去注释 / 去日志」两个字符串感知的小工具 —— 「默认可见文案」类用例（ux-page-no-jargon 与其 v2）
 * 共用同一份实现，避免每个文件再抄一遍（check:test-duplication R1 判过 34 行逐字重复）。
 *
 * 两者的判据都是「字符串里的 `//` 不是注释」「模板字面量里的括号不算括号」，
 * 所以必须**字符串感知**，不能用正则一把抹掉：抹错了会把 `'https://…'` 的后半段当成注释，
 * 于是「文案里有没有禁用词」这条断言就永远绿着 —— 那比没有断言更坏。
 */

/** 去注释（字符串感知）：返回只剩代码与字符串的源码。 */
export const stripComments = (source) => {
  let out = ''
  let index = 0
  let quote = null
  while (index < source.length) {
    const ch = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += ch
      if (ch === '\\') {
        out += next ?? ''
        index += 2
        continue
      }
      if (ch === quote) quote = null
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    out += ch
    index += 1
  }
  return out
}

/** 剔除 `console.xxx( ... )` 整个调用（字符串感知的括号配对）。 */
export const stripConsoleCalls = (source) => {
  let out = ''
  let index = 0
  while (index < source.length) {
    const hit = /^console\.(warn|log|error|info|debug)\s*\(/.exec(source.slice(index))
    if (hit === null) {
      out += source[index]
      index += 1
      continue
    }
    index += hit[0].length
    let depth = 1
    let quote = null
    while (index < source.length && depth > 0) {
      const ch = source[index]
      if (quote !== null) {
        if (ch === '\\') index += 1
        else if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      index += 1
    }
  }
  return out
}
