import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const source = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('#217 keeps operational exits, not persistent diagnostic banners', () => {
  const layout = source('apps/mobile/app/_layout.tsx')
  const chat = source('apps/mobile/src/presentation/chat/ChatWorkbench.tsx')
  assert.doesNotMatch(layout, /<StartupNotice\b|<SessionExpiredNotice\b/)
  assert.doesNotMatch(chat, /view\.assembly\.reason|recovery\.detail/)
  assert.match(layout, /<ForcedUpdateDialog\b/)
  assert.doesNotMatch(layout, /<RescueScreen\b/)
  assert.doesNotMatch(layout, /<ReadOnlyBanner\b/)
  assert.match(layout, /title:\s*translateUntrusted\('reauthPromptTitle'\)/)
  assert.match(layout, /\{\s*key:\s*'later',\s*text:\s*translateUntrusted\('cancel'\),\s*style:\s*'cancel'\s*\}/)
  assert.match(layout, /\{\s*key:\s*'login',\s*text:\s*translateUntrusted\('reauthPromptAction'\)\s*\}/)
  assert.match(layout, /if\s*\(action === 'login'\s*&&\s*!currentPathname\.current\.startsWith\('\/login'\)\)\s*router\.push\(loginHref\)/)
  assert.match(chat, /<StructuredErrorBanner\b/)
})

installTsResolve()
const diagnosticsModule = 'apps/mobile/src/shell/recentBugDiagnostics.ts'

test('#217 rejects every unrecognized value and never inspects raw payloads', async () => {
  const { createRecentBugDiagnostics } = await loadTsModule(diagnosticsModule)
  const diagnostics = createRecentBugDiagnostics(() => Date.UTC(2026, 11, 4, 13, 24, 59))
  assert.equal(diagnostics.text(), null)
  diagnostics.record('sk-FAKE chat-body https://fake.invalid/token C:/Private/user.db fake@invalid photo.jpg')
  diagnostics.record({ get code() { assert.fail('must never inspect raw payloads') } })
  diagnostics.record('constructor')
  assert.equal(diagnostics.text(), null)
  assert.equal(diagnostics.hasRecent(), false)
  diagnostics.record('startupUpdateCheckFailed')
  assert.equal(diagnostics.hasRecent(), true)
  assert.deepEqual(JSON.parse(diagnostics.text()), {
    schemaVersion: 1,
    events: [{ code: 'startupUpdateCheckFailed', utcMinute: '2026-12-04T13:24Z' }],
  })
})

test('#217 copies at most the latest 20 events and no events older than 24 hours', async () => {
  const { createRecentBugDiagnostics, RECENT_BUG_LIMIT } = await loadTsModule(diagnosticsModule)
  let now = 0
  const diagnostics = createRecentBugDiagnostics(() => now)
  diagnostics.record('accountSessionExpired')
  for (let i = 0; i < RECENT_BUG_LIMIT; i++) {
    now += 60_000
    diagnostics.record('chatModelSelectionReadFailed')
  }
  const { events } = JSON.parse(diagnostics.text())
  assert.equal(events.length, 20)
  assert.equal(events.at(0).code, 'chatModelSelectionReadFailed')
  assert.equal(events.at(0).utcMinute, '1970-01-01T00:01Z')
  now += 24 * 60 * 60 * 1000
  assert.deepEqual(JSON.parse(diagnostics.text()).events, [events.at(-1)])
  assert.equal(diagnostics.hasRecent(), true)
  now++
  assert.equal(diagnostics.text(), null)
  assert.equal(diagnostics.hasRecent(), false)
})

test('Help & Feedback submits sanitized diagnostics directly via POST /api/v1/feedback without manual copy prompts and pops unified send-success modal', () => {
  const sheet = source('apps/mobile/src/presentation/settings/FeedbackSheet.tsx')
  const panel = source('apps/mobile/src/presentation/settings/FeedbackReportPanel.tsx')
  const action = source('apps/mobile/src/presentation/settings/RecentBugDiagnosticsAction.tsx')

  assert.match(sheet, /title=\{isSuccessModal \? t\('feedback\.sendSuccessTitle'\) : t\('settingsRowHelpFeedback'\)\}/)
  assert.match(sheet, /SETTINGS_FEEDBACK_IDS\.successModal/)
  assert.match(sheet, /SETTINGS_FEEDBACK_IDS\.successConfirm/)
  assert.doesNotMatch(sheet, /<RecentBugDiagnosticsAction\b|copyToClipboard|copyBundle/)
  assert.doesNotMatch(panel, /copyBundle|handleCopyBundle|copyText/)
  assert.match(panel, /SETTINGS_FEEDBACK_IDS\.sendButton/)
  assert.match(action, /recentBugDiagnostics\.hasRecent\(\)/)
  assert.doesNotMatch(action, /submit|fetch|uploadLogs/)
})
