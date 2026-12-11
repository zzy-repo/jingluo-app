// [layer: unit | dependencies: Node and git | duration: <1s]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writeBuildInfo } from '../../scripts/export-web.mjs'

test('Expo metadata identifies real checkout, dirty state and emitted index without environment leakage', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'expo-identity-'))
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init'); writeFileSync(path.join(root, '.gitignore'), 'dist/\n'); git('add', '.gitignore')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture')
    const output = path.join(root, 'dist'); mkdirSync(output)
    assert.throws(() => writeBuildInfo(root, output, 'standard'), /ENOENT/)
    writeFileSync(path.join(output, 'index.html'), '<html>real entry</html>')
    const clean = writeBuildInfo(root, output, 'standard', '2026-01-01T00:00:00.000Z')
    assert.equal(clean.commit, git('rev-parse', 'HEAD')); assert.equal(clean.dirty, false)
    assert.equal(clean.variant, 'standard'); assert.match(clean.indexSha256, /^[a-f0-9]{64}$/)
    writeFileSync(path.join(root, 'dirty.txt'), 'not published')
    const dirty = writeBuildInfo(root, output, 'internal')
    assert.equal(dirty.dirty, true); assert.equal(dirty.variant, 'internal')
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(output, 'build-info.json')))).sort(),
      ['schemaVersion', 'platform', 'bundler', 'variant', 'commit', 'dirty', 'builtAt', 'indexSha256'].sort())
    assert.throws(() => writeBuildInfo(root, output, 'unknown'), /Invalid build variant/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
