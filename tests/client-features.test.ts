import { accepted } from './helpers/operation-result.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { QoderModelSettingsSnapshot } from '../src/client/credential-operations.ts'
import { QODER_SETTING_DEFAULTS } from '../src/dsh/settings-contract.ts'
import { en, zh } from '../src/client/locales.ts'
import { nodes, text } from './helpers/browser-login.ts'

async function mountFeatures(write: (field: string, value: unknown) => Promise<boolean> = async () => true) {
  const file = new URL('../src/client/QoderFeatureSettings.tsx', import.meta.url)
  const source = ts.transpileModule(await readFile(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText
  const require = createRequire(file)
  const cells: unknown[] = []
  let cursor = 0
  let tree: unknown
  let dirty = false
  let cleanup: (() => void) | undefined
  let snapshot: QoderModelSettingsSnapshot = { status: 'ready', writable: true, value: {}, base: {}, user: {}, revision: 1 }
  const hooks = {
    useState(initial: unknown) {
      const index = cursor++
      if (!(index in cells)) cells[index] = initial
      return [cells[index], (value: unknown) => { cells[index] = value; dirty = true }]
    },
    useRef(initial: unknown) {
      const index = cursor++
      return cells[index] ?? (cells[index] = { current: initial })
    },
    useLayoutEffect(create: () => () => void) { if (!cleanup) cleanup = create() },
  }
  const exports: Record<string, (props: object) => unknown> = {}
  runInNewContext(source, { exports, require: (id: string) => id === 'react' ? hooks
    // Test the feature settings contract; DSH owns primitive rendering and styling.
    : id === '@deepseek-ai/dsh-client-ui-primitives' ? { Menu: 'menu', IconChevronDownOutlineRegular: 'svg', Switch: 'input' }
    : id.endsWith('.css') ? { __esModule: true, default: new Proxy({}, { get: (_, prop) => String(prop) }) } : require(id) })
  const operations = {
    storeSetting: (key: string, value: unknown) => write(key, value).then(accepted),
  }
  const render = () => {
    cursor = 0; dirty = false
    tree = exports.QoderFeatureSettings({ operations, snapshot, t: (key: keyof typeof en) => en[key] })
  }
  render()
  return {
    toggles: Array.from(exports.FEATURE_TOGGLES as unknown as readonly { key: keyof typeof QODER_SETTING_DEFAULTS; label: keyof typeof en; hint: keyof typeof en }[]),
    tree: () => tree,
    controls: () => nodes(tree).flatMap(node => node.type === 'menu' ? nodes(node.props.anchor) : [node]).filter(node => node.type === 'button' || node.type === 'input'),
    menu: () => nodes(tree).find(node => node.type === 'menu')!,
    text: () => text(tree),
    update(value: Partial<QoderModelSettingsSnapshot>) { snapshot = { ...snapshot, ...value }; render() },
    async settle() { for (let tick = 0; tick < 12; tick++) { await Promise.resolve(); if (dirty) render() } },
    unmount: () => cleanup?.(),
  }
}

test('feature settings show three search modes and default feature switches on', async () => {
  const ui = await mountFeatures()
  const controls = ui.controls()
  assert.match(text(controls[0]), /Auto/)
  assert.equal(controls[0].props['aria-haspopup'], 'menu')
  assert.equal(ui.menu().props.selectedId, 'auto')
  assert.deepEqual(Array.from(ui.menu().props.items as Array<{ label: string }>, item => item.label), ['Auto', 'Always use Qoder', 'Disabled'])
  assert.deepEqual(Array.from(controls.slice(1), node => node.props.checked), ui.toggles.map(toggle => QODER_SETTING_DEFAULTS[toggle.key]))
  const inverted = Object.fromEntries(ui.toggles.map(toggle => [toggle.key, !QODER_SETTING_DEFAULTS[toggle.key]]))
  ui.update({ value: { webSearchMode: 'disabled', ...inverted } })
  assert.deepEqual(Array.from(ui.controls().slice(1), node => node.props.checked), ui.toggles.map(toggle => !QODER_SETTING_DEFAULTS[toggle.key]))
  assert.equal(ui.menu().props.selectedId, 'disabled')
  assert.match(text(ui.controls()[0]), /Disabled/)
  assert.deepEqual([zh.searchModeAuto, zh.searchModeAlways, zh.searchModeDisabled], ['自动', '始终使用 Qoder', '关闭'])
})

test('feature settings disable writes when unavailable, loading or read only', async () => {
  const writes: unknown[] = []
  const ui = await mountFeatures(async (...args) => { writes.push(args); return true })
  for (const patch of [{ status: 'loading' as const }, { status: 'unavailable' as const }, { status: 'ready' as const, writable: false }]) {
    ui.update(patch)
    assert.ok(ui.controls().every(node => node.props.disabled === true))
    ;(ui.menu().props.onSelect as (id: string) => void)('always')
  }
  assert.deepEqual(writes, [])
})

test('search mode menu opens, dismisses and keeps the current selection without a write', async () => {
  const writes: unknown[] = []
  const ui = await mountFeatures(async (...args) => { writes.push(args); return true })
  assert.equal(ui.menu().props.open, false)
  ;(ui.controls()[0].props.onClick as () => void)()
  await ui.settle()
  assert.equal(ui.menu().props.open, true)
  assert.equal(ui.controls()[0].props['aria-expanded'], true)
  ;(ui.menu().props.onClose as () => void)()
  await ui.settle()
  assert.equal(ui.menu().props.open, false)
  ;(ui.controls()[0].props.onClick as () => void)()
  await ui.settle()
  ;(ui.menu().props.onSelect as (id: string) => void)('auto')
  await ui.settle()
  assert.equal(ui.menu().props.open, false)
  assert.deepEqual(writes, [])
})

test('feature writes apply optimistically, serialize in background, cancel reverted toggles, and roll back only rejected keys', async () => {
  const resolvers: Array<{ key: string; value: unknown; resolve: (ok: boolean) => void }> = []
  const ui = await mountFeatures((key, value) => new Promise(resolve => {
    resolvers.push({ key, value, resolve: ok => resolve(ok) })
  }))
  const firstKey = ui.toggles[0].key
  const secondKey = ui.toggles[1].key
  const thirdKey = ui.toggles[2].key

  // Rapidly toggle two switches: both update immediately and stay interactive.
  ;(ui.controls()[1].props.onChange as (enabled: boolean) => void)(false)
  ;(ui.controls()[2].props.onChange as (enabled: boolean) => void)(false)
  await ui.settle()
  assert.equal(ui.controls()[1].props.checked, false)
  assert.equal(ui.controls()[2].props.checked, false)
  assert.ok(ui.controls().every(node => node.props.disabled === false))
  // Writes remain strictly serialized: only the first write is in flight.
  assert.equal(resolvers.length, 1)
  assert.deepEqual([resolvers[0].key, resolvers[0].value], [firstKey, false])

  // Toggling a queued switch back to its baseline before dispatch cancels the redundant write.
  ;(ui.controls()[3].props.onChange as (enabled: boolean) => void)(false)
  ;(ui.controls()[3].props.onChange as (enabled: boolean) => void)(Boolean(QODER_SETTING_DEFAULTS[thirdKey]))
  await ui.settle()
  assert.equal(ui.controls()[3].props.checked, QODER_SETTING_DEFAULTS[thirdKey])

  // Rejecting the first write rolls back only that switch and does not block the queued second write.
  resolvers[0].resolve(false)
  await ui.settle()
  assert.equal(ui.controls()[1].props.checked, QODER_SETTING_DEFAULTS[firstKey])
  assert.equal(ui.controls()[2].props.checked, false)
  assert.match(ui.text(), /Failed to save the feature setting/)
  assert.equal(resolvers.length, 2)
  assert.deepEqual([resolvers[1].key, resolvers[1].value], [secondKey, false])

  // Accepting the second write keeps its optimistic value and must not clear the first key's failure notice.
  resolvers[1].resolve(true)
  await ui.settle()
  assert.equal(ui.controls()[2].props.checked, false)
  assert.match(ui.text(), /Failed to save the feature setting/)
  assert.equal(resolvers.length, 2, 'reverted queued toggle must not send a redundant write')

  // Retrying the failed key clears its failure notice once accepted.
  ;(ui.controls()[1].props.onChange as (enabled: boolean) => void)(false)
  await ui.settle()
  assert.equal(resolvers.length, 3)
  assert.doesNotMatch(ui.text(), /Failed to save/)
  resolvers[2].resolve(true)
  await ui.settle()
  assert.doesNotMatch(ui.text(), /Failed to save/)

  // Reverting a committed key before the host snapshot advances must still persist the reversal.
  ;(ui.controls()[2].props.onChange as (enabled: boolean) => void)(true)
  await ui.settle()
  assert.equal(resolvers.length, 4)
  assert.deepEqual([resolvers[3].key, resolvers[3].value], [secondKey, true])
  assert.equal(ui.controls()[2].props.checked, true)
  resolvers[3].resolve(true)
  await ui.settle()

  // Once a newer host snapshot arrives, the authoritative snapshot value wins.
  ui.update({ value: { [secondKey]: false } })
  assert.equal(ui.controls()[2].props.checked, false)
  ui.update({ value: { [secondKey]: true }, revision: 2 })
  assert.equal(ui.controls()[2].props.checked, true)
})

test('search mode writes surface exceptions and can be retried', async () => {
  const writes: unknown[] = []
  const ui = await mountFeatures(async (...args) => { writes.push(args); throw new Error('settings unavailable') })
  ;(ui.menu().props.onSelect as (id: string) => void)('always')
  await ui.settle()
  assert.deepEqual(writes, [['webSearchMode', 'always']])
  assert.match(ui.text(), /Failed to save/)
})
