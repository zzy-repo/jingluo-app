/**
 * expo prebuild 兼容垫片（需 NODE_OPTIONS=--require 加载）：
 * 1) 修复 Windows + Node 22 下非 ASCII 路径 fs.cpSync / fs.promises.cp 静默失败；
 * 2) 接管 tinyglobby.globSync 含 `**` 的模式，避免 `*.@(java|kt)` 死循环。
 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')

function safeCopy(src, dest) {
  const st = fs.lstatSync(src)
  if (st.isDirectory()) {
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      safeCopy(path.join(src, entry.name), path.join(dest, entry.name))
    }
    return
  }
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src)
    try { fs.rmSync(dest, { force: true }) } catch {}
    fs.symlinkSync(target, dest)
    return
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
}

fs.cpSync = (src, dest) => safeCopy(src, dest)
fs.promises.cp = async (src, dest) => safeCopy(src, dest)

const MAGIC = /[*?]|@\(/

function segmentToRegexSource(segment) {
  let out = ''
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (ch === '@' && segment[i + 1] === '(') {
      let depth = 0
      let j = i + 1
      for (; j < segment.length; j += 1) {
        if (segment[j] === '(') depth += 1
        else if (segment[j] === ')' && --depth === 0) break
      }
      const alts = segment.slice(i + 2, j).split('|').map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      out += `(?:${alts.join('|')})`
      i = j
      continue
    }
    if (ch === '*') out += '[^/]*'
    else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return out
}

function segmentsToRegex(segments) {
  return segments
    .map((seg, idx) => {
      const last = idx === segments.length - 1
      if (seg === '**') return last ? '.*' : '(?:[^/]+/)*'
      return segmentToRegexSource(seg) + (last ? '' : '/')
    })
    .join('')
}

function globOne(pattern, options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd()
  const isAbs = path.isAbsolute(pattern)
  const absolute = isAbs || options.absolute === true
  const segments = (isAbs ? path.normalize(pattern) : path.join(cwd, pattern)).split(/[\\/]+/)
  const firstMagic = segments.findIndex((s) => MAGIC.test(s))
  const toOutput = (p) => (absolute ? p : path.relative(cwd, p)).split(path.sep).join('/')
  if (firstMagic === -1) {
    const literal = segments.join(path.sep)
    return fs.existsSync(literal) ? [toOutput(literal)] : []
  }
  const base = segments.slice(0, firstMagic).join(path.sep)
  if (!base || !fs.existsSync(base)) return []
  const regex = new RegExp(`^${segmentsToRegex(segments.slice(firstMagic))}$`)
  const onlyFiles = options.onlyFiles !== false
  const results = []
  const walk = (dir, relParts) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const childParts = relParts.concat(entry.name)
      const full = path.join(dir, entry.name)
      const rel = childParts.join('/')
      if (entry.isDirectory()) {
        if (!onlyFiles && regex.test(rel)) results.push(full)
        walk(full, childParts)
      } else if (regex.test(rel)) {
        results.push(full)
      }
    }
  }
  walk(base, [])
  return results.map(toOutput)
}

let patchNote = 'tinyglobby: 打补丁失败（未解析到模块）'
try {
  const { createRequire } = require('node:module')
  const configPluginsEntry = createRequire(path.join(process.cwd(), 'package.json')).resolve('@expo/config-plugins')
  const tg = createRequire(configPluginsEntry)('tinyglobby')
  if (tg && typeof tg.globSync === 'function' && !tg.__w14_06_patched) {
    const realGlobSync = tg.globSync
    const patched = (patterns, options) => {
      const list = Array.isArray(patterns) ? patterns : [patterns]
      if (!list.some((p) => p.includes('**'))) return realGlobSync(patterns, options)
      const results = []
      for (const p of list) results.push(...(p.includes('**') ? globOne(p, options) : realGlobSync(p, options)))
      return Array.from(new Set(results))
    }
    patched.__w14_06_patched = true
    tg.globSync = patched
    patchNote = 'tinyglobby: globSync 带 ** 的模式已由本文件接管'
  }
} catch (e) {
  patchNote = `tinyglobby: 打补丁失败 ${e && e.message}`
}

process.stderr.write(`[w14-06] prebuild-compat: cpSync=patched, ${patchNote}\n`)
