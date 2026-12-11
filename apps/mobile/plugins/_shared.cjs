'use strict'
const fs = require('node:fs')
const path = require('node:path')

const ROOT_MARKERS = ['config/appIdentity.json', 'package.json']

/** 从 startDir 向上查找同时包含 ROOT_MARKERS 的仓库根目录（找不到则抛错）。 */
function findRepoRoot(startDir = process.cwd(), maxWalkUp = 8) {
  let cur = startDir
  for (let i = 0; i <= maxWalkUp; i += 1) {
    if (ROOT_MARKERS.every((m) => fs.existsSync(path.join(cur, m)))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  throw new Error(`找不到仓库根（需同时含 ${ROOT_MARKERS.join(' + ')}），cwd=${startDir}`)
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 幂等注入/替换哨兵块：存在起止标记则整块替换；缺一则按需抛错；否则按 anchor 插入或追加到末尾。 */
function upsertSentinelBlock(contents, { begin, end, body, indent = '', anchor = null, incompleteError = null }) {
  const block = `${indent}${begin}\n${body}\n${indent}${end}`
  const re = new RegExp(`^[ \\t]*${escapeRe(begin)}[\\s\\S]*?^[ \\t]*${escapeRe(end)}[ \\t]*`, 'm')
  if (re.test(contents)) return contents.replace(re, () => block)
  if (incompleteError && (contents.includes(begin) || contents.includes(end))) {
    throw new Error(incompleteError)
  }
  if (anchor) {
    if (!anchor.test(contents)) return null
    return contents.replace(anchor, (head) => `${head}\n${block}`)
  }
  return `${contents.trimEnd()}\n\n${block}\n`
}

/** 幂等追加：内容已包含 sentinel 则原样返回。 */
const appendIfMissing = (contents, sentinel, block, sep = '') =>
  contents.includes(sentinel) ? contents : `${contents}${sep}${block}`

module.exports = { findRepoRoot, upsertSentinelBlock, appendIfMissing }
