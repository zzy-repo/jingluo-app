import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createPrivateDirBackupAdapter, createFilePortRename } = await loadTsModule(
  'packages/infrastructure/src/backup/private-dir-adapter.ts',
)
const { createFakeFilePort } = await loadTsModule('packages/testing/src/fakes/file-port.ts')

const root = 'backups'
const input = { documents: [{ id: 'doc', body: 'synthetic backup' }] }
const makeAdapter = (files, time, rename = createFilePortRename(files)) =>
  createPrivateDirBackupAdapter({
    dir: root,
    files,
    rename,
    checksum: { sha256Hex: async (bytes) => createHash('sha256').update(bytes).digest('hex') },
    now: () => time,
  })

test('同仓的另一个备份清扫时保留尚未改名的临时文件', { timeout: 5000 }, async () => {
  const files = createFakeFilePort()
  const firstTime = 1_760_000_000_000
  const firstTmp = `${root}/b-${firstTime}.zip.tmp`
  const reachedRename = Promise.withResolvers()
  const resumeRename = Promise.withResolvers()
  const realRename = createFilePortRename(files)
  const first = makeAdapter(files, firstTime, {
    async rename(from, to) {
      if (from === firstTmp) {
        reachedRename.resolve()
        await resumeRename.promise
      }
      await realRename.rename(from, to)
    },
  })
  const second = makeAdapter(files, firstTime + 1)
  const pending = first.createBackupSet(input)
  await Promise.race([reachedRename.promise, pending.then((result) => assert.fail(JSON.stringify(result)))])
  let secondResult
  try {
    secondResult = await second.createBackupSet(input)
  } finally {
    resumeRename.resolve()
  }
  const firstResult = await pending
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult))
  assert.equal(secondResult.ok, true, JSON.stringify(secondResult))
  const listed = await second.listBackupSets({ verifyBytes: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 2)
})

test('同路径的备份等待已开始的异步删除完成再写入', { timeout: 5000 }, async () => {
  const backing = createFakeFilePort()
  const time = 1_760_000_000_000
  const tmp = `${root}/b-${time}.zip.tmp`
  await backing.writeBytes(tmp, Uint8Array.of(1))
  const reachedRemove = Promise.withResolvers()
  const resumeRemove = Promise.withResolvers()
  let wroteBeforeRemoval = false
  let removalFinished = false
  const files = {
    ...backing,
    async remove(path) {
      if (path === tmp) {
        reachedRemove.resolve()
        await resumeRemove.promise
      }
      await backing.remove(path)
      if (path === tmp) removalFinished = true
    },
    async writeBytes(path, bytes) {
      if (path === tmp && !removalFinished) wroteBeforeRemoval = true
      await backing.writeBytes(path, bytes)
    },
  }
  const sweeping = makeAdapter(files, time).sweepTemporaries()
  await reachedRemove.promise
  const backup = makeAdapter(files, time).createBackupSet(input)
  await new Promise((resolve) => setImmediate(resolve))
  resumeRemove.resolve()
  assert.equal(await sweeping, 1)
  const result = await backup
  assert.equal(wroteBeforeRemoval, false)
  assert.equal(result.ok, true, JSON.stringify(result))
})

test('改名失败留下的临时文件可由后续清扫回收，已提交备份仍可校验', async () => {
  const files = createFakeFilePort()
  const time = 1_760_000_000_000
  const healthy = makeAdapter(files, time)
  const committed = await healthy.createBackupSet(input)
  assert.equal(committed.ok, true, JSON.stringify(committed))
  const committedPaths = await files.list(root)
  const broken = makeAdapter(files, time + 1, {
    async rename() {
      throw new Error('injected rename failure')
    },
  })
  const failed = await broken.createBackupSet(input)
  assert.equal(failed.reason, 'write-failed')
  assert.equal(await files.exists(`${root}/b-${time + 1}.zip.tmp`), true)
  assert.equal(await healthy.sweepTemporaries(), 1)
  assert.deepEqual(await files.list(root), committedPaths)
  const listed = await healthy.listBackupSets({ verifyBytes: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 1)
})
