import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileQoderCatalog } from '../src/qoder/catalog.ts'

test('model settings retain smaller budgets and cap old larger budgets on rediscovery', () => {
  const current = [
    { id: 'small', name: 'Small', contextWindow: 100_000 },
    { id: 'large', name: 'Large', contextWindow: 1_000_000 },
  ]
  const discovered = current.map(model => ({ ...model, contextWindow: 200_000, maxContextWindow: 1_000_000 }))
  const result = reconcileQoderCatalog(current, discovered, true)
  assert.deepEqual(result.map(model => model.contextWindow), [100_000, 200_000])
})

test('manual discovery enables new models and retains disabled missing models', () => {
  const current = [
    { id: 'retained', name: 'Old retained name' },
    { id: 'removed', name: 'Removed model' },
  ]
  const discovered = [
    {
      id: 'retained',
      name: 'Current retained name',
      supportsEffort: true,
      reasoningEfforts: [{ id: 'high', name: 'high' }],
      defaultReasoningEffort: 'high',
      priceFactor: 1.6,
    },
    { id: 'new', name: 'New model' },
  ]

  const reconciled = reconcileQoderCatalog(current, discovered)

  assert.deepEqual(reconciled, [
    { ...discovered[0], name: 'Old retained name' },
    { ...current[1], missingFromCatalog: true, enabled: false },
    discovered[1],
  ])
  assert.deepEqual(reconcileQoderCatalog(current, discovered, true), reconciled)
  assert.deepEqual(reconcileQoderCatalog(current, discovered, false), reconciled.slice(0, 2))
})

test('a remembered context tier survives rediscovery and widens the budget', () => {
  const contextOptions = {
    small: { tokenCount: 200_000, isDefault: true },
    large: { tokenCount: 1_000_000 },
  }
  const current = [{ id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: 'large', contextOptions }]
  const discovered = [{ id: 'tiered', name: 'Tiered', contextWindow: 200_000, maxContextWindow: 1_000_000, contextOptions }]

  const reconciled = reconcileQoderCatalog(current, discovered, true)

  assert.equal(reconciled[0].contextTier, 'large')
  assert.equal(reconciled[0].contextWindow, 1_000_000)
  assert.equal(reconciled[0].missingFromCatalog, undefined)
})

test('a context tier the provider stops advertising falls back to the default budget', () => {
  const current = [{
    id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: 'large',
    contextOptions: { small: { tokenCount: 200_000, isDefault: true }, large: { tokenCount: 1_000_000 } },
  }]
  const discovered = [{ id: 'tiered', name: 'Tiered', contextWindow: 200_000, contextOptions: { small: { tokenCount: 200_000, isDefault: true } } }]

  const reconciled = reconcileQoderCatalog(current, discovered, true)

  assert.equal(reconciled[0].contextTier, undefined)
  assert.equal(reconciled[0].contextWindow, 200_000)
})

test('rediscovery without context options clears the old options and tier', () => {
  const current = [{
    id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: 'large',
    contextOptions: { small: { tokenCount: 200_000 }, large: { tokenCount: 1_000_000 } },
  }]
  const discovered = [{ id: 'tiered', name: 'Tiered', contextWindow: 200_000 }]

  const [selected] = reconcileQoderCatalog(current, discovered, true)
  assert.equal(selected.contextOptions, undefined)
  assert.equal(selected.contextTier, undefined)
  assert.equal(selected.contextWindow, 200_000)
})

test('rediscovery replaces a removed smaller Context Tier with the advertised window', () => {
  const current = [{
    id: 'tiered', name: 'Tiered', contextWindow: 200_000, contextTier: 'small',
    contextOptions: { small: { tokenCount: 200_000 } },
  }]
  for (const contextOptions of [undefined, { large: { tokenCount: 1_000_000, isDefault: true } }]) {
    const discovered = [{ id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextOptions }]
    const [selected] = reconcileQoderCatalog(current, discovered, true)
    assert.equal(selected.contextTier, undefined)
    assert.equal(selected.contextWindow, 1_000_000)
    assert.deepEqual(selected.contextOptions, contextOptions)
  }
})

test('reconcileQoderCatalog tolerates deeply frozen models with contextOptions', () => {
  const current = Object.freeze([{
    id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: '1M',
    contextOptions: Object.freeze({
      small: Object.freeze({ tokenCount: 200_000, isDefault: true }),
      '1M': Object.freeze({ tokenCount: 1_000_000 }),
    }),
  }])
  const discovered = Object.freeze([{
    id: 'tiered', name: 'Tiered', contextWindow: 200_000,
    contextOptions: Object.freeze({
      small: Object.freeze({ tokenCount: 200_000, isDefault: true }),
      '1M': Object.freeze({ tokenCount: 1_000_000 }),
    }),
  }])

  const reconciled = reconcileQoderCatalog(current, discovered, true)
  assert.equal(reconciled[0].contextTier, '1M')
  assert.equal(reconciled[0].contextWindow, 1_000_000)
  assert.equal(Object.isFrozen(reconciled[0].contextOptions), false)
})
