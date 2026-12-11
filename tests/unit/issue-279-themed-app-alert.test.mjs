// [layer: unit | Node, no native host]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const alert = read('apps/mobile/src/shell/appAlert.tsx')
const body = alert.replace(/^import .*\n/gm, '').replace(/^export /gm, '')
const compiled = stripTypeScriptTypes(transformJsx(body).replace(/^.*\n/, ''))
const load = new Function('scope', `with (scope) { ${compiled}; return { AppAlertHost, peekAppAlert, showAlert } }`)

function makeAlertHost() {
  return load({
    __jsx: (type, props) => ({ type, props }),
    AppText: 'AppText',
    Button: 'Button',
    Modal: 'Modal',
    View: 'View',
    StyleSheet: { create: (styles) => styles },
    testId: (...parts) => parts.join('.'),
    itemTestId: (...parts) => parts.join('.'),
    useTokens: () => ({ motion: { drawerMs: 240 }, space: { sm: 8, roomy: 20 } }),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    isDomHost: () => false,
    Alert: { alert: () => assert.fail('Native confirmation called the system alert') },
  })
}

const buttons = (modal) => modal.props.children[1].props.children

test('#279 native requests use the shared modal and settle in queue order', async () => {
  const { AppAlertHost, peekAppAlert, showAlert } = makeAlertHost()
  const logout = showAlert({ title: 'Log out', buttons: [
    { key: 'cancel', text: 'Cancel', style: 'cancel' },
    { key: 'logout', text: 'Log out', style: 'destructive' },
  ] })
  const confirm = showAlert({ title: 'Continue', buttons: [{ key: 'ok', text: 'Continue' }] })

  const top = AppAlertHost()
  assert.equal(top.type, 'Modal')
  assert.equal(top.props.title, 'Log out')
  assert.equal(top.props.dismissible, true)
  assert.equal(buttons(top)[1].props.variant, 'danger')
  top.props.onRequestClose()
  assert.equal(await logout, 'cancel')

  buttons(top)[1].props.onPress()
  const next = AppAlertHost()
  assert.equal(next.props.title, 'Continue')
  assert.equal(next.props.dismissible, false)
  next.props.onRequestClose()
  assert.equal(peekAppAlert().options.title, 'Continue')
  buttons(next)[0].props.onPress()
  assert.equal(await confirm, 'ok')
  assert.equal(peekAppAlert(), null)
})

test('#279 only the destructive button confirms logout', async () => {
  const { AppAlertHost, peekAppAlert, showAlert } = makeAlertHost()
  const logout = showAlert({ title: 'Log out', buttons: [
    { key: 'cancel', text: 'Cancel', style: 'cancel' },
    { key: 'logout', text: 'Log out', style: 'destructive' },
  ] })
  buttons(AppAlertHost())[1].props.onPress()
  assert.equal(await logout, 'logout')
  await assert.rejects(showAlert({ title: 'Empty', buttons: [] }))
  assert.equal(peekAppAlert(), null)
})

test('#279 the nested Settings confirmation uses the modal Back and backdrop callbacks', () => {
  const modal = read('packages/ui-native/src/components/Modal.tsx')
  const settings = read('apps/mobile/src/presentation/settings/SettingsScreen.tsx')
  assert.match(modal, /<RNModal[\s\S]*?onRequestClose=\{props\.onRequestClose\}/)
  assert.match(modal, /disabled=\{!dismissible\}[\s\S]*?onPress=\{props\.onRequestClose\}/)
  assert.match(settings, /\{ key: 'logout', text: [^\n]+, style: 'destructive' \}/)
  assert.match(settings, /if \(choice === 'logout'\) \{\s*account\.onLogout\(\)/)
})
