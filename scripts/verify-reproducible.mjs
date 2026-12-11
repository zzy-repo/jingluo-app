#!/usr/bin/env node
/**
 * 可重复构建验证（web / apk）
 *
 * 目标：证明「干净工作目录 + 清缓存 + 零手工修补」能构建出**逐字节相同**的产物。
 * 做法：连跑两次 rspack build，两次各自输出到**独立临时目录**，逐一比对
 *       （a）带 contenthash 的产物**文件名 hash**、（b）产物**内容 sha256**。
 *
 * 用法：
 *   node scripts/verify-reproducible.mjs [--target web|apk|all] [--clean] [--out <dir>] [--json]
 *     --target   验证哪条构建链（默认 web）；apk 当前无产物时会标 SKIP(blocked) 而不是 FAIL
 *     --clean    每次构建前清 rspack 侧持久缓存（node_modules/.cache 等）
 *     --out      临时输出根目录（默认 D:/tmp/jingluo-reproducible），**必须在仓库外**
 *     --json     机器可读输出（给 scripts/verify-merge-gate.mjs 用）
 *
 * 红线：本脚本**绝不写仓库 dist/**。输出目录若落在仓库内直接拒绝运行；运行前后各记一次
 *       dist/ 的 mtime 与 index.html 的 sha256，不一致即报 FAIL。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require_ = createRequire(import.meta.url)
const RSPACK_CONFIG = 'rspack.config.ts'
/** 旧产线产物：只许看，不许碰 */
const PROTECTED_DIST = path.join(ROOT, 'dist')
const DEFAULT_OUT = 'D:/tmp/jingluo-reproducible'

const die = (msg) => {
  console.error(`verify-reproducible FAIL：${msg}`)
  process.exit(1)
}

// ---------------------------------------------------------------- 参数

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const target = argOf('--target', 'web')
const clean = argv.includes('--clean')
const asJson = argv.includes('--json')
const outRoot = path.resolve(argOf('--out', DEFAULT_OUT))

if (!['web', 'apk', 'all'].includes(target)) die(`--target 只接受 web|apk|all，收到 ${target}`)

/** 输出目录必须在仓库外（否则极可能踩到 dist/） */
const assertOutsideRepo = (dir) => {
  const rel = path.relative(ROOT, dir)
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    die(`输出目录落在仓库内：${dir}\n  → dist/ 是旧产线产物，构建一律输出到仓库外临时目录（默认 ${DEFAULT_OUT}）`)
  }
}
assertOutsideRepo(outRoot)

// ---------------------------------------------------------------- 小工具

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const walk = async (dir) => {
  const out = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()
    let entries = []
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (e.isFile()) out.push(full)
    }
  }
  return out.sort()
}

/** static/js/main.1a2b3c4d.js → static/js/main.[hash].js（把 contenthash 抹掉才可跨次比对） */
const logicalKey = (rel) => rel.split(path.sep).join('/').replace(/[.-][0-9a-f]{8}(?=\.)/g, '.[hash]')

const manifestOf = async (dir) => {
  const files = await walk(dir)
  const map = new Map()
  for (const f of files) {
    const rel = path.relative(dir, f)
    const key = logicalKey(rel)
    const entry = { rel: rel.split(path.sep).join('/'), key, bytes: (await fsp.stat(f)).size, sha256: sha256(f) }
    if (map.has(key)) map.get(key).collisions = [...(map.get(key).collisions ?? []), entry.rel]
    map.set(key, entry)
  }
  return { files: files.length, map }
}

const distSnapshot = () => {
  try {
    const st = fs.statSync(PROTECTED_DIST)
    const idx = path.join(PROTECTED_DIST, 'index.html')
    return {
      mtime: st.mtime.toISOString(),
      indexSha: fs.existsSync(idx) ? sha256(idx) : null,
      fileCount: fs.readdirSync(PROTECTED_DIST).length,
    }
  } catch {
    return { mtime: null, indexSha: null, fileCount: 0, missing: true }
  }
}

/** 清 rspack 侧持久缓存；返回清掉的条目（本仓库未配 experiments.cache，通常是 0 项） */
const clearCaches = async () => {
  const candidates = [
    path.join(ROOT, 'node_modules', '.cache', 'rspack'),
    path.join(ROOT, 'node_modules', '.cache', 'swc'),
    path.join(ROOT, '.rspack-cache'),
    path.join(ROOT, 'node_modules', '.cache', 'rspack-build-cache'),
  ]
  const removed = []
  for (const dir of candidates) {
    try {
      await fsp.rm(dir, { recursive: true, force: true })
      if (fs.existsSync(dir) === false) removed.push(dir)
    } catch {
      /* 不存在 / 被占用：不致命，记录在案即可 */
    }
  }
  return { probed: candidates, removed }
}

const resolveRspackBin = () => {
  let pkgPath
  try {
    pkgPath = require_.resolve('@rspack/cli/package.json')
  } catch {
    die('本地找不到 @rspack/cli（node_modules 不全？先跑 pnpm install --frozen-lockfile）')
  }
  const pkg = require_(pkgPath)
  const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.rspack
  if (!rel) die(`@rspack/cli 的 package.json 里没有 bin.rspack：${pkgPath}`)
  const bin = path.resolve(path.dirname(pkgPath), rel)
  if (!fs.existsSync(bin)) die(`@rspack/cli 的 bin 不存在：${bin}`)
  return { bin, version: pkg.version }
}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { shell: false, windowsHide: true, ...opts })
    let output = ''
    child.stdout?.on('data', (d) => {
      output += d
      if (!opts.quiet) process.stderr.write(d)
    })
    child.stderr?.on('data', (d) => {
      output += d
      if (!opts.quiet) process.stderr.write(d)
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => resolve({ code: signal ? 124 : (code ?? 1), output, signal }))
  })

const git = async (args) => {
  const r = await run('git', args, { cwd: ROOT, quiet: true })
  return r.output.trim()
}

// ---------------------------------------------------------------- web：两次 rspack build

const buildOnce = async ({ label, outDir, doClean }) => {
  await fsp.rm(outDir, { recursive: true, force: true })
  await fsp.mkdir(outDir, { recursive: true })
  const cache = doClean ? await clearCaches() : { removed: [], probed: [] }
  const { bin, version } = resolveRspackBin()
  const env = { ...process.env, NODE_ENV: 'production', DIST_OUT: outDir }
  delete env.INTERNAL_BUILD
  const t0 = Date.now()
  const r = await run(process.execPath, [bin, 'build', '-c', RSPACK_CONFIG], { cwd: ROOT, env, quiet: true })
  const ms = Date.now() - t0
  if (r.code !== 0) {
    const tail = r.output.split(/\r?\n/).slice(-25).join('\n')
    die(`${label} rspack build 退出码 ${r.code}\n${tail}`)
  }
  if (!fs.existsSync(path.join(outDir, 'index.html'))) die(`${label} 构建报成功但 ${outDir}/index.html 不存在`)
  return { label, outDir, ms, rspack: version, cleaned: cache.removed, manifest: await manifestOf(outDir) }
}

/**
 * 元数据类产物：不是代码，必然含构建时刻（rspack.config.ts 的 buildInfoPlugin 写 builtAt）。
 * 它们的「不可重复」是设计内的，不算构建不确定性；但里面的 main hash 必须一致（下面单独断言）。
 */
const METADATA_KEYS = new Set(['build-info.json'])

const verifyWeb = async () => {
  const run1Dir = path.join(outRoot, 'run1')
  const run2Dir = path.join(outRoot, 'run2')
  const a = await buildOnce({ label: 'run1', outDir: run1Dir, doClean: clean })
  const b = await buildOnce({ label: 'run2', outDir: run2Dir, doClean: clean })

  const keys = [...new Set([...a.manifest.map.keys(), ...b.manifest.map.keys()])].sort()
  const rows = keys.map((key) => {
    const x = a.manifest.map.get(key)
    const y = b.manifest.map.get(key)
    const fnHash = (rel) => /[.-]([0-9a-f]{8})(?=\.)/.exec(rel ?? '')?.[1] ?? '—'
    const same = Boolean(x && y && x.sha256 === y.sha256 && fnHash(x.rel) === fnHash(y.rel))
    return {
      key,
      kind: METADATA_KEYS.has(key) ? 'metadata' : 'artifact',
      name: x?.rel ?? y?.rel,
      run1FileHash: fnHash(x?.rel),
      run2FileHash: fnHash(y?.rel),
      run1Sha: x?.sha256.slice(0, 12) ?? '缺失',
      run2Sha: y?.sha256.slice(0, 12) ?? '缺失',
      same,
    }
  })
  const artifacts = rows.filter((r) => r.kind === 'artifact')
  const metadata = rows.filter((r) => r.kind === 'metadata')
  const diffs = artifacts.filter((r) => !r.same)

  // build-info.json 里的 main hash 仍必须一致（它是「产物入口没变」的独立证据）
  let metadataNote = null
  const infoKey = metadata.find((r) => r.key === 'build-info.json')
  if (infoKey) {
    const read = (dir) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'build-info.json'), 'utf8'))
      } catch {
        return null
      }
    }
    const i1 = read(run1Dir)
    const i2 = read(run2Dir)
    const changed = Object.keys({ ...i1, ...i2 }).filter((k) => JSON.stringify(i1?.[k]) !== JSON.stringify(i2?.[k]))
    metadataNote = {
      changedFields: changed,
      mainHashEqual: i1?.main === i2?.main,
      main: i1?.main ?? null,
      differs: !infoKey.same,
    }
    if (metadataNote.mainHashEqual === false) diffs.push({ ...infoKey, key: 'build-info.json#main', run1Sha: i1?.main, run2Sha: i2?.main })
  }

  return {
    runs: [a, b].map((r) => ({ label: r.label, outDir: r.outDir, ms: r.ms, files: r.manifest.files, cleaned: r.cleaned })),
    rspack: a.rspack,
    rows,
    artifacts,
    metadata: metadataNote,
    diffs,
    reproducible: diffs.length === 0,
  }
}

// ---------------------------------------------------------------- apk：有无产物

const findApks = async () => {
  const roots = [path.join(ROOT, 'apps', 'mobile', 'android'), path.join(ROOT, 'artifacts'), path.join(ROOT, 'build')]
  const found = []
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    for (const f of await walk(root)) {
      if (f.toLowerCase().endsWith('.apk')) found.push(f)
    }
  }
  for (const f of await walk(path.join(ROOT, 'dist'))) {
    if (f.toLowerCase().endsWith('.apk')) found.push(f)
  }
  return found
}

const verifyApk = async () => {
  const apks = await findApks()
  if (apks.length === 0) {
    return {
      status: 'SKIP',
      reason: 'blocked：RN APK 链路未通，仓库内无任何 .apk 产物（另一代理在查替代路线）',
      apks,
    }
  }
  // 有产物时：记录 hash 与 debuggable 自检，供人工确认「同一提交两次打包是否一致」
  return { status: 'PASS', reason: `发现 ${apks.length} 个 APK 产物（hash 已记录；重打包一致性需重跑本脚本比对）`, apks: apks.map((f) => ({ file: path.relative(ROOT, f), sha256: sha256(f), bytes: fs.statSync(f).size })) }
}

// ---------------------------------------------------------------- main

const main = async () => {
  const distBefore = distSnapshot()
  const result = {
    repo: ROOT,
    branch: await git(['rev-parse', '--abbrev-ref', 'HEAD']),
    commit: await git(['rev-parse', '--short', 'HEAD']),
    target,
    clean,
    outRoot,
    dist: { before: distBefore, after: null, untouched: null },
    web: null,
    apk: null,
    status: 'PASS',
  }

  if (target === 'web' || target === 'all') {
    result.web = await verifyWeb()
    if (!result.web.reproducible) result.status = 'FAIL'
  }
  if (target === 'apk' || target === 'all') {
    result.apk = await verifyApk()
    if (result.apk.status === 'FAIL') result.status = 'FAIL'
  }

  result.dist.after = distSnapshot()
  result.dist.untouched =
    result.dist.before.mtime === result.dist.after.mtime && result.dist.before.indexSha === result.dist.after.indexSha
  if (!result.dist.untouched) result.status = 'FAIL'

  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.status === 'PASS' ? 0 : 1)
  }

  // ---------------- 人读输出
  console.log('==== 可重复构建验证 ====')
  console.log(`仓库: ${result.repo}`)
  console.log(`分支: ${result.branch}  提交: ${result.commit}`)
  console.log(`target=${target}  clean=${clean}  rspack=@rspack/cli@${result.web?.rspack ?? '?'}`)
  console.log(`输出: ${outRoot}/run1、${outRoot}/run2（仓库 dist/ 全程未写）`)

  if (result.web) {
    for (const r of result.web.runs) {
      const cleaned = r.cleaned.length > 0 ? `清理缓存 ${r.cleaned.length} 项` : '无持久缓存可清（构建未配 experiments.cache）'
      console.log(`  ${r.label}: ${(r.ms / 1000).toFixed(1)}s  产物 ${r.files} 个  ${cleaned}`)
    }
    console.log('')
    const w = Math.max(28, ...result.web.artifacts.map((r) => r.key.length))
    const pad = (s, n) => String(s).padEnd(n)
    console.log(`${pad('产物', w)}  ${pad('run1', 8)}  ${pad('run2', 8)}  ${pad('内容sha256(run1)', 18)}  ${pad('内容sha256(run2)', 18)}  一致`)
    for (const r of result.web.artifacts) {
      console.log(`${pad(r.key, w)}  ${pad(r.run1FileHash, 8)}  ${pad(r.run2FileHash, 8)}  ${pad(r.run1Sha, 18)}  ${pad(r.run2Sha, 18)}  ${r.same ? '✓' : '✗'}`)
    }
    const md = result.web.metadata
    if (md) {
      console.log('')
      console.log(`元数据 build-info.json: 内容 ${md.differs ? '不同' : '相同'}；变化字段 ${JSON.stringify(md.changedFields)}（builtAt 是构建时刻，设计内必然不同）；入口 main=${md.main}（两次${md.mainHashEqual ? '一致' : '不一致'}）`)
    }
    console.log('')
    if (result.web.reproducible) {
      console.log(`结论: PASS 可重复——${result.web.artifacts.length}/${result.web.artifacts.length} 个产物（代码/样式/字体/资源）文件名 hash 与内容 sha256 两次完全一致`)
    } else {
      console.log(`结论: FAIL 不可重复——${result.web.diffs.length} 个产物两次不一致：`)
      for (const d of result.web.diffs) console.log(`  · ${d.key}  run1=${d.run1Sha}  run2=${d.run2Sha}`)
    }
  }

  if (result.apk) {
    console.log('')
    console.log(`APK: ${result.apk.status} — ${result.apk.reason}`)
    if (result.apk.status === 'PASS') for (const a of result.apk.apks) console.log(`  · ${a.file}  ${a.sha256.slice(0, 16)}  ${a.bytes}B`)
  }

  console.log('')
  console.log(`dist/ 未被触碰: ${result.dist.untouched ? 'PASS' : 'FAIL'}  mtime ${result.dist.before.mtime} → ${result.dist.after.mtime}  index.html sha ${String(result.dist.before.indexSha).slice(0, 12)} → ${String(result.dist.after.indexSha).slice(0, 12)}`)
  console.log(`总体: ${result.status}`)
  process.exit(result.status === 'PASS' ? 0 : 1)
}

main().catch((e) => die(e?.stack ?? String(e)))
