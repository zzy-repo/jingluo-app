import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { decodeLegacyUnits, createLegacyUnitWireStage } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbUnitDecoder.ts')
const { stageLegacyJson } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbJsonStage.ts')
const options = { maxFrameBytes: 512 * 1024, maxPartBytes: 360 * 1024, maxDecodedBytes: 550 * 1024 * 1024 }
const packet = (seq, ...units) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units })
const unit = (kind, data, part = 0, end = true) => ({ unit: kind, data: Buffer.from(data).toString('base64'), part, end })
const start = unit('database', '{}')

// Use an actual temporary file, not an in-memory concatenating sink.
test('500 MiB single binary is written and verified in bounded chunks', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jingluo-unit-'))
  try {
    const path = join(directory, 'blob')
    const desired = 524288000
    const chunk = Buffer.alloc(options.maxPartBytes, 0xed)
    const expected = createHash('sha256')
    const sequence = async function* () {
      yield packet(0, start, unit('blob-meta', JSON.stringify({ bytes: desired })))
      for (let offset = 0, part = 0; offset < desired; offset += chunk.length, part += 1) {
        const bytes = chunk.subarray(0, Math.min(chunk.length, desired - offset))
        expected.update(bytes)
        yield packet(part + 1, unit('blob', bytes, part, offset + bytes.length === desired))
      }
    }
    let output, largest = 0, completedBlob = false
    await decodeLegacyUnits(sequence(), {
      async begin(kind) { if (kind === 'blob') output = await open(path, 'wx') },
      async write(bytes) {
        largest = Math.max(largest, bytes.length)
        if (output) { const result = await output.write(bytes); assert.equal(result.bytesWritten, bytes.length) }
      },
      async finish() { if (output) { await output.close(); output = null; completedBlob = true } },
      async discard() { await output?.close(); await rm(path, { force: true }) },
    }, options)
    assert.equal(completedBlob, true)
    assert.equal(largest, options.maxPartBytes)
    assert.equal((await stat(path)).size, desired)
    const actual = createHash('sha256')
    for await (const bytes of createReadStream(path, { highWaterMark: 128 * 1024 })) actual.update(bytes)
    assert.equal(actual.digest('hex'), expected.digest('hex'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('direct native wire stage discards decoded units on seal digest mismatch', async () => {
  let finished = 0, discarded = 0
  const digest = createHash('sha256')
  const stage = createLegacyUnitWireStage({
    async begin() {}, async write() {}, async finish() { finished += 1 }, async discard() { discarded += 1 },
  }, { update: frame => digest.update(frame), finish: () => digest.digest('hex') }, options)
  const text = packet(0, start)
  const frames = (async function* () { yield { seq: 0, text } })()
  await assert.rejects(stageLegacyJson(frames, { frames: 1, bytes: Buffer.byteLength(text), digest: '0'.repeat(64) }, {
    frameBytes: options.maxFrameBytes, totalBytes: options.maxDecodedBytes, frameCount: 4096,
  }, stage), error => error.code === 'wire-digest' && /digest mismatch/u.test(error.cause.message))
  assert.equal(finished, 1)
  assert.equal(discarded, 1)
})

test('decoder rejects incomplete, reordered, noncanonical or interrupted unit streams', async () => {
  const meta = unit('blob-meta', '{}')
  for (const frames of [
    [packet(0, start, meta)],
    [packet(0, start, meta, unit('blob', 'x', 0, false))],
    [packet(0, start), packet(2, unit('setting', '{}'))],
    [packet(0, start, unit('blob', 'x'))],
    [packet(0, start, meta, { ...unit('blob', 'x'), data: 'eB==' })],
  ]) {
    let discarded = 0
    await assert.rejects(decodeLegacyUnits((async function* () { yield* frames })(), {
      async begin() {}, async write() {}, async finish() {}, async discard() { discarded += 1 },
    }, options))
    assert.equal(discarded, 1)
  }
  const controller = new AbortController()
  let discarded = false
  await assert.rejects(decodeLegacyUnits((async function* () { yield packet(0, start) })(), {
    async begin() {}, async write() { controller.abort() }, async finish() {}, async discard() { discarded = true },
  }, options, controller.signal))
  assert.equal(discarded, true)
})
