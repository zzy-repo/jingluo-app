// [layer: unit | 依赖: node:test | 耗时: <2s]
//
// 验证帮助与反馈（FeedbackSheet / feedbackDraftViewModel）及启动期故障诊断捕获：
//   1. runBootStage / tagBootStageError 在装配失败时保留具体故障码与 subStage，且不覆盖 BootDatabaseRefusedError；
//   2. startupFeedbackDiagnostics 仅持久化白名单 subStage 与故障码，任意未登记文本仍回退 unknown；
//   3. extractRecentBugCode 与 buildSanitizedFeedbackPreview 不被 chatAssemblyUnavailable 掩盖真实启动码，
//      且完整汇总 bootFailure / lastFailure / startupHistory / recentEvents 并通过 redact 脱敏。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const { runBootStage, tagBootStageError, errorSubStageOf } = await loadTsModule(
  'apps/mobile/src/shell/startupStageError.ts',
)
const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const { createStartupFeedbackDiagnostics } = await loadTsModule(
  'apps/mobile/src/shell/startupFeedbackDiagnostics.ts',
)
const { redact } = await loadTsModule('apps/mobile/src/shell/logging.ts')
const { buildSanitizedFeedbackPreview } = await loadTsModule(
  'apps/mobile/src/presentation/settings/feedbackDraftViewModel.ts',
)
const { scanMisleadingClaims } = await loadTsModule(
  'apps/mobile/src/presentation/chat/compactionCopy.ts',
)

test('runBootStage 与 runStartupSequence 保留具体装配故障码与 subStage', async () => {
  const result = await runStartupSequence({
    load: async () => {
      await runBootStage('backup-crypto-probe-failed', 'backup-crypto-probe', async () => {
        throw new Error('keystore cipher unavailable')
      })
      throw new Error('unreachable')
    },
  })

  assert.equal(result.state.kind, 'blocked')
  assert.equal(result.state.code, 'backup-crypto-probe-failed')
  assert.equal(result.state.subStage, 'backup-crypto-probe')

  const refused = Object.assign(new Error('refused'), {
    name: 'BootDatabaseRefusedError',
    code: 'target-corrupt-need-reset',
  })
  const taggedRefused = tagBootStageError(refused, 'sqlite-open-failed', 'sqlite-open')
  assert.equal((taggedRefused).code, 'target-corrupt-need-reset')
  assert.equal(errorSubStageOf(taggedRefused), 'sqlite-open')
})

test('startupFeedbackDiagnostics 白名单记录 subStage 与新增装配码并过滤自由文本', async () => {
  const diagnostics = createStartupFeedbackDiagnostics(() => Date.UTC(2026, 11, 12, 13, 16))
  const store = new Map()
  await diagnostics.attach({
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => {
      store.set(k, v)
    },
    remove: async (k) => {
      store.delete(k)
    },
  })

  await diagnostics.record({
    outcome: 'blocked',
    retry: false,
    isolated: false,
    stage: 'assemble',
    subStage: 'isolated-merge',
    failureCode: 'isolated-merge-failed',
    buildVersion: '2.0.3',
    buildNumber: '55',
  })
  await diagnostics.record({
    outcome: 'blocked',
    retry: true,
    isolated: false,
    stage: 'assemble',
    subStage: 'raw-untrusted-stage /Users/alice/secret',
    failureCode: 'arbitrary error with C:/secret',
  })

  const entries = diagnostics.entries()
  assert.equal(entries.length, 2)
  assert.equal(entries[0].failureCode, 'isolated-merge-failed')
  assert.equal(entries[0].subStage, 'isolated-merge')
  assert.equal(entries[0].buildVersion, '2.0.3')
  assert.equal(entries[1].failureCode, 'unknown')
  assert.equal(entries[1].subStage, undefined)
})

test('buildSanitizedFeedbackPreview 不被 chatAssemblyUnavailable 掩盖真实启动失败且完成脱敏', () => {
  const recentBugText = JSON.stringify({
    schemaVersion: 1,
    events: [
      { code: 'chatAssemblyUnavailable', utcMinute: '2026-12-12T13:16Z' },
      { code: 'startupUpdateCheckFailed', utcMinute: '2026-12-12T13:16Z' },
    ],
    startup: [
      {
        outcome: 'blocked',
        retry: false,
        isolated: false,
        stage: 'assemble',
        subStage: 'backup-crypto-probe',
        failureCode: 'backup-crypto-probe-failed',
        buildVersion: '2.0.3',
        buildNumber: '55',
        utcMinute: '2026-12-12T13:16Z',
      },
    ],
  })

  const preview = buildSanitizedFeedbackPreview({
    appVersion: '2.0.3',
    platform: 'android',
    bootSummary: {
      outcome: 'blocked',
      code: 'backup-crypto-probe-failed',
      subStage: 'backup-crypto-probe',
      reason: 'Keystore failed Bearer topsecret-bearer-token and sk-live-1234567890abcdef',
      steps: ['assemble'],
    },
    capabilityStatus: 'shell=unavailable (read-only)',
    recentBugText,
    lastFailure: {
      category: 'app_launch',
      code: 'backup-crypto-probe-failed',
      requestId: 'req-boot-check-99',
      msg: 'probe error with sk-proj-9876543210fedcba',
    },
    recentEvents: [
      {
        kind: 'error',
        level: 'error',
        code: 'backup-crypto-probe-failed',
        detail: 'subStage=backup-crypto-probe;token=Bearer secret999',
      },
    ],
    redactText: redact,
  })

  assert.equal(preview.recentErrorCode, 'backup-crypto-probe-failed')
  assert.equal(preview.requestId, 'req-boot-check-99')
  assert.ok(preview.bootStatus.includes('code=backup-crypto-probe-failed'))
  assert.ok(preview.bootStatus.includes('subStage=backup-crypto-probe'))
  assert.ok(preview.bootReason && !preview.bootReason.includes('topsecret-bearer-token'))
  assert.ok(!preview.serializedBundle.includes('sk-live-1234567890abcdef'))
  assert.ok(!preview.serializedBundle.includes('sk-proj-9876543210fedcba'))
  assert.ok(!preview.serializedBundle.includes('topsecret-bearer-token'))

  const parsed = JSON.parse(preview.serializedBundle)
  assert.equal(parsed.bootSubStage, 'backup-crypto-probe')
  assert.ok(Array.isArray(parsed.startupHistory) && parsed.startupHistory.length === 1)
  assert.ok(Array.isArray(parsed.recentEvents) && parsed.recentEvents.length === 1)

  const linesJoined = preview.diagnosticLines.join('\n')
  assert.ok(linesJoined.includes('启动失败摘要：'))
  assert.ok(linesJoined.includes('最近故障记录：'))
  assert.ok(linesJoined.includes('启动历史：'))
  assert.ok(linesJoined.includes('最近异常轨迹：'))

  const findings = scanMisleadingClaims(linesJoined)
  assert.equal(findings.length, 0)

  const vmSourceWithoutComments = readFileSync(
    new URL('../../apps/mobile/src/presentation/settings/feedbackDraftViewModel.ts', import.meta.url),
    'utf8',
  )
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
  assert.equal(
    /\bfrom\s+['"](react-native|expo[^'"]*)['"]|\bPlatform\.OS\b|\bDate\.now\b|\bMath\.random\b|\bwindow\b|\bfetch\s*\(/.test(
      vmSourceWithoutComments,
    ),
    false,
  )
})

test('file-objects-migration 内部错误码不再折成 unknown，且未装配认证不再伪装服务端不识别', async () => {
  const { classifyAuthError } = await loadTsModule('apps/mobile/src/presentation/accounts/authErrors.ts')
  const { FileObjectsMigrationError } = await loadTsModule(
    'packages/infrastructure/src/storage/sqlite/migrateFileObjects.ts',
  )

  const migErr = new FileObjectsMigrationError('protection-unavailable', 'checkpoint failed')
  const taggedMig = tagBootStageError(migErr, 'file-objects-migration-failed', 'file-objects-migration')
  assert.equal(taggedMig.code, 'protection-unavailable')
  assert.equal(errorSubStageOf(taggedMig), 'file-objects-migration')

  const wireErr = Object.assign(new Error('wire-assembly: assembly-unavailable: test'), {
    name: 'WireAssemblyError',
    reason: 'assembly-unavailable',
  })
  const taggedWire = tagBootStageError(wireErr, 'file-objects-migration-failed', 'file-objects-migration')
  assert.equal(taggedWire.code, 'assembly-unavailable')

  const fpErr = Object.assign(new Error('disk full'), {
    name: 'FilePortError',
    kind: 'unavailable',
  })
  const taggedFp = tagBootStageError(fpErr, 'file-objects-migration-failed', 'file-objects-migration')
  assert.equal(taggedFp.code, 'file-port-unavailable')

  const diagnostics = createStartupFeedbackDiagnostics(() => Date.UTC(2026, 11, 12, 14, 7))
  for (const code of ['protection-unavailable', 'assembly-unavailable', 'file-port-unavailable']) {
    await diagnostics.record({
      outcome: 'blocked',
      retry: false,
      isolated: false,
      stage: 'assemble',
      subStage: 'file-objects-migration',
      failureCode: code,
      buildVersion: '2.0.3',
      buildNumber: '55',
    })
  }
  const recordedCodes = diagnostics.entries().map((entry) => entry.failureCode)
  assert.deepEqual(recordedCodes, ['protection-unavailable', 'assembly-unavailable', 'file-port-unavailable'])

  const settingsSource = readFileSync(
    new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url),
    'utf8',
  )
  assert.equal(/\{\s*kind:\s*'badResponse',\s*message:\s*'unsupported'\s*\}/.test(settingsSource), false)
  assert.equal(classifyAuthError({ kind: 'badResponse', i18nKey: 'auth.error.unsupported' }), 'unsupported')
})
