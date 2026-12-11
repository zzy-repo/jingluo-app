// [layer: unit]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MESSAGE_TOKEN_USAGE_GRABBER_ID } from '../../packages/ui-native/src/testIDs.ts'
import { attachUsagePanelDrag, readWebTestGatewayOrigin, setWebAriaExpanded } from '../../apps/mobile/src/presentation/chat/chatWebHostAdapter.ts'

const setProperty = (t, target, name, value) => {
  const previous = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(target, name, previous)
    else Reflect.deleteProperty(target, name)
  })
}

test('browser adapter safely declines drag without DOM constructors', (t) => {
  setProperty(t, globalThis, 'HTMLElement', undefined)
  assert.equal(attachUsagePanelDrag({}, 'grabber', {}), undefined)
})

test('a React Native HTMLElement without browser methods is safe for all element operations', (t) => {
  class ReactNativeHTMLElement {
    getBoundingClientRect() { return { left: 0, top: 0, width: 32 } }
  }
  setProperty(t, globalThis, 'HTMLElement', ReactNativeHTMLElement)
  setProperty(t, globalThis, 'Element', ReactNativeHTMLElement)
  setProperty(t, globalThis, 'PointerEvent', Event)
  const ref = new ReactNativeHTMLElement()
  assert.doesNotThrow(() => setWebAriaExpanded(ref, false))
  assert.doesNotThrow(() => setWebAriaExpanded(null, false))
  assert.equal(attachUsagePanelDrag(ref, MESSAGE_TOKEN_USAGE_GRABBER_ID, {}), undefined)
})

test('aria-expanded is updated for a browser element on open and close', (t) => {
  class BrowserHTMLElement {
    attributes = new Map()

    setAttribute(name, value) { this.attributes.set(name, value) }
  }
  setProperty(t, globalThis, 'HTMLElement', BrowserHTMLElement)
  const button = new BrowserHTMLElement()
  setWebAriaExpanded(button, true)
  assert.equal(button.attributes.get('aria-expanded'), 'true')
  setWebAriaExpanded(button, false)
  assert.equal(button.attributes.get('aria-expanded'), 'false')
})

test('usage drag starts on the handle, tracks the primary pointer, and cleans up listeners', (t) => {
  const handleId = MESSAGE_TOKEN_USAGE_GRABBER_ID
  class Child extends EventTarget {
    constructor(onHandle) {
      super()
      this.onHandle = onHandle
    }

    closest(selector) {
      assert.equal(selector, `[data-testid="${handleId}"]`)
      return this.onHandle ? this : null
    }
  }
  class HostElement extends EventTarget {
    setPointerCapture(id) {
      assert.equal(id, 1)
      throw new DOMException('Pointer is no longer active', 'NotFoundError')
    }
  }
  setProperty(t, globalThis, 'HTMLElement', HostElement)
  setProperty(t, globalThis, 'Element', Child)
  setProperty(t, globalThis, 'PointerEvent', Event)

  const panel = new HostElement()
  const handle = new Child(true)
  const content = new Child(false)
  const calls = []
  const velocities = []
  let atTop = false
  const stop = attachUsagePanelDrag(panel, handleId, {
    isContentAtTop: () => atTop,
    onStart: () => { calls.push('start'); return true },
    onMove: (dy) => calls.push(dy),
    onEnd: (dy, velocity) => { calls.push(['end', dy]); velocities.push(velocity) },
  })
  const dispatch = (type, target, x, y, pointerId = 1, timeStamp = 0) => {
    const event = new Event(type)
    Object.defineProperties(event, { target: { value: target }, timeStamp: { value: timeStamp } })
    Object.assign(event, { isPrimary: pointerId === 1, button: 0, pointerId, clientX: x, clientY: y })
    panel.dispatchEvent(event)
  }
  const partialTarget = new Child(false)
  partialTarget.closest = undefined
  dispatch('pointerdown', partialTarget, 0, 0)
  dispatch('pointermove', panel, 0, 22)
  dispatch('pointerdown', content, 0, 0)
  dispatch('pointermove', panel, 0, 22)
  dispatch('pointerdown', handle, 20, 30)
  dispatch('pointermove', panel, 31, 36)
  dispatch('pointermove', panel, 22, 50, 2)
  assert.deepEqual(calls, [])
  dispatch('pointermove', panel, 22, 50)
  dispatch('pointerup', panel, 22, 110)
  dispatch('pointerdown', handle, 0, 0)
  dispatch('pointermove', panel, 0, 40)
  dispatch('lostpointercapture', panel, 0, 40)
  atTop = true
  dispatch('pointerdown', content, 0, 60)
  dispatch('pointermove', panel, 0, 30)
  dispatch('pointerup', panel, 0, 30)
  dispatch('pointerdown', content, 0, 0)
  dispatch('pointermove', panel, 0, 18, 1, 18)
  dispatch('pointermove', panel, 0, 22, 1, 22)
  dispatch('pointerup', panel, 0, 22, 1, 26)
  assert.equal(velocities.at(-1), 1)
  stop()
  dispatch('pointerdown', handle, 0, 0)
  dispatch('pointermove', panel, 0, 40)
  assert.deepEqual(calls, ['start', 20, ['end', 80], 'start', 40, ['end', null], 'start', 18, 22, ['end', 22]])
  Object.defineProperty(globalThis, 'PointerEvent', { configurable: true, value: undefined })
  assert.equal(attachUsagePanelDrag(panel, handleId, {}), undefined)
})

test('test gateway origin requires dev mode, opt-in, Web and explicit IPv4 loopback', (t) => {
  const oldFlag = process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY
  delete process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY
  t.after(() => {
    if (oldFlag === undefined) delete process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY
    else process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY = oldFlag
  })
  const location = { origin: 'http://127.0.0.1:8087' }
  setProperty(t, globalThis, 'location', location)
  setProperty(t, globalThis, '__DEV__', false)
  assert.equal(readWebTestGatewayOrigin('web'), undefined)
  Object.defineProperty(globalThis, '__DEV__', { configurable: true, value: true })
  assert.equal(readWebTestGatewayOrigin('web'), undefined)
  process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY = '1'
  assert.equal(readWebTestGatewayOrigin('android'), undefined)
  assert.equal(readWebTestGatewayOrigin('web'), location.origin)
  for (const origin of ['https://127.0.0.1:8087', 'http://localhost:8087', 'http://127.0.0.1:8087.evil.invalid']) {
    location.origin = origin
    assert.equal(readWebTestGatewayOrigin('web'), undefined)
  }
  Object.defineProperty(globalThis, 'location', { configurable: true, value: undefined })
  assert.equal(readWebTestGatewayOrigin('web'), undefined)
})
