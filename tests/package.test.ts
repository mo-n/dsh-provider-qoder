import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type {
  CredentialInfo,
  CredentialKey,
  CredentialRecord,
  CredentialRecordEntry,
  CredentialRecordInfo,
  CredentialRef,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { WebRuntime, type WebSearchProvider, type WebSearchRequest } from '@deepseek-ai/dsh-web'
import { SettingsConflictError, type SettingsNamespace } from '@deepseek-ai/dsh-settings'
import * as plugin from '../src/index.ts'
import { Config, type LiveConfig } from '../src/dsh/config.ts'
import { QODER_PROVIDER_ID } from '../src/dsh/provider.ts'
import type { QoderCatalogModel } from '../src/qoder/catalog.ts'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { QoderAdapter } from '../src/dsh/adapter.ts'
import { DefaultQoderTransport } from '../src/qoder/transport/default-transport.ts'
import { browserAuthorizationKey } from '../src/dsh/browser-authorization.ts'
import { managedQoderCredentialRef } from '../src/dsh/credential.ts'
import { qoderRpcPath, type QoderJsonRpcEndpoint, type QoderRpcInput, type QoderRpcOutput, type QoderRpcResult } from '../src/dsh/rpc-channel.ts'

interface MemorySection {
  value: plugin.Config
  revision: number
}

function mergeSettings(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const previous = merged[key]
    merged[key] = value !== null && typeof value === 'object' && !Array.isArray(value)
      && previous !== null && typeof previous === 'object' && !Array.isArray(previous)
      ? mergeSettings(previous as Record<string, unknown>, value as Record<string, unknown>)
      : structuredClone(value)
  }
  return merged
}

/** In-memory settings seam for package integration tests. */
class MemorySettings extends Service {
  writable = true
  private readonly sections = new Map<SettingsNamespace, MemorySection>()
  private readonly queues = new Map<SettingsNamespace, Promise<void>>()
  private readonly hostContext: Context
  private ownerContext: Context | undefined

  constructor(ctx: Context) {
    super(ctx, 'settings')
    this.hostContext = ctx
    this.setConfig({})
  }

  setConfig(config: plugin.Config, owner?: Context, namespace: SettingsNamespace = 'provider-qoder' as SettingsNamespace): void {
    this.ownerContext = owner
    this.sections.set(namespace, { value: Config(config), revision: 0 })
  }

  get(ns: SettingsNamespace): plugin.Config | undefined {
    return this.sections.get(ns)?.value
  }

  describe() {
    return [...this.sections].map(([ns, section]) => ({ ns, value: section.value, revision: section.revision }))
  }

  update(ns: SettingsNamespace, patch: object, expectedRevision?: number): Promise<void> {
    const section = this.sections.get(ns)
    if (section === undefined) return Promise.reject(new Error(`Unknown settings namespace: ${ns}`))
    const pending = (this.queues.get(ns) ?? Promise.resolve()).then(async () => {
      if (expectedRevision !== undefined && expectedRevision !== section.revision) {
        throw new SettingsConflictError(ns, expectedRevision, section.revision)
      }
      const next = Config(mergeSettings(section.value as Record<string, unknown>, patch as Record<string, unknown>))
      const owner = this.ownerContext ?? this.hostContext
      owner.waterfall(owner.fiber, 'internal/config', next, () => next)
      await this.persist(ns, next)
      section.value = next
      section.revision += 1
      const emit = this.hostContext.emit.bind(this.hostContext) as (event: string) => void
      emit('loader/volatile-update')
    })
    this.queues.set(ns, pending.catch(() => {}))
    return pending
  }

  protected persist(_ns: SettingsNamespace, _section: plugin.Config): Promise<void> {
    return Promise.resolve()
  }
}

function memorySettings(ctx: Context): MemorySettings {
  return ctx.settings as unknown as MemorySettings
}

function applyWithSettings(ctx: Context, config: plugin.Config = {}, namespace: SettingsNamespace = 'provider-qoder' as SettingsNamespace): void {
  const settings = memorySettings(ctx)
  settings.setConfig(config, ctx, namespace)
  plugin.apply(ctx, { get: () => settings.get(namespace) } as LiveConfig)
}

class RecordingSettings extends MemorySettings {
  readonly writes: Record<string, unknown>[] = []
  onPersist?: () => Promise<void>

  protected override async persist(_ns: SettingsNamespace, section: plugin.Config): Promise<void> {
    this.writes.push(section as Record<string, unknown>)
    await this.onPersist?.()
  }
}

class TestCredentials extends CredentialProvider {
  constructor(ctx: Context) {
    super(ctx)
  }

  override resolve(_ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    return Promise.resolve(undefined)
  }

  override describe(_ref: CredentialRef): Promise<CredentialInfo> {
    return Promise.resolve({ configured: false, writable: true })
  }

  override set(): Promise<void> {
    return Promise.resolve()
  }

  override unset(): Promise<void> {
    return Promise.resolve()
  }

  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return Promise.resolve(undefined)
  }

  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return Promise.resolve({ configured: false, writable: true })
  }

  override listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return Promise.resolve([])
  }

  override modifyRecord(
    _key: CredentialKey,
    _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return Promise.resolve(undefined)
  }

  override deleteRecord(): Promise<void> {
    return Promise.resolve()
  }
}

test('Cordis unload finishes browser-authorized runs before disposing their captured credential lease', async t => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime).await()
  await ctx.plugin(TestCredentials).await()
  ctx.provide('connection', { fetch: { register: () => () => {} } } as any)
  ctx.provide('attachments', { imageLimits: { maxImagesPerMessage: 20, maxMessageImageBytes: 100 * 1024 * 1024 } } as any)
  const grant = {
    id: 'browser-unload', region: 'global', expiresAt: Date.now() + 3_600_000,
    refreshToken: 'fixture-refresh', credentials: { userID: 'browser-unload-user', authToken: 'fixture-device', name: '', email: '', machineID: 'fixture-machine' },
  }
  t.mock.method(ctx.credentials, 'readRecord', async () => ({ kind: 'grant', payload: { version: 1, method: 'browser', grant } }))
  let adapter!: QoderAdapter
  const register = ctx.llm.registerAdapter.bind(ctx.llm)
  t.mock.method(ctx.llm, 'registerAdapter', (ids: Parameters<typeof register>[0], value: Parameters<typeof register>[1]) => {
    adapter = value as QoderAdapter
    return register(ids, value)
  })
  let finishes = 0
  const subscribers: Array<string | null> = []
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    if (String(input).includes('/business/finish')) {
      finishes++
      subscribers.push(new Headers(init?.headers).get('cosy-user'))
      return Response.json({})
    }
    if (String(input).includes('/agent_chat_generation')) {
      return new Response(`data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] }) })}\n\ndata: [DONE]\n\n`)
    }
    throw new Error('Unexpected mocked Qoder operation')
  }) as typeof fetch)
  const fiber = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply })
  await fiber.await()
  try {
    const session = Session.create(SessionId('browser-unload-session'))
    ctx.emit('session/event', session, session.append('turn/start', { turn: 1 }))
    for await (const _chunk of adapter.stream({ provider: QODER_PROVIDER_ID, model: 'cmodel', sessionId: session.id,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'fixture' }], source: { kind: 'user' } })],
    })) { /* drain */ }
    assert.equal(finishes, 0)
    await fiber.dispose()
    assert.equal(finishes, 1)
    assert.deepEqual(subscribers, ['browser-unload-user'])
  } finally { await ctx.fiber.dispose() }
})

test('package exports the expected plugin surface', () => {
  assert.equal(plugin.name, 'provider-qoder')
  assert.deepEqual(plugin.inject, ['llm', 'credentials', 'connection', 'attachments'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function')
  assert.equal('QoderAdapter' in plugin, false)
  assert.equal('fetchQoderModels' in plugin, false)
  assert.equal('apiKeyEnv' in Config({}), false)
  assert.equal(Config({}).endpointDiscovery, true)
  assert.equal(Config({}).includeEnterpriseByok, false)
})

test('apply registers a valid adapter with the real DSH runtime', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, {})
  assert.equal(
    ctx.llm.listConfigurableProviders().some(provider => provider.provider === QODER_PROVIDER_ID),
    false,
  )
  const models = await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.ok(models.length > 1)
  assert.ok(models.some(model => model.id === 'cmodel'))
  assert.ok(models.some(model => model.id === 'auto'))
  assert.deepEqual(ctx.llm.providerRetryPolicy(QODER_PROVIDER_ID), {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    jitterRatio: 0.1,
  })
  await ctx.settings.update('provider-qoder' as SettingsNamespace, {
    modelsByRegion: { global: [{ id: 'custom-qoder', name: 'Custom Qoder' }] },
  })
  assert.deepEqual(
    (await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id),
    ['custom-qoder'],
  )
  await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'china' })
  assert.ok((await ctx.llm.listModels(QODER_PROVIDER_ID)).some(model => model.id === 'cmodel'))
  assert.equal((await ctx.llm.listModels(QODER_PROVIDER_ID)).some(model => model.id === 'custom-qoder'), false)
  await ctx.settings.update('provider-qoder' as SettingsNamespace, {
    modelsByRegion: {
      global: [{ id: 'custom-qoder', name: 'Custom Qoder' }],
      china: [{ id: 'china-qoder', name: 'China Qoder' }],
    },
  })
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['china-qoder'])
  await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'global' })
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['custom-qoder'])
  const prepared = await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'cmodel' })
  assert.equal(prepared.config.provider, QODER_PROVIDER_ID)
  assert.equal(prepared.config.model, 'cmodel')
  assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), [QODER_PROVIDER_ID])

})

test('custom loader entry ids share one settings namespace across discovery and catalog persistence', async t => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  const namespace = 'custom-qoder-entry' as SettingsNamespace
  ctx.fiber.entry = { options: { id: namespace } } as never
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Remote chosen', priceFactor: 4 },
  ])
  applyWithSettings(ctx, { modelsByRegion: { global: [{ id: 'chosen', name: 'User chosen', priceFactor: 1 }] } }, namespace)

  const discovered = await ctx.llm.discoverModels(namespace, { provider: QODER_PROVIDER_ID })
  assert.deepEqual(discovered.map(model => model.id), ['chosen'])
  await drain()

  const stored = memorySettings(ctx).get(namespace)
  assert.equal(stored?.modelsByRegion?.global?.[0].priceFactor, 4)
  assert.equal(stored?.modelsByRegion?.global?.[0].name, 'User chosen')
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['chosen'])
})

test('settings reject an invalid live catalog before committing it', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx)
  await ctx.fiber.await()
  const ns = 'provider-qoder' as SettingsNamespace
  const previous = memorySettings(ctx).get(ns)

  await assert.rejects(
    ctx.settings.update(ns, { modelsByRegion: { unsupported: [{ id: 'invalid', name: 'Invalid' }] } }),
    /unsupported model catalog region/u,
  )
  assert.deepEqual(memorySettings(ctx).get(ns), previous)
})

test('model configuration is scoped to its selected region', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, {
    region: 'china',
    modelsByRegion: { china: [{ id: 'china-only', name: 'China Only' }] },
  })

  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['china-only'])
  await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'global' })
  assert.ok((await ctx.llm.listModels(QODER_PROVIDER_ID)).some(model => model.id === 'cmodel'))
  assert.equal((await ctx.llm.listModels(QODER_PROVIDER_ID)).some(model => model.id === 'china-only'), false)
})

test('discovery reconciles runtime and stored budgets and a failed discovery preserves them', async (t) => {
  let empty = false
  let supportsImages = false
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-test', expires_in: 3_600_000 }))
    if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-test' }))
    assert.ok(url.includes('/model/list'))
    return new Response(JSON.stringify({ assistant: empty ? [] : ['large', 'small'].map(key => ({
      key, enable: true, is_reasoning: true, is_vl: supportsImages,
      context_config: { small: { token_count: 200_000, is_default: true }, large: { token_count: 1_000_000 } },
      thinking_config: {
        disabled: { is_default: true },
        enabled: { efforts: { high: { is_default: true } } },
      },
    })) }))
  })
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  t.mock.method(ctx.credentials, 'resolve', async () => ({ value: 'pt-test', source: 'memory' }) as ResolvedCredential)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, { modelsByRegion: { global: [
    { id: 'large', name: 'Large', contextWindow: 1_000_000 },
    { id: 'small', name: 'Small', contextWindow: 100_000 },
  ] } })
  const ns = 'provider-qoder' as SettingsNamespace
  const discover = () => ctx.llm.discoverModels(ns, { provider: QODER_PROVIDER_ID, apiKey: 'pt-test' })
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID))[0].inputModalities, ['text'])
  supportsImages = true
  await ctx.llm.discoverModels(ns, { provider: QODER_PROVIDER_ID, apiKey: 'pt-other' })
  assert.deepEqual((await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'large' })).inputModalities, ['text'])
  await discover()
  await drain()
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID))[0].inputModalities, ['text', 'image'])
  for (const [id, expected] of [['large', 200_000], ['small', 100_000]] as const) {
    const prepared = await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: id })
    assert.equal(prepared.context?.contextWindow, expected)
    assert.equal(prepared.config.reasoningEffort, undefined)
  }
  const stored = memorySettings(ctx).get(ns)
  assert.deepEqual((stored as plugin.Config).modelsByRegion?.global?.map(model => model.contextWindow), [200_000, 100_000])
  empty = true
  await assert.rejects(discover, /no enabled models/u)
  assert.deepEqual(memorySettings(ctx).get(ns), stored)
  assert.equal((await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'large' })).context?.contextWindow, 200_000)
})

function normalizedCatalog(models: QoderCatalogModel[]) {
  return Config({ modelsByRegion: { global: models } }).modelsByRegion?.global
}

async function modelRuntime(config: plugin.Config) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(RecordingSettings).await()
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } } as Context['connection'])
  applyWithSettings(ctx, config)
  const request = (endpoint: Parameters<typeof qoderRpcPath>[0], body: unknown = {}) => {
    const path = qoderRpcPath(endpoint)
    const route = routes.get(path)
    assert.ok(route)
    return route.fetch(new Request(`http://127.0.0.1${path}`, { method: 'POST', body: JSON.stringify(body) }))
  }
  const call = async <E extends QoderJsonRpcEndpoint>(endpoint: E, body: QoderRpcInput<E>) =>
    await (await request(endpoint, body)).json() as QoderRpcResult<QoderRpcOutput<E>>
  const readRates = async () => {
    const result = await call('modelRates', {})
    assert.ok(result.ok)
    return result.value
  }
  const readRate = async () => (await readRates()).rates.find(model => model.id === 'chosen')
  return { ctx, settings: ctx.settings as unknown as RecordingSettings, ns: 'provider-qoder' as SettingsNamespace, readRate, readRates, request, call }
}

test('plugin injects the China UMID cache into account and browser authorization transports', async t => {
  const config = await mkdtemp(join(tmpdir(), 'qoder-plugin-umid-'))
  const previous = process.env.QODERCN_CONFIG_DIR
  process.env.QODERCN_CONFIG_DIR = config
  t.after(async () => {
    if (previous === undefined) delete process.env.QODERCN_CONFIG_DIR
    else process.env.QODERCN_CONFIG_DIR = previous
    await rm(config, { recursive: true, force: true })
  })
  await mkdir(join(config, '.auth'))
  await writeFile(join(config, '.auth', 'machine_id'), 'china-machine-id')
  await writeFile(join(config, 'umid-cache.json'), JSON.stringify({
    version: 1, environment: 0, platform: process.platform, arch: process.arch,
    info: { machineToken: 'china-umid', machineType: '8', machineCode: 'china-code' },
  }))
  t.mock.method(TestCredentials.prototype, 'resolve', async () => ({ value: 'pt-offline', source: 'memory' }))
  let statusHeaders: Headers | undefined
  const poll = Promise.withResolvers<URL>()
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'openapi.qoder.com.cn')
    switch (url.pathname) {
      case '/api/v1/jobToken/exchange': return Response.json({ token: 'job-token-test' })
      case '/api/v1/userinfo': return Response.json({ id: 'subscriber' })
      case '/api/v2/quota/usage':
      case '/api/v2/user/plan': return Response.json({})
      case '/api/v1/deviceToken/poll':
        poll.resolve(url)
        return new Response(null, { status: 401 })
      case '/api/v3/user/status':
        statusHeaders = new Headers(init?.headers)
        return Response.json({})
      default: throw new Error('Unexpected mocked route')
    }
  })
  const { call, ctx } = await modelRuntime({ region: 'china' })
  try {
    assert.equal((await call('account', {})).ok, true)
    assert.ok(statusHeaders)
    assert.deepEqual(['Token', 'Type', 'Code'].map(field => statusHeaders!.get(`Cosy-Machine${field}`)), ['china-umid', '8', 'china-code'])
    assert.equal((await call('beginLogin', { region: 'china' })).ok, true)
    const deadline = AbortSignal.timeout(2000)
    const url = await Promise.race([
      poll.promise,
      new Promise<never>((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true })),
    ])
    assert.deepEqual(['token', 'type', 'code'].map(field => url.searchParams.get(`machine_${field}`)), ['china-umid', '8', 'china-code'])
  } finally { await ctx.fiber.dispose() }
})

/** Let background settings writes and their revision retries settle. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise<void>(resolve => setImmediate(resolve))
}

test('browser credential updates rediscover models without waiting for a model-list read', async (t) => {
  let supportsImages = false
  const discovery = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Chosen', supportsImages },
  ])
  const { ctx } = await modelRuntime({ modelsByRegion: { global: [{ id: 'chosen', name: 'Chosen' }] } })
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  const calls = discovery.mock.callCount()
  supportsImages = true
  ctx.emit('credentials/record-updated', browserAuthorizationKey('china'))
  await drain()
  assert.equal(discovery.mock.callCount(), calls)
  ctx.emit('credentials/record-updated', browserAuthorizationKey('global'))
  await drain()
  assert.equal(discovery.mock.callCount(), calls + 1)
  assert.deepEqual((await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'chosen' })).inputModalities, ['text', 'image'])
})

test('Managed Qoder PAT updates discard accepted discovery and wait for a model-list read', async t => {
  let priceFactor = 2
  const discovery = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Chosen', priceFactor },
  ])
  const { ctx, settings, readRate } = await modelRuntime({
    modelsByRegion: { global: [{ id: 'chosen', name: 'Chosen', priceFactor: 1 }] },
  })
  t.after(() => ctx.fiber.dispose())
  settings.writable = false
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.equal((await readRate())?.priceFactor, 2)

  priceFactor = 3
  ctx.emit('credentials/reference-updated', managedQoderCredentialRef)
  await drain()
  assert.equal(discovery.mock.callCount(), 1)
  assert.equal((await readRate())?.priceFactor, 1)
  assert.equal(discovery.mock.callCount(), 1)

  await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.equal(discovery.mock.callCount(), 2)
  assert.equal((await readRate())?.priceFactor, 3)
})

test('a settings update persists accepted catalog metadata without rediscovering models', async t => {
  const discovery = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Chosen', priceFactor: 2 },
  ])
  const { ctx, settings, ns, readRate } = await modelRuntime({
    modelsByRegion: { global: [{ id: 'chosen', name: 'Chosen', priceFactor: 1 }] },
  })
  t.after(() => ctx.fiber.dispose())
  settings.writable = false
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.equal((await readRate())?.priceFactor, 2)
  assert.equal(settings.get(ns)?.modelsByRegion?.global?.[0].priceFactor, 1)
  assert.equal(settings.writes.length, 0)

  settings.writable = true
  await settings.update(ns, { webSearchMode: 'disabled' })
  await drain()
  assert.equal(settings.get(ns)?.modelsByRegion?.global?.[0].priceFactor, 2)
  assert.equal(settings.writes.length, 2)
  assert.equal(discovery.mock.callCount(), 1)
})

test('automatic discovery syncs new models, preserves unchecked selection, and refreshes after five minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let advertised: QoderCatalogModel[] = [
    { id: 'chosen', name: 'Remote name', priceFactor: 2, originalPriceFactor: 3, contextWindow: 200_000, maxTokens: 32_768 },
    { id: 'hidden', name: 'Remote hidden', priceFactor: 5 },
    { id: 'new-model', name: 'New model', priceFactor: 8 },
  ]
  const discovery = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => advertised)
  const chosen = { id: 'chosen', name: 'Chosen name', contextWindow: 100_000, maxTokens: 4_096, priceFactor: 1 }
  const hidden = { id: 'hidden', name: 'Hidden name', enabled: false, priceFactor: 1 }
  const china = [{ id: 'china-model', name: 'China model', priceFactor: 7 }]
  const { ctx, settings, ns, readRate, readRates } = await modelRuntime({ modelsByRegion: { global: [chosen, hidden], china } })
  const stored = () => (memorySettings(ctx).get(ns) as plugin.Config).modelsByRegion!

  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => [model.id, model.name]), [
    ['chosen', 'Chosen name'],
    ['new-model', 'New model'],
  ])
  assert.deepEqual(await readRate(), { id: 'chosen', priceFactor: 2, originalPriceFactor: 3 })
  await drain()
  assert.deepEqual(stored().global, normalizedCatalog([
    { ...chosen, priceFactor: 2, originalPriceFactor: 3 },
    { ...hidden, priceFactor: 5 },
    { id: 'new-model', name: 'New model', priceFactor: 8 },
  ]))
  assert.deepEqual(stored().china, normalizedCatalog(china))
  assert.equal((settings.writes[0] as plugin.Config).modelsByRegion?.global?.[0].priceFactor, 2)
  assert.equal(settings.writes.length, 1)

  t.mock.timers.tick(299_999)
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  assert.equal(discovery.mock.callCount(), 1)
  assert.equal(settings.writes.length, 1)
  t.mock.timers.tick(1)
  advertised = [{ ...advertised[0], priceFactor: 0 }, advertised[1], advertised[2]]
  // The five-minute entry is stale but still accepted for the synchronous
  // model switch; the new discovery is revalidated in the background.
  assert.equal((await readRate())?.priceFactor, 2)
  assert.equal(discovery.mock.callCount(), 1)
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  assert.equal(stored().global?.[0].priceFactor, 0)

  t.mock.timers.tick(300_000)
  advertised = [{ id: 'chosen', name: 'Remote name', contextWindow: 200_000 }, advertised[1], advertised[2]]
  assert.equal((await readRate())?.priceFactor, 0)
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  assert.equal((await ctx.llm.listModels(QODER_PROVIDER_ID))[0].name, chosen.name)
  assert.equal((await readRate())?.priceFactor, undefined)
  assert.equal(Object.hasOwn(stored().global![0], 'priceFactor'), false)
  assert.equal(settings.writes.length, 3)
  t.mock.timers.tick(300_000)
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  assert.equal(discovery.mock.callCount(), 4)
  assert.equal(settings.writes.length, 3)
  assert.deepEqual(stored().china, normalizedCatalog(china))
  await ctx.settings.update(ns, { region: 'china' })
  await drain()
  assert.deepEqual(await readRates(), { region: 'china', rates: [{ id: 'china-model', priceFactor: 7 }] })
  assert.equal(discovery.mock.callCount(), 4)
})

test('settings RPC shares automatic catalog locks and persists missing models and explicit empty regions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const chosen = { id: 'chosen', name: 'Chosen', contextTier: 'large',
    contextOptions: { large: { tokenCount: 1_000_000 } } }
  const other = { id: 'other', name: 'Other' }
  let finish!: (models: readonly QoderCatalogModel[]) => void
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', () =>
    new Promise<readonly QoderCatalogModel[]>(resolve => { finish = resolve }))
  const { ctx, ns, settings, request, call } = await modelRuntime({ modelsByRegion: { global: [chosen], china: [other] } })
  const stream = (await request('catalogEvents')).body!.getReader()
  t.after(async () => { await stream.cancel() })
  const readStatus = async () => JSON.parse(new TextDecoder().decode((await stream.read()).value))
  assert.deepEqual(await readStatus(), { region: 'global', refreshing: false })
  assert.deepEqual(await readStatus(), { region: 'china', refreshing: false })
  assert.deepEqual(await readStatus(), { ready: true })

  const current = ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.deepEqual(await readStatus(), { region: 'global', refreshing: true })
  assert.deepEqual(await call('catalogStatus', { region: 'global' }), {
    ok: true, value: { region: 'global', refreshing: true },
  })
  const blocked = await call('editCatalog', { region: 'global', edit: { action: 'toggle', id: chosen.id, enabled: false } })
  assert.ok(!blocked.ok)
  assert.equal(blocked.error.code, 'CATALOG_REFRESHING')
  finish([other])
  assert.deepEqual((await current).map(model => model.id), [other.id])
  assert.deepEqual(await readStatus(), { region: 'global', refreshing: false })
  assert.deepEqual(await call('catalogStatus', { region: 'global' }), {
    ok: true, value: { region: 'global', refreshing: false },
  })
  const saved = () => memorySettings(ctx).get(ns)?.modelsByRegion
  assert.equal(saved()?.global?.[0].contextTier, 'large')
  assert.equal(saved()?.global?.[0].missingFromCatalog, true)
  assert.equal(saved()?.global?.[0].enabled, false)
  assert.equal(saved()?.global?.[1].id, other.id)
  assert.deepEqual(saved()?.china, normalizedCatalog([other]))

  const toggle = (enabled: boolean) => call('editCatalog', { region: 'global', edit: { action: 'toggle', id: chosen.id, enabled } })
  assert.equal((await toggle(true)).ok, true)
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), [chosen.id, other.id])
  assert.equal((await toggle(false)).ok, true)
  assert.deepEqual(await call('editCatalog', { region: 'global', edit: { action: 'delete', id: chosen.id } }), {
    ok: true, value: normalizedCatalog([other]),
  })
  assert.deepEqual(saved()?.global, normalizedCatalog([other]))
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), [other.id])

  const next = call('refreshCatalog', { region: 'global' })
  await drain()
  finish([other, chosen])
  assert.equal((await next).ok, true)
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), [other.id, chosen.id])

  const writesBeforeBatch = settings.writes.length
  const toggleBatch = (ids: string[]) => call('editCatalog', {
    region: 'global', edit: { action: 'editBatch', changes: ids.map(id => ({ id, enabled: false })) },
  })
  for (const ids of [[], [chosen.id, chosen.id], [other.id, 'unknown']]) {
    const invalid = await toggleBatch(ids)
    assert.ok(!invalid.ok)
    assert.equal(invalid.error.code, 'INVALID_REQUEST')
  }
  assert.equal(settings.writes.length, writesBeforeBatch)
  assert.equal((await toggleBatch([other.id, chosen.id])).ok, true)
  assert.equal(settings.writes.length, writesBeforeBatch + 1)
  assert.deepEqual(saved()?.global?.map(model => model.enabled), [false, false])
  const global = saved()?.global
  assert.ok(global)
  await ctx.settings.update(ns, { modelsByRegion: { global: global.map(model =>
    model.id === other.id ? { ...model, missingFromCatalog: true } : model,
  ) } })
  const writesBeforeMixed = settings.writes.length
  const mixed = await call('editCatalog', {
    region: 'global',
    edit: { action: 'editBatch', changes: [
      { id: other.id, remove: true },
      { id: chosen.id, enabled: true, tierKey: 'large' },
    ] },
  })
  assert.ok(mixed.ok)
  assert.equal(settings.writes.length, writesBeforeMixed + 1)
  assert.deepEqual(saved()?.global?.map(model => [model.id, model.enabled, model.contextTier, model.contextWindow]), [
    [chosen.id, true, 'large', 1_000_000],
  ])
  const deniedTier = await call('editCatalog', {
    region: 'global', edit: { action: 'editBatch', changes: [{ id: chosen.id, enabled: false, tierKey: 'removed' }] },
  })
  assert.ok(!deniedTier.ok)
  assert.equal(deniedTier.error.code, 'CATALOG_TIER_UNAVAILABLE')
  assert.deepEqual(deniedTier.error.details, { modelIds: [chosen.id] })
  assert.equal(settings.writes.length, writesBeforeMixed + 1)

  let beginWrite!: () => void
  let releaseWrite!: () => void
  const writeStarted = new Promise<void>(resolve => { beginWrite = resolve })
  settings.onPersist = () => new Promise<void>(resolve => { releaseWrite = resolve; beginWrite() })
  const editing = toggle(false)
  await writeStarted
  try {
    const busy = await toggle(true)
    assert.ok(!busy.ok)
    assert.equal(busy.error.code, 'CATALOG_EDITING')
  } finally {
    releaseWrite()
    settings.onPersist = undefined
  }
  assert.ok((await editing).ok)
  assert.deepEqual(saved()?.china, normalizedCatalog([other]))
})

test('first catalog read waits for discovery to be committed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Remote name', priceFactor: 3 },
  ])
  const { ctx, settings, readRate } = await modelRuntime({ modelsByRegion: {
    global: [{ id: 'chosen', name: 'Chosen name', priceFactor: 1 }],
  } })
  let release!: () => void
  let persistStarted!: () => void
  const started = new Promise<void>(resolve => { persistStarted = resolve })
  settings.onPersist = async () => {
    settings.onPersist = undefined
    persistStarted()
    await new Promise<void>(resolve => { release = resolve })
  }

  let listed = false
  const reading = ctx.llm.listModels(QODER_PROVIDER_ID).then((models) => {
    listed = true
    return models
  })
  await started
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(listed, false)
  assert.equal((await readRate())?.priceFactor, 1)
  release()
  assert.equal((await reading)[0].name, 'Chosen name')
  assert.equal((await readRate())?.priceFactor, 3)
  await drain()
})

test('settings edits do not persist fallback models before a successful discovery', async () => {
  const { ctx, settings, ns } = await modelRuntime({})
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await ctx.settings.update(ns, { webSearchMode: 'disabled' })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(settings.writes.length, 1)
  assert.deepEqual((memorySettings(ctx).get(ns) as plugin.Config).modelsByRegion, {})
})

test('image feature settings persist independently without changing web search mode', async () => {
  const { ctx, ns } = await modelRuntime({ webSearchMode: 'always' })
  await ctx.settings.update(ns, { imageSearchEnabled: false })
  await ctx.settings.update(ns, { imageGenEnabled: false })
  const stored = memorySettings(ctx).get(ns) as plugin.Config
  assert.equal(stored.webSearchMode, 'always')
  assert.equal(stored.imageSearchEnabled, false)
  assert.equal(stored.imageGenEnabled, false)
  await ctx.settings.update(ns, { imageSearchEnabled: true })
  const next = memorySettings(ctx).get(ns) as plugin.Config
  assert.equal(next.imageSearchEnabled, true)
  assert.equal(next.imageGenEnabled, false)
})

test('toggling media feature flags skips redundant LLM adapter re-registration', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  const originalRegister = ctx.llm.registerAdapter.bind(ctx.llm)
  let replaceCount = 0
  ctx.llm.registerAdapter = ((ids, adapter) => {
    const handle = originalRegister(ids, adapter)
    return {
      ...handle,
      replace: nextIds => {
        replaceCount++
        return handle.replace(nextIds)
      },
    }
  }) as typeof ctx.llm.registerAdapter

  const ns = 'provider-qoder' as SettingsNamespace
  applyWithSettings(ctx, { region: 'global' })
  await drain()
  const baseline = replaceCount

  await ctx.settings.update(ns, { videoGenEnabled: false })
  await ctx.settings.update(ns, { imageGenEnabled: false })
  await ctx.settings.update(ns, { imageSearchEnabled: false })
  await drain()
  assert.equal(replaceCount, baseline, 'feature-only toggles must not re-register the LLM adapter')

  await ctx.settings.update(ns, { region: 'china' })
  await drain()
  assert.ok(replaceCount > baseline, 'region change must re-register the LLM adapter')
})

test('automatic discovery and settings persistence failures remain advisory', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let offline = false
  const discovery = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => {
    if (offline) throw new Error('offline')
    return [{ id: 'chosen', name: 'Chosen', priceFactor: 3 }]
  })
  const chosen = { id: 'chosen', name: 'Chosen', priceFactor: 1 }
  const { ctx, settings, ns, readRate } = await modelRuntime({ modelsByRegion: { global: [chosen] } })
  settings.onPersist = async () => { throw new Error('storage unavailable') }

  await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.equal((await readRate())?.priceFactor, 1)
  await drain()
  assert.equal(settings.writes.length, 1)
  assert.deepEqual((memorySettings(ctx).get(ns) as plugin.Config).modelsByRegion?.global, normalizedCatalog([chosen]))
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  await drain()
  assert.equal(discovery.mock.callCount(), 1)
  assert.equal(settings.writes.length, 1)
  offline = true
  t.mock.timers.tick(300_000)
  await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.equal((await readRate())?.priceFactor, 1)
  await drain()
  assert.deepEqual((memorySettings(ctx).get(ns) as plugin.Config).modelsByRegion?.global, normalizedCatalog([chosen]))
  assert.equal(settings.writes.length, 1)
})

test('automatic discovery cannot overwrite a settings save already awaiting persistence', async (t) => {
  // Catalog persistence backs off 50ms after the stale-revision conflict.
  // Drive that timer explicitly instead of relying on a wall-clock drain.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let completeDiscovery!: (models: QoderCatalogModel[]) => void
  let discoveryStarted!: () => void
  const started = new Promise<void>(resolve => { discoveryStarted = resolve })
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', () => {
    discoveryStarted()
    return new Promise<QoderCatalogModel[]>(resolve => { completeDiscovery = resolve })
  })
  const { ctx, settings, ns } = await modelRuntime({ modelsByRegion: {
    global: [{ id: 'chosen', name: 'Original', priceFactor: 1 }, { id: 'removed', name: 'Removed' }],
    china: [{ id: 'old-china', name: 'Old China' }],
  } })
  const reading = ctx.llm.listModels(QODER_PROVIDER_ID)
  await started

  let releaseSave!: () => void
  let saveStarted!: () => void
  const saving = new Promise<void>(resolve => { saveStarted = resolve })
  const gate = new Promise<void>(resolve => { releaseSave = resolve })
  settings.onPersist = async () => {
    settings.onPersist = undefined
    saveStarted()
    await gate
  }
  const chosen = { id: 'chosen', name: 'User renamed', contextWindow: 50_000, maxTokens: 2_048 }
  const china = [{ id: 'new-china', name: 'New China', priceFactor: 9 }]
  const save = ctx.settings.update(ns, { modelsByRegion: { global: [chosen], china }, webSearchMode: 'disabled' })
  await saving
  completeDiscovery([
    { id: 'chosen', name: 'Remote name', priceFactor: 4, contextWindow: 200_000 },
    { id: 'removed', name: 'Removed', priceFactor: 2 },
    { id: 'disabled', name: 'Disabled', priceFactor: 8 },
  ])
  // Drain the discovery continuation while the earlier user write is still blocked.
  await new Promise<void>(resolve => setImmediate(resolve))
  releaseSave()
  await save
  // The queued metadata write reconciles under a stale revision, so let its
  // conflict retry settle before reading the committed catalog.
  await drain()
  t.mock.timers.tick(50)
  await reading
  await drain()

  const stored = memorySettings(ctx).get(ns) as plugin.Config
  assert.deepEqual(stored.modelsByRegion?.global, normalizedCatalog([
    { ...chosen, priceFactor: 4 },
    { id: 'disabled', name: 'Disabled', priceFactor: 8 },
  ]))
  assert.deepEqual(stored.modelsByRegion?.china, normalizedCatalog(china))
  assert.equal(stored.webSearchMode, 'disabled')
  assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => [model.id, model.name]), [
    ['chosen', 'User renamed'],
    ['disabled', 'Disabled'],
  ])
})

test('apply mounts the settings RPC on the connection Fetch registry', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()

  const registeredPaths: string[] = []
  const fakeConnection = {
    fetch: {
      register: (route: { path: string }) => {
        registeredPaths.push(route.path)
        return () => {}
      },
    },
  }
  ctx.provide('connection', fakeConnection as any)
  ctx.provide('attachments', {} as any)

  const fiber = ctx.plugin({
    name: plugin.name,
    inject: plugin.inject,
    apply: plugin.apply,
  }, {})
  await fiber.await()

  // Exact Fetch routes ride on the Connection plugin's own /api route, so the
  // host half needs no webServer injection of its own.
  // rpc.test.ts owns the exhaustive route contract; this checks real plugin wiring.
  assert.ok(registeredPaths.includes('/api/qoder-subscription/authorization'))
  assert.ok(registeredPaths.includes('/api/qoder-subscription/beginLogin'))
})

test('apply survives a connection service without a Fetch registry', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  ctx.provide('connection', { rpc: { handle: () => () => {} } } as any)
  ctx.provide('attachments', {} as any)

  const fiber = ctx.plugin({
    name: plugin.name,
    inject: plugin.inject,
    apply: plugin.apply,
  }, {})
  await fiber.await()

  // The model catalog stays registered even though the settings RPC is gone.
  const models = await ctx.llm.listModels(QODER_PROVIDER_ID)
  assert.ok(models.some(model => model.id === 'cmodel'))
})

test('apply registers QoderSearchProvider with ctx.web when web service is provided', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  ctx.provide('connection', { fetch: { register: () => () => {} } } as any)
  ctx.provide('attachments', {} as any)

  let registeredSearchProvider: { id: string } | undefined
  const fakeWeb = {
    search: async () => ({ sources: [], truncated: false }),
    registerSearchProvider: (provider: { id: string }) => {
      registeredSearchProvider = provider
      return () => {}
    },
  }
  ctx.provide('web', fakeWeb as any)

  applyWithSettings(ctx, { webSearchMode: 'auto' })
  await ctx.fiber.await()

  assert.ok(registeredSearchProvider)
  assert.equal(registeredSearchProvider.id, 'qoder')
})

test('apply transparently routes web.search to Qoder when Qoder model is active', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  ctx.provide('connection', { fetch: { register: () => () => {} } } as any)
  ctx.provide('attachments', {} as any)

  let ambientCalls = 0
  let registeredProvider: WebSearchProvider | undefined
  const fakeWeb = {
    registerSearchProvider: (provider: WebSearchProvider) => {
      registeredProvider = provider
      return () => {}
    },
    search: async (_request: WebSearchRequest, _signal?: AbortSignal) => {
      ambientCalls++
      return { sources: [{ url: 'https://fallback.com' }], truncated: false }
    },
  }
  const originalSearch = fakeWeb.search
  ctx.provide('web', fakeWeb as any)

  let currentProvider = QODER_PROVIDER_ID
  let mode: 'auto' | 'always' | 'disabled' = 'auto'
  ctx.provide('agents', {
    currentInitiator: () => ({
      options: { provider: currentProvider },
    }),
  } as any)

  const fiber = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply }, {
    get: () => ({ webSearchMode: mode }),
  } as LiveConfig)
  await fiber.await()
  assert.ok(registeredProvider)
  assert.notEqual(fakeWeb.search, originalSearch)

  let qoderCalls = 0
  const controller = new AbortController()
  registeredProvider.search = async (request, signal) => {
    assert.equal(request.query, 'hello')
    assert.equal(signal, controller.signal)
    qoderCalls++
    return { sources: [{ url: 'https://qoder.sh' }], truncated: false }
  }
  const qoderResult = await ctx.web.search({ query: 'hello' }, controller.signal)
  assert.equal(qoderResult.sources[0].url, 'https://qoder.sh')
  assert.equal(qoderCalls, 1)
  assert.equal(ambientCalls, 0)

  currentProvider = 'deepseek-official'
  const ambientResult = await ctx.web.search({ query: 'hello' })
  assert.equal(ambientResult.sources[0].url, 'https://fallback.com')
  assert.equal(qoderCalls, 1)
  assert.equal(ambientCalls, 1)

  mode = 'always'
  const forcedResult = await ctx.web.search({ query: 'hello' }, controller.signal)
  assert.equal(forcedResult.sources[0].url, 'https://qoder.sh')
  assert.equal(qoderCalls, 2)

  mode = 'disabled'
  const disabledResult = await ctx.web.search({ query: 'hello' })
  assert.equal(disabledResult.sources[0].url, 'https://fallback.com')
  assert.equal(ambientCalls, 2)

  await fiber.dispose()
  assert.equal(fakeWeb.search, originalSearch)
})

test('a stored context tier widens the context window reported to DSH', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, {
    modelsByRegion: {
      global: [{
        id: 'tiered', name: 'Tiered', contextWindow: 200_000, contextTier: 'large',
        contextOptions: {
          small: { tokenCount: 200_000, isDefault: true },
          large: { tokenCount: 1_000_000 },
        },
      }],
    },
  })

  const prepared = await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'tiered' })
  assert.equal(prepared.context?.contextWindow, 1_000_000)
})

test('the settings round-trip keeps a context tier selection', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, {})
  await ctx.fiber.await()
  const ns = 'provider-qoder' as SettingsNamespace

  await ctx.settings.update(ns, {
    modelsByRegion: {
      global: [{
        id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: 'large',
        contextOptions: {
          small: { tokenCount: 200_000, isDefault: true },
          large: { tokenCount: 1_000_000 },
        },
      }],
    },
  })

  const stored = memorySettings(ctx).get(ns) as plugin.Config
  assert.equal(stored.modelsByRegion?.global?.[0].contextTier, 'large')
  assert.equal(
    (await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'tiered' })).context?.contextWindow,
    1_000_000,
  )
})

test('the settings service tolerates updates with frozen models containing contextOptions', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  applyWithSettings(ctx, {})
  await ctx.fiber.await()
  const ns = 'provider-qoder' as SettingsNamespace

  const frozenModels = Object.freeze([{
    id: 'tiered', name: 'Tiered', contextWindow: 1_000_000, contextTier: '1M',
    contextOptions: Object.freeze({
      '200K': Object.freeze({ tokenCount: 200_000, isDefault: false }),
      '1M': Object.freeze({ tokenCount: 1_000_000, isDefault: true }),
    }),
  }])

  await ctx.settings.update(ns, {
    modelsByRegion: {
      global: frozenModels,
    },
  })

  const stored = memorySettings(ctx).get(ns) as plugin.Config
  assert.equal(stored.modelsByRegion?.global?.[0].contextTier, '1M')

  // Updating again with the frozen resolved snapshot value must not throw Cannot assign to read only property '1M'
  await ctx.settings.update(ns, {
    modelsByRegion: {
      global: stored.modelsByRegion!.global!,
    },
  })
  assert.equal(
    (await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'tiered' })).context?.contextWindow,
    1_000_000,
  )
})


test('failed storage keeps the saved metadata until a later successful discovery', async (t) => {
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'chosen', name: 'Remote name', priceFactor: 4, supportsImages: true },
  ])
  const { ctx, settings, ns, readRate } = await modelRuntime({ modelsByRegion: {
    global: [{ id: 'chosen', name: 'User name', priceFactor: 1 }],
  } })
  settings.onPersist = async () => { throw new Error('Storage unavailable') }
  const discovered = await ctx.llm.discoverModels(ns, { provider: QODER_PROVIDER_ID })
  assert.equal(discovered.length, 1)
  await drain()
  assert.equal((await readRate())?.priceFactor, 1)
  assert.equal(memorySettings(ctx).get(ns)?.modelsByRegion?.global?.[0].priceFactor, 1)
  settings.onPersist = undefined
  await ctx.settings.update(ns, { webSearchMode: 'always' })
  await drain()
  assert.equal(memorySettings(ctx).get(ns)?.modelsByRegion?.global?.[0].priceFactor, 1)
  await ctx.llm.discoverModels(ns, { provider: QODER_PROVIDER_ID })
  await drain()
  const stored = memorySettings(ctx).get(ns)
  assert.equal(stored?.modelsByRegion?.global?.[0].priceFactor, 4)
  assert.equal(stored?.modelsByRegion?.global?.[0].name, 'User name')
  assert.equal(stored?.webSearchMode, 'always')
})

test('a late explicit discovery cannot update or persist after switching region away and back', async (t) => {
  let finish!: (models: readonly QoderCatalogModel[]) => void
  const started = new Promise<void>(resolve => {
    t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', () => {
      resolve()
      return new Promise<readonly QoderCatalogModel[]>(complete => { finish = complete })
    })
  })
  const { ctx, ns } = await modelRuntime({ modelsByRegion: {
    global: [{ id: 'chosen', name: 'Global', priceFactor: 1 }],
    china: [{ id: 'chosen', name: 'China', priceFactor: 2 }],
  } })
  const pending = ctx.llm.discoverModels(ns, { provider: QODER_PROVIDER_ID })
  await started
  await ctx.settings.update(ns, { region: 'china' })
  await drain()
  await ctx.settings.update(ns, { region: 'global' })
  await drain()
  finish([{ id: 'chosen', name: 'Obsolete', priceFactor: 9, supportsImages: true }])
  await pending
  await drain()
  assert.equal(memorySettings(ctx).get(ns)?.modelsByRegion?.global?.[0].priceFactor, 1)
  assert.equal(memorySettings(ctx).get(ns)?.modelsByRegion?.china?.[0].priceFactor, 2)
  const resolved = await ctx.llm.prepareCall({ provider: QODER_PROVIDER_ID, model: 'chosen' })
  assert.deepEqual(resolved.inputModalities, ['text'])
})

test('session tier RPC returns the effective host choice and rejects obsolete regions', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  const routes = new Map<string, { fetch(request: Request): Promise<Response> }>()
  ctx.provide('connection', { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } } as any)
  ctx.provide('attachments', {} as any)
  const model = { id: 'tiered', name: 'Tiered', contextTier: 'large', contextWindow: 1_000_000,
    contextOptions: { small: { tokenCount: 200_000 }, large: { tokenCount: 1_000_000 } } }
  const fiber = ctx.plugin({ name: plugin.name, inject: [...plugin.inject, 'settings'], apply: owner => applyWithSettings(owner, { modelsByRegion: { global: [model], china: [model] } }) })
  await fiber.await()
  const scope = { region: 'global', sessionId: 's', modelId: 'tiered' }
  const call = async (endpoint: string, data: unknown) => {
    const path = `/api/qoder-subscription/${endpoint}`
    const response = await routes.get(path)!.fetch(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(data) }))
    return await response.json()
  }
  assert.deepEqual(await call('readSessionTier', scope), { ok: true, value: { ...scope, tierKey: 'large', tokenCount: 1_000_000 } })
  assert.deepEqual(await call('sessionTier', { ...scope, tierKey: 'small' }), { ok: true, value: { ...scope, tierKey: 'small', tokenCount: 200_000 } })
  assert.deepEqual(await call('readSessionTier', scope), { ok: true, value: { ...scope, tierKey: 'small', tokenCount: 200_000 } })
  assert.equal((await call('sessionTier', { ...scope, tierKey: 'unknown' })).error.code, 'INVALID_REQUEST')
  await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'china' })
  assert.equal((await call('readSessionTier', scope)).ok, false)
  assert.equal((await call('sessionTier', { ...scope, tierKey: 'large' })).ok, false)
  const china = { ...scope, region: 'china' }
  assert.equal((await call('readSessionTier', china)).value.tierKey, 'large')
  await fiber.dispose()
})

test('session tier RPC awaits host restoration before reading or saving historical tiers', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(MemorySettings).await()
  const routes = new Map<string, { fetch(request: Request): Promise<Response> }>()
  ctx.provide('connection', { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } } as any)
  ctx.provide('attachments', {} as any)
  let live = false
  ctx.provide('sessions', { get: (id: string) => live && id === 'history' ? {
    requestContext: () => ({ provider: QODER_PROVIDER_ID, model: 'tiered', contextWindow: 200_000 }),
  } : undefined } as any)
  let finishRestore = () => {}
  let restoreStarted = () => {}
  let started = new Promise<void>(resolve => { restoreStarted = resolve })
  let restores = 0
  ctx.provide('sessionController', {
    resolveAgent: async (id: string) => {
      restores++
      if (id !== 'history') return { error: new Error('Session not found') }
      await new Promise<void>(resolve => { finishRestore = resolve; restoreStarted() })
      live = true
      return { agent: {} }
    },
  } as any)
  const model = { id: 'tiered', name: 'Tiered', contextTier: 'large', contextWindow: 1_000_000,
    contextOptions: { small: { tokenCount: 200_000 }, large: { tokenCount: 1_000_000 } } }
  const fiber = ctx.plugin({ name: plugin.name, inject: [...plugin.inject, 'settings'], apply: owner => applyWithSettings(owner, { modelsByRegion: { global: [model], china: [model] } }) })
  await fiber.await()
  const scope = { region: 'global', sessionId: 'history', modelId: 'tiered' }
  const call = async (endpoint: string, data: unknown, signal?: AbortSignal) => {
    const path = `/api/qoder-subscription/${endpoint}`
    const response = await routes.get(path)!.fetch(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(data), signal }))
    return await response.json()
  }
  try {
    let completed = false
    const reading = call('readSessionTier', scope).then(value => { completed = true; return value })
    await started
    assert.equal(completed, false)
    finishRestore()
    assert.deepEqual(await reading, { ok: true, value: { ...scope, tierKey: 'small', tokenCount: 200_000 } })
    assert.equal(restores, 1)
    // Remount/refresh uses the restored history without restoring it again.
    assert.equal((await call('readSessionTier', scope)).value.tierKey, 'small')
    assert.equal(restores, 1)

    live = false
    started = new Promise<void>(resolve => { restoreStarted = resolve })
    const saving = call('sessionTier', { ...scope, tierKey: 'large' })
    await started
    finishRestore()
    assert.deepEqual(await saving, { ok: true, value: { ...scope, tierKey: 'large', tokenCount: 1_000_000 } })
    assert.equal((await call('readSessionTier', scope)).value.tierKey, 'large')
    assert.equal(restores, 2)

    assert.equal((await call('readSessionTier', { ...scope, sessionId: 'missing' })).ok, false)
    const beforeInvalid = restores
    assert.equal((await call('readSessionTier', { ...scope, sessionId: '' })).ok, false)
    assert.equal((await call('readSessionTier', { ...scope, region: 'china' })).ok, false)
    assert.equal(restores, beforeInvalid)

    live = false
    started = new Promise<void>(resolve => { restoreStarted = resolve })
    const abort = new AbortController()
    const cancelled = call('sessionTier', { ...scope, tierKey: 'small' }, abort.signal)
    await started
    abort.abort()
    finishRestore()
    assert.equal((await cancelled).error.code, 'ABORTED')
    assert.equal((await call('readSessionTier', scope)).value.tierKey, 'large')

    live = false
    started = new Promise<void>(resolve => { restoreStarted = resolve })
    const obsolete = call('sessionTier', { ...scope, tierKey: 'small' })
    await started
    await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'china' })
    finishRestore()
    assert.equal((await obsolete).ok, false)
    await ctx.settings.update('provider-qoder' as SettingsNamespace, { region: 'global' })
    assert.equal((await call('readSessionTier', scope)).value.tierKey, 'large')
  } finally {
    finishRestore()
    await fiber.dispose()
  }
})

test('host session disposal releases adapter Context Tier state', async (t) => {
  const released: string[] = []
  t.mock.method(QoderAdapter.prototype, 'forgetSession', (id: string) => { released.push(id) })
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(TestCredentials)
    plugin.apply(ctx)
    ctx.emit('session/disposed', { id: 'removed-session' } as never)
    assert.deepEqual(released, ['removed-session'])
  } finally { await ctx.fiber.dispose() }
})


test('settings RPC validates defined fields before business work and distinguishes failure sources', async t => {
  const reads: boolean[] = []
  let failure: unknown
  t.mock.method(DefaultQoderTransport.prototype, 'readAccount', async (options: { force?: boolean }) => {
    reads.push(options.force === true)
    if (failure) throw failure
    return { marker: 'account' }
  })
  const discover = t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [])
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestCredentials)
  const routes = new Map<string, { fetch(request: Request): Promise<Response> }>()
  ctx.provide('connection', { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } } as any)
  ctx.provide('attachments', {} as any)
  let restoreError: unknown
  let restores = 0
  ctx.provide('sessions', { get: (id: string) => id === 'known' ? { requestContext: () => undefined } : undefined } as any)
  ctx.provide('sessionController', { resolveAgent: async () => {
    restores++
    if (restoreError) return { error: restoreError }
    return { agent: {} }
  } } as any)
  const fiber = ctx.plugin(plugin, { modelsByRegion: { global: [{ id: 'tiered', name: 'Tiered', contextTier: 'small', contextWindow: 200_000, contextOptions: { small: { tokenCount: 200_000 } } }] } })
  await fiber.await()
  const call = async (endpoint: string, data: unknown) => {
    const path = `/api/qoder-subscription/${endpoint}`
    return (await routes.get(path)!.fetch(new Request(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(data) }))).json()
  }
  const scope = { region: 'global', sessionId: 'known', modelId: 'tiered' }
  try {
    for (const endpoint of ['account', 'models', 'queue', 'authorization', 'beginLogin', 'cancelLogin', 'selectAuthorization', 'sessionTier', 'readSessionTier']) {
      for (const input of [null, [], true, 'payload']) assert.equal((await call(endpoint, input)).error.code, 'INVALID_REQUEST')
    }
    for (const force of ['true', 0, null, [], {}]) assert.equal((await call('account', { force })).error.code, 'INVALID_REQUEST')
    for (const sessionId of ['', ' ', 1, 'x'.repeat(257)]) {
      assert.equal((await call('queue', { sessionId })).error.code, 'INVALID_REQUEST')
      assert.equal((await call('readSessionTier', { ...scope, sessionId })).error.code, 'INVALID_REQUEST')
    }
    for (const endpoint of ['authorization', 'beginLogin', 'cancelLogin', 'selectAuthorization']) {
      for (const region of [undefined, 'bad', 'china']) assert.equal((await call(endpoint, { region })).error.code, 'INVALID_REQUEST')
    }
    assert.equal((await call('selectAuthorization', { region: 'global', method: 'wrong' })).error.code, 'INVALID_REQUEST')
    assert.equal((await call('sessionTier', { ...scope, tierKey: 4 })).error.code, 'INVALID_REQUEST')
    assert.equal((await call('readSessionTier', { ...scope, modelId: '' })).error.code, 'INVALID_REQUEST')
    assert.equal(restores, 0)
    assert.deepEqual(reads, [])
    assert.equal(discover.mock.callCount(), 0)
    for (const data of [{}, { force: false }, { force: true }, { extra: 'ignored' }]) assert.equal((await call('account', data)).ok, true)
    assert.deepEqual(reads, [false, false, true, false])
    assert.deepEqual(await call('queue', { sessionId: 'known', extra: true }), { ok: true, value: [] })
    assert.equal((await call('readSessionTier', { ...scope, modelId: 'missing' })).error.code, 'INVALID_REQUEST')
    assert.equal((await call('sessionTier', { ...scope, tierKey: 'missing' })).error.code, 'INVALID_REQUEST')
    assert.equal((await call('readSessionTier', { ...scope, sessionId: 'missing' })).error.code, 'INVALID_REQUEST')
    const extraTier = await call('readSessionTier', { ...scope, extra: true })
    assert.equal(extraTier.ok, true, JSON.stringify(extraTier))
    assert.equal(extraTier.value.extra, undefined)
    assert.equal((await call('models', { extra: true })).error.code, 'UPSTREAM_ERROR')
    t.mock.method(TestCredentials.prototype, 'describeRecord', async () => ({ configured: false, writable: false }))
    assert.equal((await call('beginLogin', { region: 'global' })).error.code, 'INTERNAL')
    restoreError = new QoderLlmError('Storage unavailable', 'INVALID_REQUEST')
    assert.equal((await call('readSessionTier', { ...scope, sessionId: 'missing' })).error.code, 'INTERNAL')
    for (const [error, code] of [
      [new QoderLlmError('Upstream rejected request', 'INVALID_REQUEST'), 'UPSTREAM_ERROR'],
      [new QoderLlmError('No credentials', 'NO_CREDENTIALS'), 'NO_CREDENTIALS'],
      [new QoderLlmError('Expired', 'AUTH'), 'UNAUTHENTICATED'],
      [new QoderLlmError('Timed out', 'TIMEOUT'), 'TIMEOUT'],
      [new Error('Unexpected internal failure'), 'INTERNAL'],
    ] as const) {
      failure = error
      assert.equal((await call('account', {})).error.code, code)
    }
  } finally { await fiber.dispose() }
})

test('Qoder intercepts searches with a real host configured for another search provider', async t => {
  const result = { sources: [{ url: 'https://qoder.example' }], truncated: false }
  const searchWeb = t.mock.method(DefaultQoderTransport.prototype, 'searchWeb', async () => result)
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(TestCredentials)
    await ctx.plugin(MemorySettings).await()
    await ctx.plugin(WebRuntime, { searchProvider: 'ambient', fetchProvider: 'http' }).await()
    ctx.provide('connection', { fetch: { register: () => () => {} } } as any)
    ctx.provide('attachments', {} as any)
    ctx.provide('agents', { currentInitiator: () => ({ options: { provider: QODER_PROVIDER_ID } }) } as any)
    ctx.web.registerSearchProvider({
      id: 'ambient', available: () => true,
      search: async () => { throw new Error('Qoder search unexpectedly reached the ambient provider') },
    })
    applyWithSettings(ctx, { webSearchMode: 'auto' })
    await ctx.fiber.await()
    assert.deepEqual(await ctx.web.search({ query: 'offline regression' }), result)
    assert.equal(searchWeb.mock.callCount(), 1)
  } finally { await ctx.fiber.dispose() }
})

test('disabling endpointDiscovery via settings update rebuilds cached browser authorization transport', async t => {
  const pollTargets: Array<{ host: string; regionHeader: string | null }> = []
  let pollResolve!: () => void
  let pollSeen = new Promise<void>(resolve => { pollResolve = resolve })
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
      return Response.json({ openapiNodes: [{ url: 'https://center.qoder.sh', type: 'public', region: '2' }] })
    }
    if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
    if (url.pathname === '/api/v1/deviceToken/poll') {
      pollTargets.push({ host: url.hostname, regionHeader: headers.get('X-Qoder-Region') })
      pollResolve()
      return new Response(null, { status: 401 })
    }
    throw new Error(`Unexpected mocked route: ${url.href}`)
  })
  const { call, ctx, settings, ns } = await modelRuntime({ region: 'global' })
  try {
    // Allow startup background warmup of runtime transport to settle.
    await drain()
    assert.equal((await call('beginLogin', { region: 'global' })).ok, true)
    await pollSeen
    // Warmed authorization transport uses dynamic center.qoder.sh on a second beginLogin after warmup completes.
    pollSeen = new Promise<void>(resolve => { pollResolve = resolve })
    await drain()
    assert.equal((await call('beginLogin', { region: 'global' })).ok, true)
    await pollSeen
    assert.deepEqual(pollTargets.at(-1), { host: 'center.qoder.sh', regionHeader: '2' })

    // Disabling endpointDiscovery via settings update invalidates the cached authorization transport.
    pollSeen = new Promise<void>(resolve => { pollResolve = resolve })
    await settings.update(ns, { endpointDiscovery: false })
    assert.equal((await call('beginLogin', { region: 'global' })).ok, true)
    await pollSeen
    assert.deepEqual(pollTargets.at(-1), { host: 'openapi.qoder.sh', regionHeader: null })
  } finally { await ctx.fiber.dispose() }
})

test('first automatic discovery on an uninitialized region persists upstream models without fallback entries', async t => {
  t.mock.method(DefaultQoderTransport.prototype, 'discoverModels', async () => [
    { id: 'china-a', name: 'China A' },
    { id: 'china-b', name: 'China B' },
  ])
  const { ctx, ns } = await modelRuntime({ region: 'china', modelsByRegion: {} })
  try {
    const listed = await ctx.llm.listModels(QODER_PROVIDER_ID)
    assert.deepEqual(listed.map(model => model.id), ['china-a', 'china-b'])
    await drain()
    const saved = memorySettings(ctx).get(ns)?.modelsByRegion?.china
    assert.deepEqual(saved?.map(model => model.id), ['china-a', 'china-b'])
    assert.equal(saved?.some(model => model.id === 'cmodel'), false)
    assert.equal(saved?.some(model => model.missingFromCatalog === true), false)
  } finally { await ctx.fiber.dispose() }
})

test('toggling includeEnterpriseByok automatically syncs and later hides enterprise BYOK models', async t => {
  t.mock.method(TestCredentials.prototype, 'resolve', async () => ({ value: 'pt-enterprise', source: 'memory' }))
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-enterprise' })
    if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'enterprise-user' })
    if (url.pathname.endsWith('/model/list')) {
      return Response.json({
        assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }],
        byok_enterprise: [{ key: 'ent-model', enable: true, display_name: 'Enterprise Model', source: 'organization' }],
      })
    }
    throw new Error(`Unexpected mocked route: ${url.href}`)
  })
  const { ctx, settings, ns } = await modelRuntime({
    endpointDiscovery: false,
    includeEnterpriseByok: false,
    modelsByRegion: {},
  })
  try {
    assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['cmodel'])
    await drain()

    await settings.update(ns, { includeEnterpriseByok: true })
    await drain()
    assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['cmodel', 'ent-model'])
    assert.deepEqual(memorySettings(ctx).get(ns)?.modelsByRegion?.global?.map(model => model.id), ['cmodel', 'ent-model'])

    await settings.update(ns, { includeEnterpriseByok: false })
    await drain()
    assert.deepEqual((await ctx.llm.listModels(QODER_PROVIDER_ID)).map(model => model.id), ['cmodel'])
    const savedEnt = memorySettings(ctx).get(ns)?.modelsByRegion?.global?.find(model => model.id === 'ent-model')
    assert.equal(savedEnt?.missingFromCatalog, true)
    assert.equal(savedEnt?.enabled, false)
  } finally { await ctx.fiber.dispose() }
})
