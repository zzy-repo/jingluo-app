import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const contract = await loadTsModule('packages/contracts/src/limits.ts')
const services = await loadTsModule('src/services/limits.ts')
const compatibility = await loadTsModule('src/services/chat/history/importLimit.ts')

test('ZIP import cap has one contracts source and compatibility exports preserve 200 MiB', () => {
  assert.equal(contract.DEFAULT_MAX_IMPORT_BYTES, 200 * 1024 * 1024)
  assert.equal(services.DEFAULT_MAX_IMPORT_BYTES, contract.DEFAULT_MAX_IMPORT_BYTES)
  assert.equal(services.LIMITS.importMaxBytes, contract.DEFAULT_MAX_IMPORT_BYTES)
  assert.equal(compatibility.DEFAULT_MAX_IMPORT_BYTES, contract.DEFAULT_MAX_IMPORT_BYTES)
})

test('archive export shares the contracts cap instead of duplicating the 200 MiB literal', () => {
  const source = readFileSync('packages/infrastructure/src/archive/zipWriter.ts', 'utf8')
  assert.match(source, /import \{ DEFAULT_MAX_IMPORT_BYTES \} from ['"]@jingluo\/contracts\/limits['"]/)
  assert.match(source, /MAX_EXPORT_BYTES = DEFAULT_MAX_IMPORT_BYTES/)
  assert.doesNotMatch(source, /MAX_EXPORT_BYTES = 200 \* 1024 \* 1024/)
})

test('mobile data adapter imports limit from contracts, not root src', () => {
  const source = readFileSync('apps/mobile/src/presentation/settings/dataManagementAdapter.ts', 'utf8')
  assert.match(source, /@jingluo\/contracts\/limits/)
  assert.doesNotMatch(source, /from ['"][^'"]*src\/services\//)
})
