import { deferred, mockTime } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { Config } from '../src/dsh/config.ts'
import { fetchQoderModels } from '../src/qoder/transport/catalog-reader.ts'
import { prepareQoderRequest } from '../src/qoder/transport/wire/prepare.ts'
import {
  contextTiersOf,
  defaultMaxTokens,
  defaultModels,
  effectiveContextWindow,
  formatContextTokens,
  hasSameQoderDiscoveryMetadata,
  mergeQoderDiscoveryMetadata,
  normalizeQoderModels,
  selectedContextTier,
} from '../src/qoder/catalog.ts'

const payload = {
  chat: [{ key: 'chat-only', enable: true }],
  assistant: [
    { key: 'disabled', enable: false, display_name: 'Disabled' },
    {
      key: 'reasoner',
      enable: true,
      display_name: 'Reasoner',
      max_input_tokens: 100_000,
      max_output_tokens: 16_384,
      source: 'premium',
      price_factor: 0.5,
      is_vl: true,
      is_reasoning: true,
      thinking_config: {
        enabled: {
          efforts: {
            high: { description: 'Deep reasoning', is_default: true },
            custom: { description: 'Provider-specific reasoning' },
            low: { description: 'Fast reasoning' },
          },
        },
      },
      context_config: {
        small: { token_count: 100_000, is_default: true },
        large: { token_count: 400_000 },
      },
    },
    { key: 'reasoner', enable: true, display_name: 'Duplicate' },
  ],
}

test('assistant is required even when chat advertises enabled models', async () => {
  for (const assistant of [undefined, null, {}, [], [{ key: 'disabled', enable: false }]]) {
    const body = { chat: [{ key: 'chat-only', enable: true }], assistant }
    assert.deepEqual(normalizeQoderModels(body), [])
    await assert.rejects(() => fetchQoderModels({
      userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
    }, { fetch: (async () => new Response(JSON.stringify(body))) as typeof fetch }), /no enabled models/u)
  }
})

test('context defaults and fallback capacities stay separate from maximum capacity', () => {
  const cases = [
    { context: { small: { token_count: 200_000, is_default: true }, large: { token_count: 1_000_000 } }, expected: 200_000, conflicts: 0 },
    { context: { large: { token_count: 1_000_000 } }, expected: 180_000, conflicts: 0 },
    { context: { small: { token_count: 200_000, is_default: true }, large: { token_count: 1_000_000, is_default: true } }, expected: 180_000, conflicts: 1 },
    { context: { invalid: { token_count: -1, is_default: true }, large: { token_count: 1_000_000 } }, expected: 180_000, conflicts: 0 },
  ]
  for (const { context, expected, conflicts: expectedConflicts } of cases) {
    const conflicts: string[] = []
    const [model] = normalizeQoderModels({ assistant: [{
      key: 'model', enable: true, max_input_tokens: 180_000, context_config: context,
    }] }, conflict => conflicts.push(conflict))
    assert.equal(model.contextWindow, expected)
    assert.equal(model.maxContextWindow, 1_000_000)
    assert.equal(conflicts.length, expectedConflicts)
  }
  const [fallback] = normalizeQoderModels({ assistant: [{ key: 'model', enable: true }] })
  assert.equal(fallback.contextWindow, 180_000)
  assert.equal(fallback.maxTokens, 64_000)
})

test('defaultMaxTokens applies consistently to defaultModels and prepareQoderRequest fallback', async () => {
  assert.equal(defaultMaxTokens, 64_000)
  for (const entry of defaultModels) {
    assert.equal(entry.maxTokens, 64_000)
  }
  const prepared = await prepareQoderRequest(
    { provider: 'dsh-provider-qoder', model: 'unlisted', messages: [] },
    'user-1',
    [{ role: 'user', content: 'Hello' }],
  )
  assert.equal(prepared.maxTokens, 64_000)
})

test('thinking state follows a unique explicit default and otherwise the reasoning flag', () => {
  for (const flag of [false, true]) {
    for (const [thinking, expected] of [
      [undefined, flag],
      [{}, flag],
      [{ enabled: {} }, flag],
      [{ enabled: { is_default: true } }, true],
      [{ disabled: { is_default: true } }, false],
      [{ enabled: { is_default: true }, disabled: { is_default: true } }, flag],
    ] as const) {
      const conflicts: string[] = []
      const [model] = normalizeQoderModels({ assistant: [{
        key: 'model', enable: true, is_reasoning: flag, thinking_config: thinking,
      }] }, conflict => conflicts.push(conflict))
      assert.equal(model.isReasoning, expected)
      assert.equal(model.reasoningEfforts, undefined)
      assert.equal(model.supportsEffort, false)
      assert.equal(conflicts.length, thinking && 'disabled' in thinking && 'enabled' in thinking ? 1 : 0)
    }
  }
})

test('price factors preserve zero without inferring prices from free or promotion flags', () => {
  for (const [price, expected] of [[0, 0], [0.5, 0.5], [-1, undefined], [Infinity, undefined], [NaN, undefined]] as const) {
    const [model] = normalizeQoderModels({ assistant: [{
      key: 'model', enable: true, price_factor: price, is_free: true,
      promotion: { active: true, discount_factor: 0.2 },
    }] })
    assert.equal(model.priceFactor, expected)
  }
})

test('explicit price factors take precedence over every free marker', () => {
  const cases = [
    [{ price_factor: 0.1, is_free: true }, undefined],
    [{ price_factor: 0, is_free: false }, true],
    [{ is_free: true }, true],
    [{ priceFactor: 0.1, isFree: true }, undefined],
    [{ isFree: true }, true],
    [{ price_factor: 0.1, tags: ['limited_time_free'] }, undefined],
    [{ tags: ['limited_time_free'] }, true],
  ] as const
  for (const [metadata, expectedFree] of cases) {
    const [model] = normalizeQoderModels({ assistant: [{
      key: 'qfmodel', enable: true, ...metadata,
    }] })
    assert.equal(model.isFree, expectedFree)
  }
})

test('rediscovery caps old input budgets and preserves smaller budgets', () => {
  const discovered = normalizeQoderModels({ assistant: [{
    key: 'model', enable: true, context_config: {
      small: { token_count: 200_000, is_default: true }, large: { token_count: 1_000_000 },
    },
  }] })
  for (const budget of [undefined, 100_000, 1_000_000]) {
    const configured = [{ id: 'model', name: 'Model', contextWindow: budget }]
    const merged = mergeQoderDiscoveryMetadata(configured, discovered)
    assert.equal(merged[0].contextWindow, budget === 100_000 ? 100_000 : 200_000)
    assert.equal(merged[0].maxContextWindow, 1_000_000)
    assert.equal(hasSameQoderDiscoveryMetadata(merged, mergeQoderDiscoveryMetadata(merged, discovered)), true)
    assert.equal(hasSameQoderDiscoveryMetadata(merged, [{ ...merged[0], contextWindow: 50_000 }]), false)
  }
})

test('metadata refresh clears context options that the provider no longer advertises', () => {
  const configured = [{
    id: 'model', name: 'Model', contextWindow: 1_000_000, contextTier: 'large',
    contextOptions: { large: { tokenCount: 1_000_000 } },
  }]
  const discovered = [{ id: 'model', name: 'New name', contextWindow: 200_000 }]

  const [merged] = mergeQoderDiscoveryMetadata(configured, discovered)
  assert.equal(merged.name, 'Model')
  assert.equal(merged.contextOptions, undefined)
  assert.equal(merged.contextTier, undefined)
  assert.equal(merged.contextWindow, 200_000)
})

test('metadata refresh replaces a removed smaller Context Tier with the advertised window', () => {
  const configured = [{
    id: 'model', name: 'Model', contextWindow: 200_000, contextTier: 'small',
    contextOptions: { small: { tokenCount: 200_000 } },
  }]
  for (const contextOptions of [undefined, { large: { tokenCount: 1_000_000, isDefault: true } }]) {
    const discovered = [{ id: 'model', name: 'New name', contextWindow: 1_000_000, contextOptions }]
    const [merged] = mergeQoderDiscoveryMetadata(configured, discovered)
    assert.equal(merged.name, 'Model')
    assert.equal(merged.contextTier, undefined)
    assert.equal(merged.contextWindow, 1_000_000)
    assert.deepEqual(merged.contextOptions, contextOptions)
    assert.deepEqual(mergeQoderDiscoveryMetadata([merged], discovered), [merged])
  }
})

test('catalog conflict diagnostics contain only conflict kinds', async () => {
  const warnings: unknown[] = []
  await fetchQoderModels({
    userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
  }, {
    logger: { warn: (...args) => { warnings.push(args) } },
    fetch: (async () => new Response(JSON.stringify({ assistant: [{
      key: 'model', enable: true,
      strategies: [{ whitelist: ['private-subscriber'] }],
      thinking_config: { enabled: { is_default: true }, disabled: { is_default: true } },
    }] }))) as typeof fetch,
  })
  assert.deepEqual(warnings, [[
    '[Qoder Models] Conflicting catalog defaults; using fallback', { conflict: 'thinking-defaults' },
  ]])
})

test('normalizeQoderModels keeps enabled unique models and their transport metadata', () => {
  assert.deepEqual(normalizeQoderModels(payload), [{
    id: 'reasoner',
    name: 'Reasoner',
    contextWindow: 100_000,
    maxContextWindow: 400_000,
    maxTokens: 16_384,
    source: 'premium',
    isReasoning: true,
    supportsEffort: true,
    supportsImages: true,
    reasoningEfforts: [
      { id: 'low', name: 'low', description: 'Fast reasoning' },
      { id: 'high', name: 'high', description: 'Deep reasoning' },
      { id: 'custom', name: 'custom', description: 'Provider-specific reasoning' },
    ],
    defaultReasoningEffort: 'high',
    priceFactor: 0.5,
    contextOptions: {
      small: { tokenCount: 100_000, isDefault: true },
      large: { tokenCount: 400_000 },
    },
  }])
})

test('mergeQoderDiscoveryMetadata restores effort and rate data stripped by generic discovery', () => {
  const configured = [{
    id: 'reasoner',
    name: 'Chosen name',
    contextWindow: 200_000,
    maxTokens: 8_192,
  }, {
    id: 'manual',
    name: 'Manual model',
    reasoningEfforts: [{ id: 'legacy', name: 'legacy' }],
  }]
  const discovered = normalizeQoderModels(payload)

  const enriched = mergeQoderDiscoveryMetadata(configured, discovered)
  assert.deepEqual(enriched, [{
    id: 'reasoner',
    name: 'Chosen name',
    contextWindow: 100_000,
    maxContextWindow: 400_000,
    maxTokens: 8_192,
    source: 'premium',
    isReasoning: true,
    supportsEffort: true,
    supportsImages: true,
    reasoningEfforts: [
      { id: 'low', name: 'low', description: 'Fast reasoning' },
      { id: 'high', name: 'high', description: 'Deep reasoning' },
      { id: 'custom', name: 'custom', description: 'Provider-specific reasoning' },
    ],
    defaultReasoningEffort: 'high',
    priceFactor: 0.5,
    contextOptions: {
      small: { tokenCount: 100_000, isDefault: true },
      large: { tokenCount: 400_000 },
    },
  }, {
    id: 'manual',
    name: 'Manual model',
    reasoningEfforts: [{ id: 'legacy', name: 'legacy' }],
  }])
  assert.equal(hasSameQoderDiscoveryMetadata(configured, enriched), false)
  assert.equal(hasSameQoderDiscoveryMetadata(enriched, enriched), true)
})

test('fetchQoderModels calls the encoded Global catalog with COSY authentication', async () => {
  let request: { url: string; init?: RequestInit } | undefined
  const logs: Array<{ message: string; details: unknown }> = []
  const models = await fetchQoderModels({
    userID: 'user-1',
    authToken: 'job-token',
    name: 'Subscriber',
    email: 'subscriber@example.com',
    machineID: 'machine-1',
  }, {
    logger: {
      debug: (message, details) => { logs.push({ message, details }) },
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      request = { url: String(input), init }
      return new Response(JSON.stringify(payload))
    }) as typeof fetch,
  })

  assert.equal(models[0]?.id, 'reasoner')
  assert.equal(request?.url, 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1')
  assert.equal(request?.init?.method, 'GET')
  const headers = request?.init?.headers as Record<string, string>
  assert.match(headers.Authorization, /^Bearer COSY\./u)
  assert.equal(headers['Cosy-Sigpath'], undefined)
  assert.equal(headers['Cosy-Scene'], 'assistant')
  assert.equal(typeof (logs[1]?.details as { durationMs?: unknown }).durationMs, 'number')
  assert.deepEqual(logs.map((entry) => {
    if (entry.message !== '[Qoder Models] Catalog request completed') return entry
    const { durationMs: _, ...details } = entry.details as Record<string, unknown>
    return { ...entry, details }
  }), [
    {
      message: '[Qoder Models] Requesting model catalog',
      details: { url: 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1' },
    },
    {
      message: '[Qoder Models] Catalog request completed',
      details: { url: 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1', status: 200 },
    },
  ])
})

test('fetchQoderModels rejects malformed catalog JSON', async () => {
  await assert.rejects(() => fetchQoderModels({
    userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
  }, { fetch: (async () => new Response('{')) as typeof fetch }), /invalid JSON/u)
})

test('fetchQoderModels classifies HTTP and network failures', async () => {
  const credentials = {
    userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
  }
  await assert.rejects(() => fetchQoderModels(credentials, {
    fetch: (async () => new Response('', { status: 503 })) as typeof fetch,
  }), (error: Error) => (
    error instanceof QoderLlmError
    && error.code === 'SERVER'
    && error.failure.status === 503
  ))
  await assert.rejects(() => fetchQoderModels(credentials, {
    fetch: (async () => { throw new TypeError('fetch failed') }) as typeof fetch,
  }), (error: Error) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
})

test('fetchQoderModels applies its own deadline and normalizes body-read cancellation', async t => {
  const time = mockTime(t)
  const started = deferred()
  let signal!: AbortSignal
  const credentials = {
    userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
  }
  const rejected = assert.rejects(() => fetchQoderModels(credentials, {
    timeoutMs: 5,
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init!.signal!
      started.resolve()
      init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true })
    })) as typeof fetch,
  }), (error: Error) => error instanceof QoderLlmError && error.code === 'TIMEOUT')

  await started.promise
  time.tick(4)
  assert.equal(signal.aborted, false)
  time.tick(1)
  await rejected

  const caller = new AbortController()
  await assert.rejects(() => fetchQoderModels(credentials, {
    signal: caller.signal,
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
        queueMicrotask(() => caller.abort())
      },
    }))) as typeof fetch,
  }), (error: Error) => error instanceof QoderLlmError && error.code === 'ABORTED')
})

test('fetchQoderModels rejects oversized catalog responses', async () => {
  await assert.rejects(() => fetchQoderModels({
    userID: 'user-1', authToken: 'job-token', name: '', email: '', machineID: 'machine-1',
  }, {
    fetch: (async () => new Response('', {
      headers: { 'content-length': String(3 * 1024 * 1024) },
    })) as typeof fetch,
  }), (error: Error) => error instanceof QoderLlmError && error.code === 'MALFORMED_RESPONSE')
})

test('an explicit context tier outranks the provider default and survives rediscovery', () => {
  const discovered = normalizeQoderModels({ assistant: [{
    key: 'model', enable: true,
    context_config: {
      small: { token_count: 200_000, is_default: true },
      large: { token_count: 1_000_000 },
    },
  }] })
  assert.equal(discovered[0].contextWindow, 200_000)
  assert.equal(selectedContextTier(discovered[0]), undefined)
  assert.equal(effectiveContextWindow(discovered[0]), 200_000)

  const selected = { ...discovered[0], contextTier: 'large', contextWindow: 1_000_000 }
  assert.deepEqual(selectedContextTier(selected), { key: 'large', tokenCount: 1_000_000 })
  assert.equal(effectiveContextWindow(selected), 1_000_000)

  const merged = mergeQoderDiscoveryMetadata([selected], discovered)
  assert.equal(merged[0].contextTier, 'large')
  assert.equal(merged[0].contextWindow, 1_000_000)
  assert.equal(hasSameQoderDiscoveryMetadata(merged, mergeQoderDiscoveryMetadata(merged, discovered)), true)
})

test('a context tier selection is dropped once the provider stops advertising it', () => {
  const selected = [{
    id: 'model', name: 'Model', contextWindow: 1_000_000, contextTier: 'large',
    contextOptions: { small: { tokenCount: 200_000, isDefault: true }, large: { tokenCount: 1_000_000 } },
  }]
  const narrowed = normalizeQoderModels({ assistant: [{
    key: 'model', enable: true,
    context_config: { small: { token_count: 200_000, is_default: true } },
  }] })

  const merged = mergeQoderDiscoveryMetadata(selected, narrowed)

  assert.equal(merged[0].contextTier, undefined)
  assert.equal(merged[0].contextWindow, 200_000)
})

test('contextTiersOf extracts and sorts tiers smallest first', () => {
  const tiers = contextTiersOf({
    contextOptions: {
      large: { tokenCount: 1_000_000 },
      small: { tokenCount: 200_000, isDefault: true },
      invalid: { tokenCount: -1 },
    },
  })
  assert.deepEqual(tiers, [
    { key: 'small', tokenCount: 200_000, isDefault: true },
    { key: 'large', tokenCount: 1_000_000, isDefault: false },
  ])
})

test('formatContextTokens formats thousands and millions cleanly', () => {
  assert.equal(formatContextTokens(128_000), '128K')
  assert.equal(formatContextTokens(200_000), '200K')
  assert.equal(formatContextTokens(1_000_000), '1M')
  assert.equal(formatContextTokens(1_500_000), '1.5M')
  assert.equal(formatContextTokens(500), '500')
})

test('mergeQoderDiscoveryMetadata detaches deeply frozen models with contextOptions before Config validation', () => {
  const frozenModels = Object.freeze([
    Object.freeze({
      id: 'tiered',
      name: 'Tiered',
      contextWindow: 1_000_000,
      contextTier: '1M',
      contextOptions: Object.freeze({
        '200K': Object.freeze({ tokenCount: 200_000, isDefault: false }),
        '1M': Object.freeze({ tokenCount: 1_000_000, isDefault: true }),
      }),
    }),
  ])

  const merged = mergeQoderDiscoveryMetadata(frozenModels, [])
  assert.equal(merged[0].contextTier, '1M')
  assert.equal(merged[0].contextOptions?.['1M']?.tokenCount, 1_000_000)
  assert.equal(Object.isFrozen(merged[0].contextOptions), false)

  const validatedAfterMerge = Config({ modelsByRegion: { global: merged } })
  assert.equal(validatedAfterMerge.modelsByRegion?.global?.[0].contextTier, '1M')
})

test('normalizeQoderModels and fetchQoderModels support optional outerProviders and includeEnterpriseByok with assistant precedence', async () => {
  const catalogPayload = {
    assistant: [
      { key: 'shared-model', enable: true, display_name: 'Assistant Shared', source: 'system' },
    ],
    byok_enterprise: [
      { key: 'shared-model', enable: true, display_name: 'Enterprise Duplicate', source: 'byok' },
      { key: 'ent-disabled', enable: false, display_name: 'Enterprise Disabled', source: 'byok' },
      { key: 'ent-custom', enable: true, display_name: 'Enterprise Custom', source: 'byok', is_vl: true },
    ],
  }

  assert.deepEqual(
    normalizeQoderModels(catalogPayload).map(model => ({ id: model.id, name: model.name })),
    [{ id: 'shared-model', name: 'Assistant Shared' }],
  )
  assert.deepEqual(
    normalizeQoderModels(catalogPayload, undefined, { includeEnterpriseByok: true }).map(model => ({
      id: model.id,
      name: model.name,
      source: model.source,
      supportsImages: model.supportsImages,
    })),
    [
      { id: 'shared-model', name: 'Assistant Shared', source: 'system', supportsImages: false },
      { id: 'ent-custom', name: 'Enterprise Custom', source: 'byok', supportsImages: true },
    ],
  )
  assert.deepEqual(
    normalizeQoderModels({ byok_enterprise: [{ key: 'ent-only', enable: true, display_name: 'Ent Only' }] }, undefined, {
      includeEnterpriseByok: true,
    }).map(model => model.id),
    ['ent-only'],
  )

  let seenUrl = ''
  const fetched = await fetchQoderModels({
    userID: 'user-1',
    authToken: 'job-token',
    name: 'Subscriber',
    email: 'subscriber@example.com',
    machineID: 'machine-1',
  }, {
    outerProviders: ['openai', ' anthropic '],
    includeEnterpriseByok: true,
    fetch: (async (input: RequestInfo | URL) => {
      seenUrl = String(input)
      return new Response(JSON.stringify(catalogPayload))
    }) as typeof fetch,
  })
  assert.equal(seenUrl, 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1&outerProviders=openai%2Canthropic')
  assert.deepEqual(fetched.map(model => model.id), ['shared-model', 'ent-custom'])
})
