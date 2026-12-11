#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Only safe identity fields; never publish environment variables, paths or credentials.
export function writeBuildInfo(root, output, variant, builtAt = new Date().toISOString()) {
  if (!['standard', 'internal'].includes(variant)) throw new Error('Invalid build variant')
  const entry = readFileSync(path.join(output, 'index.html'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = git('rev-parse', 'HEAD')
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid checkout commit')
  const info = { schemaVersion: 1, platform: 'web', bundler: 'expo', variant, commit,
    dirty: git('status', '--porcelain', '--untracked-files=normal') !== '', builtAt,
    indexSha256: createHash('sha256').update(entry).digest('hex') }
  writeFileSync(path.join(output, 'build-info.json'), JSON.stringify(info, null, 2) + '\n')
  return info
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const output = path.resolve(root, process.argv[2] || 'dist-standard')
  const variant = process.env.INTERNAL_BUILD === '1' ? 'internal' : 'standard'
  const result = spawnSync('pnpm', ['--filter', '@jingluo/mobile', 'exec', 'expo', 'export', '--platform', 'web',
    '--output-dir', output], { cwd: root, stdio: 'inherit', env: process.env })
  if (result.status !== 0) process.exit(result.status ?? 1)
  console.log(JSON.stringify(writeBuildInfo(root, output, variant)))
}
