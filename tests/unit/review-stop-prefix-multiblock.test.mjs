import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { cancellation, planPorts } from '../helpers/responses-test-bits.mjs'

installTsResolve()
const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')

const textOf = (reply) => reply.blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')

test('stop prefix persists exact Unicode prefix across multiple text blocks and reasoning block', async () => {
  const cancel = cancellation()
  const saves = []
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Answer: ' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '🌊é' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'TAIL MUST NOT SURVIVE' } },
  ]
  let consumed = 0
  const transport = {
    stream: () => ({
      async *[Symbol.asyncIterator]() {
        for (const event of events) {
          consumed += 1
          yield event
          if (consumed === 8) cancel.fire('Answer: 🌊')
          if (cancel.cancelled) return
        }
      },
      settleTerminal: async () => {},
    }),
  }
  const plan = planSend({ session: null, text: 'question', files: [] }, planPorts())
  const ports = {
    store: { saveSession: async (session) => saves.push(session) },
    registry: { begin: () => true, end: () => {} },
    transport,
    newCancellation: () => cancel,
    plan: planPorts(),
    canContinue: () => false,
  }

  const result = await runRound(ports, plan)
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'stopped')
  assert.equal(textOf(result.value.reply), 'Answer: 🌊')
  assert.equal(textOf(saves.at(-1).messages.at(-1)), 'Answer: 🌊')
  assert.deepEqual(result.value.reply.blocks.filter((block) => block.type === 'text').map((block) => block.text).filter(Boolean), ['Answer: ', '🌊'])
  assert.equal(result.value.reply.blocks.some((block) => block.type === 'thinking' && block.thinking === 'private reasoning'), true)
  assert.equal(consumed, 8, 'stop must cease consuming SSE immediately after the visible prefix boundary')
})
