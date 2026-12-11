import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'
import { advanceStartupProgress as advance, completeStartupProgress, initialStartupProgress, startupProgressRatio } from '../../apps/mobile/src/bootstrap/startupProgress.ts'

test('determinate startup transfer requires valid counts from the current operation', () => {
  for (const [processed, total] of [[undefined, undefined], [3, undefined], [undefined, 7], [0, 0], [-1, 7], [8, 7], [NaN, 7], [3, Infinity]]) {
    assert.equal(startupProgressRatio(processed, total), undefined)
  }
  assert.equal(startupProgressRatio(0, 8), 0)
  assert.equal(startupProgressRatio(3, 8), 0.375)
  assert.equal(startupProgressRatio(8, 8), 1)
})

test('actual transfer moves within one stage; unknown stages hold their tick and never finish the bar', () => {
  const spool = advance(initialStartupProgress, { phase: 'spool', processedBytes: 5 })
  assert.equal(spool.active, true)
  assert.equal(advance(spool, { phase: 'spool', processedBytes: 10 }).position, spool.position)
  const partial = advance(spool, { phase: 'transfer', processedBytes: 4, totalBytes: 10 })
  assert.equal(partial.active, false)
  assert.ok(partial.position > spool.position)
  const invalid = advance(partial, { phase: 'transfer', processedBytes: 11, totalBytes: 10 })
  assert.equal(invalid.position, partial.position)
  assert.equal(invalid.active, true)
  const transferred = advance(invalid, { phase: 'transfer', processedBytes: 10, totalBytes: 10 })
  const readback = advance(transferred, { phase: 'readback' })
  assert.ok(partial.position < transferred.position && transferred.position < readback.position)
  assert.equal(readback.active, true)
  // Interrupted recovery can re-enter apply. The label follows actual work, not the historic high-water phase.
  const appliedAgain = advance(readback, { phase: 'applying' })
  assert.equal(appliedAgain.position, readback.position)
  assert.equal(appliedAgain.status.phase, 'applying')
  const verifying = advance(appliedAgain, { phase: 'verifying' })
  const preparing = advance(verifying, { phase: 'preparing' })
  assert.ok(readback.position < verifying.position && verifying.position < preparing.position && preparing.position < 1)
  assert.equal(preparing.active, true)
  assert.deepEqual(completeStartupProgress(), { status: { phase: 'ready' }, position: 1, active: false })
})

test('the same progress rail persists through transfer and verification without asserting a fake percentage', () => {
  const source = readFileSync(new URL('../../apps/mobile/src/presentation/rescue/StartupProgress.tsx', import.meta.url), 'utf8')
  const compiled = stripTypeScriptTypes(transformJsx(source.replace(/^import [^\r\n]+\r?\n/gm, '').replace('export const StartupProgress', 'const StartupProgress')).replace(/^.*\n/, ''))
  const jsx = (type, props) => ({ type, props })
  const scope = { __jsx: jsx, __jsxs: jsx, View: 'View', Text: 'Text', StyleSheet: { create: (styles) => styles }, startupProgressRatio }
  const render = new Function('scope', `with (scope) { ${compiled}; return StartupProgress }`)(scope)
  const snapshots = [
    initialStartupProgress,
    advance(initialStartupProgress, { phase: 'transfer', processedBytes: 1048576, totalBytes: 2097152 }),
    advance(initialStartupProgress, { phase: 'readback' }),
    advance(initialStartupProgress, { phase: 'verifying' }),
    advance(initialStartupProgress, { phase: 'preparing' }),
  ]
  for (const snapshot of snapshots) {
    const [rail, label] = render({ snapshot, reducedMotion: true }).props.children
    const [fill, activity] = rail.props.children
    assert.equal(rail.props.accessibilityRole, 'progressbar')
    assert.equal(rail.props.accessibilityValue, undefined)
    assert.equal(fill.props.style[1].width, `${snapshot.position * 100}%`)
    assert.equal(Boolean(activity), snapshot.active)
    if (activity) assert.equal(activity.props.reducedMotion, true)
    if (snapshot.status.phase === 'readback') assert.match(label.props.children, /正在核对已迁移的数据/)
    if (snapshot.status.phase === 'transfer') assert.match(label.props.children, /1\.0 MiB \/ 2\.0 MiB/)
  }
})

test('startup reports real staging, target migration, and receipt verification milestones', () => {
  const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
  assert.match(layout, /prepareOversizeLegacyStartup\([\s\S]+?\}, reportProgress\)/)
  assert.match(layout, /reportProgress\(\{ phase: 'migrating' \}\)\s+const migration = await migrateLegacySourceToMainOnNative/)
  assert.match(layout, /onTargetPhase: \(phase\) => reportProgress\(\{ phase \}\)/)
  assert.match(layout, /reportProgress\(\{ phase: 'verifying' \}\)[\s\S]+?commitVerifiedNativeMigrationReceipt/)
})
