// [layer: unit | 依赖: 内存 FilePort / 会话仓 | 耗时: <5s]
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { makeScopeWorld, sessionOf } = await import('../helpers/data-protection-scope-world.mjs')
const { settleAllPending } = await loadTsModule('packages/core/src/data-protection/index.ts')

const makeWorld = () => makeScopeWorld({
  readPort: () => ({ listDeletedSessionIds: async () => new Set() }),
})

for (const [name, followUp] of [
  ['第二次 restore', (wiring, id) => wiring.restore.restore(id)],
  ['显式 recoverPending', (wiring) => wiring.recoverPending()],
  ['启动结算', () => settleAllPending().then(([result]) => result)],
]) {
  test(`${name} 等待正在 applying 的恢复提交`, async () => {
    const world = makeWorld()
    const original = sessionOf('shared', { text: '备份版本' })
    world.sessions.put(original)
    const id = await world.takePoint()
    world.sessions.put(sessionOf('shared', { text: '现场版本' }))

    const applying = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const saveSession = world.sessions.port.saveSession
    let firstWrite = true
    world.sessions.port.saveSession = async (session) => {
      await saveSession(session)
      if (firstWrite) {
        firstWrite = false
        applying.resolve()
        await resume.promise
      }
    }

    const first = world.wiring.restore.restore(id)
    await Promise.race([applying.promise, first.then((result) => {
      assert.fail(`首个恢复提前返回 ${JSON.stringify(result)}`)
    })])
    let completed = false
    const next = followUp(world.wiring, id).finally(() => { completed = true })
    let whileApplying
    try {
      await setImmediate()
      whileApplying = { completed, writes: [...world.sessions.saved] }
    } finally {
      resume.resolve()
    }
    const [firstResult, nextResult] = await Promise.all([first, next])

    assert.deepEqual(whileApplying, { completed: false, writes: ['shared'] }, '正在 applying 的会话不能被并发撤回')
    assert.equal(firstResult.ok, true, JSON.stringify(firstResult))
    assert.equal(nextResult.ok ?? nextResult.state, name === '第二次 restore' ? true : 'committed')
    assert.deepEqual(world.sessions.map.get('shared'), original)
  })
}

test('restore 抛出异常时释放队列，让已排队的恢复继续', async () => {
  const world = makeWorld()
  world.sessions.put(sessionOf('shared'))
  const id = await world.takePoint()
  const restoreFromSet = world.wiring.adapter.restoreFromSet
  world.wiring.adapter.restoreFromSet = async (...args) => {
    world.wiring.adapter.restoreFromSet = restoreFromSet
    throw new Error(`注入读取异常 ${args[0]}`)
  }

  const failed = world.wiring.restore.restore(id)
  const next = world.wiring.restore.restore(id)
  await assert.rejects(failed, /注入读取异常/)
  const result = await next
  assert.equal(result.ok, true, JSON.stringify(result))
})
