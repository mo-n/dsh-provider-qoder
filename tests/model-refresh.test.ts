import test from 'node:test'
import assert from 'node:assert/strict'
import { QoderCatalogLifecycle } from '../src/dsh/catalog-lifecycle.ts'
import { QoderAdapter } from '../src/dsh/adapter.ts'
import { QODER_PROVIDER_ID } from '../src/dsh/provider.ts'
import type { QoderTransport } from '../src/qoder/transport/index.ts'
import type { QoderCatalogModel } from '../src/qoder/catalog.ts'
import { nextTurn } from './helpers/timing.ts'

function transport(discoverModels: () => Promise<readonly QoderCatalogModel[]>): QoderTransport {
  return { discoverModels } as QoderTransport
}

/** Bound a catalog read so a stall fails the test instead of hanging the suite. */
function withDeadline<T>(pending: Promise<T>, message: string): Promise<T> {
  return Promise.race([
    pending,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), 2_000)
      timer.unref()
    }),
  ])
}

test('explicit discovery supersedes cached metadata and older in-flight discovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const old = [{ id: 'chosen', name: 'Chosen', supportsImages: false, priceFactor: 2 }]
  let complete!: (models: readonly QoderCatalogModel[]) => void
  let calls = 0
  let remote = transport(() => ++calls === 1
    ? Promise.resolve(old)
    : new Promise(resolve => { complete = resolve }))
  const published: Array<readonly QoderCatalogModel[]> = []
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => remote, region: () => 'global', configuredModels: () => old,
    onDiscovered: (_transport, models) => { published.push(models) },
  })
  const adapter = new QoderAdapter({ resolveTransport: () => remote, catalog })
  await adapter.listModels(QODER_PROVIDER_ID)
  t.mock.timers.tick(300000)
  const pending = adapter.listModels(QODER_PROVIDER_ID)
  await Promise.resolve()
  const fresh = [{ id: 'chosen', name: 'Chosen', supportsImages: true, priceFactor: 4,
    reasoningEfforts: [{ id: 'high', name: 'High' }] }]
  // Both automatic and explicit discovery cross the same lifecycle seam.
  const freshTransport = transport(async () => fresh)
  remote = freshTransport
  await catalog.discover()
  await nextTurn()
  const resolved = await adapter.resolveModel(QODER_PROVIDER_ID, 'chosen')
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.reasoning?.efforts[0].id, 'high')
  assert.equal(catalog.models()[0].priceFactor, 4)
  complete(old)
  assert.deepEqual((await pending)[0].inputModalities, ['text'])
  await nextTurn()
  assert.equal(catalog.models()[0].priceFactor, 4)
  assert.equal(calls, 2)
  assert.deepEqual(published, [old, fresh])
})

test('model reads share discovery, cache for five minutes, and preserve enabled models', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let calls = 0
  let complete!: (models: readonly QoderCatalogModel[]) => void
  const remote = transport(() => {
    calls++
    return new Promise(resolve => { complete = resolve })
  })
  const published: Array<readonly QoderCatalogModel[]> = []
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => remote,
    region: () => 'global',
    configuredModels: () => [
      { id: 'chosen', name: 'Chosen' },
      { id: 'hidden', name: 'Hidden', enabled: false },
    ],
    onDiscovered: (source, models) => {
      assert.equal(source, remote)
      published.push(models)
    },
  })
  const adapter = new QoderAdapter({ resolveTransport: () => remote, catalog })
  const first = adapter.listModels(QODER_PROVIDER_ID)
  const concurrent = adapter.listModels(QODER_PROVIDER_ID)
  await Promise.resolve()
  assert.equal(calls, 1)
  complete([
    { id: 'chosen', name: 'Chosen', priceFactor: 2 },
    { id: 'hidden', name: 'Hidden', priceFactor: 5 },
    { id: 'new-model', name: 'New model', priceFactor: 8 },
  ])
  const initialModels = await first
  assert.deepEqual(initialModels.map(model => model.id), ['chosen', 'new-model'])
  assert.deepEqual(await concurrent, initialModels)
  t.mock.timers.tick(299999)
  await adapter.listModels(QODER_PROVIDER_ID)
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  const refreshed = adapter.listModels(QODER_PROVIDER_ID)
  await Promise.resolve()
  assert.equal(calls, 2)
  // The accepted discovery remains usable while the expired entry is
  // revalidated. Model selection must not wait for this network read.
  assert.deepEqual(await withDeadline(refreshed, 'model read waited for revalidation'), initialModels)
  assert.equal(catalog.models()[0].priceFactor, 2)
  complete([{ id: 'chosen', name: 'Chosen', priceFactor: 3 }])
  await nextTurn()
  assert.equal(catalog.models()[0].priceFactor, 3)
  assert.deepEqual(published.map(models => models[0].priceFactor), [2, 3])
})

test('failed refresh retains metadata and a changed transport ignores the old in-flight result', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let fail = false
  let active = transport(async () => {
    if (fail) throw new Error('offline')
    return [{ id: 'chosen', name: 'Chosen', priceFactor: 2 }]
  })
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => active,
    region: () => 'global',
    configuredModels: () => [{ id: 'chosen', name: 'Chosen' }],
  })
  const adapter = new QoderAdapter({ resolveTransport: () => active, catalog })
  await adapter.listModels(QODER_PROVIDER_ID)
  fail = true
  t.mock.timers.tick(300000)
  await adapter.listModels(QODER_PROVIDER_ID)
  await nextTurn()
  assert.equal(catalog.models()[0].priceFactor, 2)
  let complete!: (models: readonly QoderCatalogModel[]) => void
  active = transport(() => new Promise(resolve => { complete = resolve }))
  const stale = adapter.listModels(QODER_PROVIDER_ID)
  await Promise.resolve()
  active = transport(async () => [{ id: 'chosen', name: 'Chosen', priceFactor: 4, supportsImages: true }])
  const fresh = catalog.discover()
  const staleModels = await withDeadline(stale, 'model read waited for the old transport')
  assert.deepEqual(staleModels[0].inputModalities, ['text'])
  await fresh
  complete([{ id: 'chosen', name: 'Chosen', priceFactor: 3 }])
  await nextTurn()
  assert.equal(catalog.models()[0].priceFactor, 4)
})

test('a replaced transport cannot publish its late discovery', async () => {
  let complete!: (models: readonly QoderCatalogModel[]) => void
  let active = transport(() => new Promise(resolve => { complete = resolve }))
  const published: number[] = []
  const adapter = new QoderAdapter({
    resolveTransport: () => active,
    models: [{ id: 'chosen', name: 'Chosen' }],
    onModelsDiscovered: (_transport, models) => { published.push(models[0].priceFactor!) },
  })
  const pending = adapter.listModels(QODER_PROVIDER_ID)
  await Promise.resolve()
  active = transport(async () => [{ id: 'chosen', name: 'Chosen', priceFactor: 4, supportsImages: true }])
  complete([{ id: 'chosen', name: 'Chosen', priceFactor: 2 }])
  assert.deepEqual((await pending)[0].inputModalities, ['text', 'image'])
  assert.deepEqual(published, [4])
})

test('a failed discovery notification does not discard fresh runtime metadata', async () => {
  let notifications = 0
  const remote = transport(async () => [{ id: 'chosen', name: 'Chosen', priceFactor: 0 }])
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => remote,
    region: () => 'global',
    configuredModels: () => [{ id: 'chosen', name: 'Chosen', priceFactor: 2 }],
    onDiscovered: async () => {
      notifications++
      throw new Error('settings unavailable')
    },
  })
  const adapter = new QoderAdapter({ resolveTransport: () => remote, catalog })
  await adapter.listModels(QODER_PROVIDER_ID)
  await adapter.listModels(QODER_PROVIDER_ID)
  assert.equal(catalog.models()[0].priceFactor, 0)
  assert.equal(notifications, 1)
})

test('catalog reads do not wait for a pending discovery notification', async () => {
  const remote = transport(async () => [{ id: 'chosen', name: 'Chosen', priceFactor: 3, supportsImages: true }])
  let notified!: () => void
  const notificationStarted = new Promise<void>(resolve => { notified = resolve })
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => remote,
    region: () => 'global',
    configuredModels: () => [{ id: 'chosen', name: 'Chosen', priceFactor: 1 }],
    onDiscovered: () => new Promise<void>(() => { notified() }),
  })
  const adapter = new QoderAdapter({ resolveTransport: () => remote, catalog })
  const models = await withDeadline(
    adapter.listModels(QODER_PROVIDER_ID),
    'catalog read waited for the discovery notification',
  )
  await notificationStarted
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  assert.equal(catalog.models()[0].priceFactor, 3)
})
