import { installTsResolve } from '../helpers/dom-env.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

installTsResolve()

// 打包期 DefinePlugin 常量，裸 Node 里没有
globalThis.__API_ORIGIN__ ??= 'https://api.deepseek.com'
globalThis.__INTERNAL_BUILD__ ??= false

// #287：以前这里 catch 到 strip-only 报错就 `t.skip()`，标准 runner（`pnpm test`）下这条用例一次断言都没跑过。
// runner（tests/helpers/runtime.mjs）现在统一给用例子进程带 --experimental-transform-types：加载失败就是失败。
test('model response parser handles object, JSON string, invalid JSON, and empty/status fixtures', async () => {
  const source = await import('../../src/services/api/client.ts')
  assert.deepEqual(source.pickModelIds({ data: [{ id: 'a' }, { name: 'b' }, { model: 'c' }] }), ['a', 'b', 'c'])
  assert.deepEqual(source.parseModelPayload('{"data":[{"id":"string-model"}]}'), ['string-model'])
  assert.deepEqual(source.parseModelPayload({ data: ['x', 'y'] }), ['x', 'y'])
  assert.deepEqual(source.parseModelPayload('{bad-json'), [])
  assert.deepEqual(source.parseModelPayload({ data: [] }), [])
  assert.deepEqual(source.parseModelPayload({ error: { message: 'unauthorized' } }), [])
})
