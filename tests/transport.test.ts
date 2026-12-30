import { deferred, mockTime, nextTurn } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { BlockAssembler, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { Config } from '../src/dsh/config.ts'
import { QoderTransportRuntime, transportConfig } from '../src/dsh/transport-runtime.ts'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { createQoderTransport } from '../src/qoder/transport/index.ts'
import type { QoderImageAttachments } from '../src/qoder/transport/wire/translate.ts'

const catalog = JSON.stringify({ assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }] })

test('QoderTransport shares concurrent model discovery', async () => {
  const started = deferred()
  const release = deferred()
  let catalogCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-shared'),
    resolveMachineId: () => 'machine-test',
    fetch: (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-shared' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-shared' }))
      if (url.includes('/model/list')) {
        catalogCalls++
        started.resolve()
      await release.promise
        return new Response(catalog)
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  const pending = Promise.all([
    transport.discoverModels(),
    transport.discoverModels(),
  ])
  await started.promise
  assert.equal(catalogCalls, 1)
  release.resolve()
  const [first, second] = await pending
  assert.equal(catalogCalls, 1)
  assert.equal(first, second)
})

test('QoderTransport retries an idempotent model discovery once', async t => {
  const time = mockTime(t)
  t.mock.method(Math, 'random', () => 0)
  let catalogCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-retry'),
    resolveMachineId: () => 'machine-test',
    fetch: (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-retry' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-retry' }))
      if (url.includes('/model/list')) {
        catalogCalls++
        return catalogCalls === 1 ? new Response('', { status: 503 }) : new Response(catalog)
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  const pending = transport.discoverModels()
  await nextTurn() // Allow response parsing to schedule retry backoff.
  time.tick(199)
  assert.equal(catalogCalls, 1)
  time.tick(1)
  const models = await pending
  assert.equal(catalogCalls, 2)
  assert.equal(models[0]?.id, 'cmodel')
})

test('QoderTransport aborts a shared discovery only after its last waiter leaves', async () => {
  let stallCatalog = false
  let upstreamAborted = false
  let notifyStarted: (() => void) | undefined
  const started = new Promise<void>(resolve => { notifyStarted = resolve })
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-shared'),
    resolveMachineId: () => 'machine-test',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-shared' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-shared' }))
      if (url.includes('/model/list') && !stallCatalog) return new Response(catalog)
      if (url.includes('/model/list')) {
        notifyStarted?.()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            upstreamAborted = true
            reject(new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  await transport.discoverModels()
  stallCatalog = true
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = transport.discoverModels(firstController.signal)
  const second = transport.discoverModels(secondController.signal)
  await started

  firstController.abort()
  await assert.rejects(first, (error: Error) => error instanceof QoderLlmError && error.code === 'ABORTED')
  assert.equal(upstreamAborted, false)

  secondController.abort()
  await assert.rejects(second, (error: Error) => error instanceof QoderLlmError && error.code === 'ABORTED')
  assert.equal(upstreamAborted, true)
})

test('QoderTransport separates response-header timeout from stream idle timeout', async t => {
  const time = mockTime(t)
  const started = deferred()
  let signal!: AbortSignal
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-timeout'),
    resolveMachineId: () => 'machine-test',
    responseHeaderTimeoutMs: 5,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-timeout' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-timeout' }))
      if (url.includes('/agent_chat_generation')) {
        signal = init!.signal!
        started.resolve()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true })
        })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })
  const request: GenerateOptions = {
    provider: 'dsh-provider-qoder',
    model: 'cmodel',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } })],
  }

  const rejected = assert.rejects(async () => {
    for await (const _chunk of transport.stream(request)) continue
  }, (error: Error) => (
    error instanceof QoderLlmError
    && error.code === 'TIMEOUT'
    && /response header/u.test(error.message)
  ))
  await started.promise
  time.tick(4)
  assert.equal(signal.aborted, false)
  time.tick(1)
  await rejected
})

const visionModel = {
  id: 'cmodel',
  name: 'Cantus Vision',
  supportsImages: true,
}

const imageRef = {
  attachmentId: 'sha256:image-1' as never,
  mediaType: 'image/png' as const,
  bytes: 3,
  width: 1,
  height: 1,
}

function transportAttachments(onRead?: () => void) {
  return {
    imageLimits: {
      maxImageBytes: 5 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000,
      maxImageDimension: 2_000,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
    },
    async readImageRequest(attachment: unknown) {
      onRead?.()
      return {
        variantId: 'sha256:variant-1',
        attachment,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      }
    },
  } as never
}

function imageRequest(): GenerateOptions {
  return {
    provider: 'dsh-provider-qoder',
    model: 'cmodel',
    messages: [createUserMessage({
      content: [{ type: 'text', text: 'Look' }, { type: 'image', attachment: imageRef }],
      source: { kind: 'user' },
    })],
  } as GenerateOptions
}

test('QoderTransport publishes images to the center service before streaming', async () => {
  let uploads = 0
  let chatBody = ''
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-image'),
    resolveMachineId: () => 'machine-test',
    attachments: transportAttachments(),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-image' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-image' }))
      if (url.includes('/image/upload')) {
        uploads++
        return new Response(JSON.stringify({ result: { oss_url: 'https://oss.qoder.sh/x.png' } }))
      }
      if (url.includes('/agent_chat_generation')) {
        chatBody = String(init?.body ?? '')
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  for await (const _chunk of transport.stream(imageRequest(), visionModel)) continue
  assert.equal(uploads, 1)
  // The chat body is WAF-encoded, so assert on size: an inlined base64 image
  // would make it far larger than a short published URL.
  assert.ok(chatBody.length > 0)
  assert.ok(chatBody.length < 4_000, `chat body unexpectedly large: ${chatBody.length}`)
})

test('QoderTransport rejects images for a non-vision model before credentials, attachment reads or network I/O', async () => {
  let patCalls = 0
  let attachmentReads = 0
  let fetchCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => {
      patCalls++
      return Promise.resolve('pt-none')
    },
    resolveMachineId: () => 'machine-test',
    attachments: transportAttachments(() => { attachmentReads++ }),
    fetch: (async (): Promise<Response> => {
      fetchCalls++
      return new Response('{}')
    }) as typeof fetch,
  })

  await assert.rejects(async () => {
    for await (const _chunk of transport.stream(imageRequest(), { id: 'cmodel', name: 'Text only', supportsImages: false })) continue
  }, (error: Error) => (
    error instanceof QoderLlmError && error.code === 'UNSUPPORTED_CONTENT'
  ))
  assert.equal(patCalls, 0)
  assert.equal(attachmentReads, 0)
  assert.equal(fetchCalls, 0)
})

test('QoderTransport rejects incomplete tool calls and assistant images before credentials or I/O', async () => {
  const validCall = { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }
  const invalidCalls = ['id', 'arguments'].flatMap(field =>
    [undefined, null, 42, ...(field === 'arguments' ? [] : ['', '  '])].map(value => ({ ...validCall, [field]: value })),
  )
  const result = { type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'result' }] }
  const invalidContents = [
    ...invalidCalls.map(call => [call]),
    [{ type: 'image', attachment: imageRef }],
    [result, { type: 'image', attachment: imageRef }],
  ]
  for (const content of invalidContents) {
    let patCalls = 0
    let fetchCalls = 0
    let reads = 0
    const transport = createQoderTransport({
      region: 'global',
      resolvePat: async () => { patCalls++; throw new Error('unexpected credential resolution') },
      resolveMachineId: () => 'machine-test',
      attachments: {
        ...transportAttachments() as QoderImageAttachments,
        readImageRequest: async () => { reads++; throw new Error('unexpected attachment read') },
      },
      fetch: async () => { fetchCalls++; throw new Error('unexpected network request') },
    })
    const request = {
      provider: 'dsh-provider-qoder', model: 'cmodel',
      messages: [{ role: 'assistant', content }],
    } as unknown as GenerateOptions
    await assert.rejects(async () => {
      for await (const _chunk of transport.stream(request, visionModel)) continue
    }, (error: unknown) => error instanceof QoderLlmError && error.code === 'UNSUPPORTED_CONTENT')
    assert.equal(patCalls, 0)
    assert.equal(fetchCalls, 0)
    assert.equal(reads, 0)
  }
})

test('QoderTransport still streams when center image publication fails', async () => {
  let chatCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: () => Promise.resolve('pt-degrade'),
    resolveMachineId: () => 'machine-test',
    attachments: transportAttachments(),
    logger: { warn: () => {} },
    fetch: (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-degrade' }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-degrade' }))
      if (url.includes('/image/upload')) return new Response('', { status: 500 })
      if (url.includes('/agent_chat_generation')) {
        chatCalls++
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  for await (const _chunk of transport.stream(imageRequest(), visionModel)) continue
  assert.equal(chatCalls, 1)
})

test('QoderTransport signs chat with the job token refreshed during image publication', async () => {
  let exchanges = 0
  let uploads = 0
  let chatUser = ''
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-refresh',
    resolveMachineId: () => 'machine-test',
    attachments: transportAttachments(),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) {
        exchanges++
        return new Response(JSON.stringify({ token: `jt-${exchanges}` }))
      }
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: `user-${exchanges}` }))
      if (url.includes('/image/upload')) {
        uploads++
        return uploads === 1
          ? new Response('', { status: 401 })
          : new Response(JSON.stringify({ url: 'https://oss.qoder.sh/x.png' }))
      }
      if (url.includes('/agent_chat_generation')) {
        chatUser = new Headers(init?.headers).get('Cosy-User')!
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  for await (const _chunk of transport.stream(imageRequest(), visionModel)) continue
  assert.equal(exchanges, 2)
  assert.equal(uploads, 2)
  assert.equal(chatUser, 'user-2')
})


function textRequest(): GenerateOptions {
  return { provider: 'dsh-provider-qoder', model: 'cmodel', sessionId: 'offline-session' as GenerateOptions['sessionId'], messages: [
    createUserMessage({ content: [{ type: 'text', text: 'Offline request' }], source: { kind: 'user' } }),
  ] }
}

async function collectStream(transport: ReturnType<typeof createQoderTransport>) {
  for await (const _chunk of transport.stream(textRequest())) continue
}

for (const scenario of [
  {
    name: 'uses the selected endpoint with the advertised region',
    enabled: true, region: 'global', host: 'route.qoder.sh', discoveryHost: 'center.qoder.sh', discoveryStatus: 200,
  },
  {
    name: 'falls back to the static endpoint after failed discovery',
    enabled: true, region: 'global', host: 'api3.qoder.sh', discoveryHost: 'center.qoder.sh', discoveryStatus: 503,
  },
  {
    name: 'keeps routing static when discovery is disabled',
    enabled: undefined, region: 'global', host: 'api3.qoder.sh', discoveryHost: undefined, discoveryStatus: undefined,
  },
  {
    name: 'supports China endpoint discovery when enabled',
    enabled: true, region: 'china', host: 'cn-route.qoder.com.cn', discoveryHost: 'gateway.qoder.com.cn', discoveryStatus: 200,
  },
] as const) {
  test(`QoderTransport ${scenario.name}`, async () => {
    let discoveryCalls = 0
    let chats = 0
    const debugLogs: Array<[string, Record<string, unknown> | undefined]> = []
    const discoveredHost = scenario.region === 'china' ? 'cn-route.qoder.com.cn' : 'route.qoder.sh'
    const transport = createQoderTransport({
      region: scenario.region,
      endpointDiscovery: scenario.enabled,
      logger: {
        debug: (message, details) => { debugLogs.push([message, details as Record<string, unknown> | undefined]) },
      },
      resolvePat: async () => 'pt-offline',
      resolveMachineId: () => 'offline-machine',
      fetch: async (input, init) => {
        const url = new URL(String(input))
        const headers = new Headers(init?.headers)
        if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
        if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
        if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
          discoveryCalls++
          assert.equal(url.hostname, scenario.discoveryHost)
          assert.equal(headers.has('authorization'), false)
          assert.notEqual(scenario.discoveryStatus, undefined)
          return scenario.discoveryStatus === 200
            ? Response.json({ inferNodes: [{ url: `https://${discoveredHost}`, type: 'public', region: 'ap-southeast-1' }] })
            : new Response(null, { status: scenario.discoveryStatus })
        }
        if (url.pathname === '/algo/api/v1/ping') {
          assert.equal(url.hostname, discoveredHost)
          assert.equal(headers.get('X-Qoder-Region'), 'ap-southeast-1')
          assert.equal(headers.has('authorization'), false)
          return new Response(null, { status: 204 })
        }
        chats++
        assert.equal(url.hostname, scenario.host)
        assert.equal(url.pathname, '/algo/api/v2/service/pro/sse/agent_chat_generation')
        const discovered = scenario.host === discoveredHost
        assert.equal(headers.get('X-Qoder-Region'), discovered ? 'ap-southeast-1' : null)
        assert.equal(init?.redirect, scenario.discoveryStatus === undefined ? undefined : 'error')
        if (scenario.discoveryStatus !== undefined) {
          assert.match(headers.get('authorization') ?? '', /^Bearer COSY\./)
        }
        return new Response('data: [DONE]\n\n')
      },
    })
    await transport.warmupEndpoints?.()
    await collectStream(transport)
    assert.equal(discoveryCalls, scenario.discoveryStatus === undefined ? 0 : 1)
    assert.equal(chats, 1)
    const discoveryMessages = debugLogs
      .map(([message]) => message)
      .filter(message => message.startsWith('[Qoder Endpoint Discovery]'))
    if (scenario.discoveryStatus === 200) {
      assert.ok(discoveryMessages.includes('[Qoder Endpoint Discovery] Selected inference endpoint'))
      const context = debugLogs.find(([message]) => message === '[Qoder Stream] Request context')?.[1]
      assert.equal(context?.inferenceOrigin, `https://${discoveredHost}`)
      assert.equal(context?.inferenceRegionHeader, 'ap-southeast-1')
    } else if (scenario.discoveryStatus === 503) {
      assert.ok(discoveryMessages.includes('[Qoder Endpoint Discovery] Public endpoints request failed'))
      const context = debugLogs.find(([message]) => message === '[Qoder Stream] Request context')?.[1]
      assert.equal('inferenceOrigin' in (context ?? {}), false)
    } else {
      assert.deepEqual(discoveryMessages, [])
    }
  })
}

test('QoderTransport uses the verified fallback IP for inference and its run finalization', async () => {
  const host = 'infer-edge.qoder.sh'
  const ip = '1.1.1.1'
  const paths: string[] = []
  const listeners: Array<(end: { stage: 'complete'; endedAt: number }) => Promise<void>> = []
  const run = {
    id: 'ip-fallback-run',
    onEnd: (listener: (end: { stage: 'complete'; endedAt: number }) => Promise<void>) => { listeners.push(listener) },
  }
  const transport = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => ({ run, retain: () => true }),
    fetch: async input => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        return Response.json({
          inferNodes: [{ url: `https://${host}`, type: 'public', region: '3' }],
          fallbackIpMap: { [host]: [ip] },
        })
      }
      assert.equal(url.pathname, '/algo/api/v1/ping')
      assert.equal(url.hostname, host)
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('DNS unavailable'), { code: 'EAI_AGAIN' }) })
    },
    fetchViaFallbackIp: async (input, init, address) => {
      const url = new URL(input)
      const headers = new Headers(init.headers)
      assert.equal(url.origin, `https://${host}`)
      assert.equal(address, ip)
      assert.equal(headers.get('X-Qoder-Region'), '3')
      paths.push(url.pathname)
      if (url.pathname === '/algo/api/v1/ping') {
        assert.equal(headers.has('authorization'), false)
        return new Response(null, { status: 204 })
      }
      assert.match(headers.get('authorization') ?? '', /^Bearer COSY\./)
      return url.pathname === '/algo/api/v2/service/business/finish'
        ? Response.json({}) : new Response('data: [DONE]\n\n')
    },
  })

  await transport.warmupEndpoints?.()
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners) await listener({ stage: 'complete', endedAt: Date.now() })
  assert.deepEqual(paths, [
    '/algo/api/v1/ping',
    '/algo/api/v2/service/pro/sse/agent_chat_generation',
    '/algo/api/v2/service/business/finish',
  ])
})

test('QoderTransport routes openapi, center, and catalog endpoints and decodes encoded OpenAPI payloads', async () => {
  const { qoderEncodeBody } = await import('../src/qoder/transport/wire/encoding.ts')
  const seenHosts = new Map<string, string | null>()
  const transport = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    fetch: async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        return new Response(qoderEncodeBody(JSON.stringify({
          centerNodes: [{ url: 'https://center-edge.qoder.sh', type: 'public', region: '2' }],
          openapiNodes: [{ url: 'https://center.qoder.sh', type: 'public', region: '2' }],
          inferNodes: [{ url: 'https://infer-edge.qoder.sh', type: 'public', region: '3' }],
        })))
      }
      if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
      seenHosts.set(url.pathname, `${url.hostname}|${headers.get('X-Qoder-Region')}`)
      if (url.pathname === '/api/v1/jobToken/exchange') return new Response(qoderEncodeBody(JSON.stringify({ token: 'jt-offline' })))
      if (url.pathname === '/api/v1/userinfo') return new Response(qoderEncodeBody(JSON.stringify({ id: 'offline-user' })))
      if (url.pathname === '/api/v2/quota/usage') return new Response(qoderEncodeBody(JSON.stringify({ total_usage_percentage: 25 })))
      if (url.pathname === '/api/v2/user/plan' || url.pathname === '/api/v3/user/status') return Response.json({})
      if (url.pathname === '/algo/api/v2/model/list') return Response.json({ assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }] })
      if (url.pathname === '/algo/api/v1/webSearch/oneSearch') return Response.json({ pageItems: [] })
      throw new Error(`unexpected URL: ${url.href}`)
    },
  })

  await transport.warmupEndpoints?.()
  const account = await transport.readAccount()
  assert.equal(account.profile.id, 'offline-user')
  assert.equal(account.usage?.totalUsagePercentage, 25)
  const models = await transport.discoverModels()
  assert.equal(models[0]?.id, 'cmodel')
  await transport.searchWeb({ query: 'qoder' })

  assert.equal(seenHosts.get('/api/v1/jobToken/exchange'), 'center.qoder.sh|2')
  assert.equal(seenHosts.get('/api/v1/userinfo'), 'center.qoder.sh|2')
  assert.equal(seenHosts.get('/api/v2/quota/usage'), 'center.qoder.sh|2')
  assert.equal(seenHosts.get('/algo/api/v2/model/list'), 'infer-edge.qoder.sh|3')
  assert.equal(seenHosts.get('/algo/api/v1/webSearch/oneSearch'), 'center-edge.qoder.sh|2')
})

test('QoderTransport pins inference endpoint per host run and reprobes on network failure', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let discoveryCalls = 0
  let failNodeA = false
  let failNodeAPing = false
  const chatHosts: string[] = []
  const finishHosts: string[] = []
  let activeRun: { id: string; onEnd: (listener: (end: { stage: 'complete'; endedAt: number }) => Promise<void>) => void } | undefined
  const listeners = new Map<string, Array<(end: { stage: 'complete'; endedAt: number }) => Promise<void>>>()
  const makeRun = (id: string) => ({
    id,
    onEnd: (listener: (end: { stage: 'complete'; endedAt: number }) => Promise<void>) => {
      const list = listeners.get(id) ?? []
      list.push(listener)
      listeners.set(id, list)
    },
  })

  const transport = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => {
      if (!activeRun) return undefined
      return {
        run: activeRun,
        retain: () => true,
      }
    },
    fetch: async input => {
      const url = new URL(String(input))
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        discoveryCalls++
        return Response.json({
          inferNodes: discoveryCalls === 1
            ? [
                { url: 'https://node-a.qoder.sh', type: 'public', region: '1' },
                { url: 'https://node-b.qoder.sh', type: 'public', region: '2' },
              ]
            : [{ url: 'https://node-b.qoder.sh', type: 'public', region: '2' }],
        })
      }
      if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      if (url.pathname === '/algo/api/v2/service/business/finish') {
        finishHosts.push(url.hostname)
        return Response.json({})
      }
      if (url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
        chatHosts.push(url.hostname)
        if (failNodeA && url.hostname === 'node-a.qoder.sh') throw new TypeError('fetch failed')
        return new Response('data: [DONE]\n\n')
      }
      throw new Error(`unexpected URL: ${url.href}`)
    },
  })

  await transport.warmupEndpoints?.()
  activeRun = makeRun('run-1')
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  // Expire TTL and finish SWR refresh while the same run-1 object is still active; step 2 and business/finish must stay pinned to node-a.
  now += 5 * 60_000
  await transport.warmupEndpoints?.()
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners.get('run-1') ?? []) await listener({ stage: 'complete', endedAt: now })
  assert.deepEqual(chatHosts, ['node-a.qoder.sh', 'node-a.qoder.sh'])
  assert.deepEqual(finishHosts, ['node-a.qoder.sh'])

  // A new host run picks up the refreshed node-b.
  activeRun = makeRun('run-2')
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.equal(chatHosts[2], 'node-b.qoder.sh')

  // Transient chat failure keeps node-a when ping remains healthy; unreachable ping switches new runs to node-b while keeping pinned runs intact.
  failNodeA = true
  let pinnedFailureRun = makeRun('run-fail-1')
  const reprobeChatHosts: string[] = []
  const reprobeFinishHosts: string[] = []
  const reprobeRun = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => ({ run: pinnedFailureRun, retain: () => true }),
    fetch: async input => {
      const url = new URL(String(input))
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        return Response.json({
          inferNodes: [
            { url: 'https://node-a.qoder.sh', type: 'public', region: '1' },
            { url: 'https://node-b.qoder.sh', type: 'public', region: '2' },
          ],
        })
      }
      if (url.pathname === '/algo/api/v1/ping') {
        if (failNodeAPing && url.hostname === 'node-a.qoder.sh') return new Response(null, { status: 503 })
        return new Response(null, { status: 204 })
      }
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      if (url.pathname === '/algo/api/v2/service/business/finish') {
        reprobeFinishHosts.push(url.hostname)
        return Response.json({})
      }
      if (url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
        reprobeChatHosts.push(url.hostname)
        if (failNodeA && url.hostname === 'node-a.qoder.sh') throw new TypeError('socket closed')
        return new Response('data: [DONE]\n\n')
      }
      throw new Error(`unexpected URL: ${url.href}`)
    },
  })
  await reprobeRun.warmupEndpoints?.()
  await assert.rejects(async () => {
    for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  }, { code: 'TRANSPORT' })
  await new Promise(resolve => setTimeout(resolve, 10))
  failNodeA = false
  for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners.get('run-fail-1') ?? []) await listener({ stage: 'complete', endedAt: now })
  // Ping was still healthy during the transient glitch, so run-fail-2 still uses node-a.
  pinnedFailureRun = makeRun('run-fail-2')
  for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.deepEqual(reprobeChatHosts, ['node-a.qoder.sh', 'node-a.qoder.sh', 'node-a.qoder.sh'])
  assert.deepEqual(reprobeFinishHosts, ['node-a.qoder.sh'])

  // Advance past the 15s reprobe cooldown and simulate node-a becoming genuinely unreachable.
  now += 15_000
  failNodeA = true
  failNodeAPing = true
  pinnedFailureRun = makeRun('run-fail-3')
  await assert.rejects(async () => {
    for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  }, { code: 'TRANSPORT' })
  await new Promise(resolve => setTimeout(resolve, 10))
  failNodeA = false
  // Open run-fail-3 stays pinned to node-a through follow-up chat & finish, while run-fail-4 picks up node-b.
  for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners.get('run-fail-3') ?? []) await listener({ stage: 'complete', endedAt: now })
  pinnedFailureRun = makeRun('run-fail-4')
  for await (const _chunk of reprobeRun.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.deepEqual(reprobeChatHosts.slice(3), ['node-a.qoder.sh', 'node-a.qoder.sh', 'node-b.qoder.sh'])
  assert.deepEqual(reprobeFinishHosts.slice(1), ['node-a.qoder.sh'])
})

test('QoderTransportRuntime preserves active host-run endpoint pins across non-routing updates and resets on routing changes', async () => {
  const chatHosts: string[] = []
  const finishHosts: string[] = []
  const listeners = new Map<string, Array<(end: { stage: 'complete'; endedAt: number }) => Promise<void>>>()
  let activeRun: { id: string; onEnd: (listener: (end: { stage: 'complete'; endedAt: number }) => Promise<void>) => void } = {
    id: 'runtime-run-1',
    onEnd: listener => {
      const list = listeners.get('runtime-run-1') ?? []
      list.push(listener)
      listeners.set('runtime-run-1', list)
    },
  }
  let blockReplacementDiscovery = false

  const runtime = new QoderTransportRuntime({ region: 'global', endpointDiscovery: true }, (config, runtimeContext) =>
    createQoderTransport({
      ...config,
      ...runtimeContext,
      resolvePat: async () => 'pt-offline',
      resolveMachineId: () => 'offline-machine',
      captureQueueLeaseOwner: () => ({ run: activeRun, retain: () => true }),
      fetch: async input => {
        const url = new URL(String(input))
        if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
          if (blockReplacementDiscovery) return new Promise<Response>(() => {})
          return Response.json({
            inferNodes: [{ url: 'https://node-a.qoder.sh', type: 'public', region: '1' }],
          })
        }
        if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
        if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
        if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
        if (url.pathname === '/algo/api/v2/service/business/finish') {
          finishHosts.push(url.hostname)
          return Response.json({})
        }
        if (url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
          chatHosts.push(url.hostname)
          return new Response('data: [DONE]\n\n')
        }
        throw new Error(`unexpected URL: ${url.href}`)
      },
    }),
  )

  await runtime.transport.warmupEndpoints?.()
  for await (const _chunk of runtime.transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue

  // Unrelated setting change swaps transport while replacement discovery is still pending; active run must stay on node-a.
  blockReplacementDiscovery = true
  assert.equal(runtime.update({ region: 'global', endpointDiscovery: true, preserveThinking: false }), true)
  for await (const _chunk of runtime.transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners.get('runtime-run-1') ?? []) await listener({ stage: 'complete', endedAt: Date.now() })
  assert.deepEqual(chatHosts, ['node-a.qoder.sh', 'node-a.qoder.sh'])
  assert.deepEqual(finishHosts, ['node-a.qoder.sh'])

  // Toggling endpointDiscovery resets pins cleanly.
  assert.equal(runtime.update({ region: 'global', endpointDiscovery: false, preserveThinking: false }), true)
  for await (const _chunk of runtime.transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.equal(chatHosts[2], 'api3.qoder.sh')

  // Switching region resets pins cleanly (must not retain a global pin for a china runtime).
  blockReplacementDiscovery = false
  assert.equal(runtime.update({ region: 'global', endpointDiscovery: true }), true)
  await runtime.transport.warmupEndpoints?.()
  for await (const _chunk of runtime.transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.equal(chatHosts[3], 'node-a.qoder.sh')
  blockReplacementDiscovery = true
  assert.equal(runtime.update({ region: 'china', endpointDiscovery: true }), true)
  for await (const _chunk of runtime.transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  assert.equal(chatHosts[4], 'gateway.qoder.com.cn')
})

test('QoderTransport pins static fallback for an open host run even after warmup completes', async () => {
  const chatHosts: string[] = []
  const finishHosts: string[] = []
  const listeners: Array<(end: { stage: 'complete'; endedAt: number }) => Promise<void>> = []
  const pendingDiscovery = Promise.withResolvers<Response>()
  const run1 = {
    id: 'static-pinned-run',
    onEnd: (listener: (end: { stage: 'complete'; endedAt: number }) => Promise<void>) => { listeners.push(listener) },
  }
  const run2 = {
    id: 'discovered-run',
    onEnd: () => {},
  }
  let currentRun = run1

  const transport = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => ({ run: currentRun, retain: () => true }),
    fetch: async input => {
      const url = new URL(String(input))
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        return pendingDiscovery.promise
      }
      if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      if (url.pathname === '/algo/api/v2/service/business/finish') {
        finishHosts.push(url.hostname)
        return Response.json({})
      }
      if (url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
        chatHosts.push(url.hostname)
        return new Response('data: [DONE]\n\n')
      }
      throw new Error(`unexpected URL: ${url.href}`)
    },
  })

  // Step 1 while discovery is still in flight -> static api3.qoder.sh, pinned to run1.
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  pendingDiscovery.resolve(Response.json({ inferNodes: [{ url: 'https://route.qoder.sh', type: 'public', region: '3' }] }))
  await transport.warmupEndpoints?.()
  // Step 2 on the same run1 must stay on static api3.qoder.sh, and business/finish must also use api3.qoder.sh.
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue
  for (const listener of listeners) await listener({ stage: 'complete', endedAt: Date.now() })
  // Next run2 uses route.qoder.sh.
  currentRun = run2
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId: 'sess-1' as never })) continue

  assert.deepEqual(chatHosts, ['api3.qoder.sh', 'api3.qoder.sh', 'route.qoder.sh'])
  assert.deepEqual(finishHosts, ['api3.qoder.sh'])
})

for (const status of [401, 403]) {
  test(`model HTTP ${status} refreshes once and preserves the prepared request identity`, { timeout: 2_000 }, async () => {
    let exchanges = 0
    let cancellations = 0
    const bodies: string[] = []
    const authorizations: string[] = []
    const transport = createQoderTransport({
      region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
      fetch: (async (input, init) => {
        const url = String(input)
        if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-offline-${++exchanges}` }))
        if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
        bodies.push(String(init?.body))
        authorizations.push(new Headers(init?.headers).get('authorization')!)
        if (bodies.length > 1) return new Response('data: [DONE]\n\n')
        if (status === 403) return new Response('{"code":"105"}', { status })
        return new Response(new ReadableStream({
          cancel() {
            cancellations++
            return new Promise<void>(() => {})
          },
        }), { status })
      }) as typeof fetch,
    })
    await collectStream(transport)
    assert.equal(exchanges, 2)
    assert.equal(bodies.length, 2)
    assert.equal(cancellations, status === 401 ? 1 : 0)
    assert.equal(bodies[0], bodies[1])
    assert.notEqual(authorizations[0], authorizations[1])
  })
}

for (const [status, body, attempts] of [
  [403, '{"code":103}', 1], [403, '', 1], [429, 'limited', 1], [503, 'unavailable', 1], [401, 'expired', 2],
] as const) {
  test(`model rejection ${status}/${body} has bounded authentication recovery`, async () => {
    let exchanges = 0
    let chats = 0
    const transport = createQoderTransport({
      region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
      fetch: (async input => {
        const url = String(input)
        if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-offline-${++exchanges}` }))
        if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
        chats++
        return new Response(body, { status })
      }) as typeof fetch,
    })
    await assert.rejects(() => collectStream(transport), QoderLlmError)
    assert.equal(chats, attempts)
    assert.equal(exchanges, attempts)
  })
}

test('model HTTP success with later SSE authentication error is never replayed', async () => {
  let chats = 0
  let exchanges = 0
  const transport = createQoderTransport({
    region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
    fetch: (async input => {
      const url = String(input)
      if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-offline-${++exchanges}` }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
      chats++
      return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"statusCodeValue":401,"body":"expired"}\n\n')
    }) as typeof fetch,
  })
  await assert.rejects(() => collectStream(transport), QoderLlmError)
  assert.equal(chats, 1)
  assert.equal(exchanges, 1)
})

test('subscriber changes during authentication recovery do not resend the old request', async () => {
  let exchanges = 0
  let chats = 0
  const transport = createQoderTransport({
    region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
    fetch: (async input => {
      const url = String(input)
      if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-offline-${++exchanges}` }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: `offline-user-${exchanges}` }))
      chats++
      return new Response('expired', { status: 401 })
    }) as typeof fetch,
  })
  await assert.rejects(() => collectStream(transport), /identity changed/)
  assert.equal(chats, 1)
})

test('caller cancellation during credential refresh prevents a model replay', async () => {
  const controller = new AbortController()
  let exchanges = 0
  let chats = 0
  const transport = createQoderTransport({
    region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
    fetch: (async input => {
      const url = String(input)
      if (url.includes('/exchange')) {
        exchanges++
        if (exchanges === 2) controller.abort()
        return new Response(JSON.stringify({ token: `jt-offline-${exchanges}` }))
      }
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
      chats++
      return new Response('expired', { status: 401 })
    }) as typeof fetch,
  })
  await assert.rejects(async () => {
    for await (const _chunk of transport.stream({ ...textRequest(), signal: controller.signal })) continue
  }, (error: Error) => error instanceof QoderLlmError && error.code === 'ABORTED')
  assert.equal(chats, 1)
})

for (const bodyFailure of ['oversized', 'interrupted'] as const) {
  for (const [status, code] of [[401, 'AUTH'], [403, 'AUTH'], [429, 'RATE_LIMIT'], [503, 'SERVER']] as const) {
    test(`HTTP ${status} retains recovery and error metadata with ${bodyFailure} diagnostics`, async () => {
      let exchanges = 0
      const bodies: string[] = []
      const transport = createQoderTransport({
        region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
        fetch: (async (input, init) => {
          const url = String(input)
          if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-${++exchanges}` }))
          if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
          bodies.push(String(init?.body))
          const body = bodyFailure === 'oversized' ? 'x'.repeat(16 * 1024 + 1)
            : new ReadableStream({ start(controller) { controller.error(new Error('connection reset')) } })
          return new Response(body, { status, headers: { 'retry-after': '60', 'x-request-id': 'upstream-id' } })
        }) as typeof fetch,
      })
      await assert.rejects(() => collectStream(transport), (error: unknown) => {
        assert.ok(error instanceof QoderLlmError)
        assert.equal(error.code, code)
        assert.equal(error.failure.status, status)
        assert.equal(error.failure.providerRetryAfterMs, 60_000)
        assert.equal(error.failure.requestId, 'upstream-id')
        return true
      })
      const attempts = status === 401 ? 2 : 1
      assert.equal(exchanges, attempts)
      assert.equal(bodies.length, attempts)
      if (attempts === 2) assert.equal(bodies[0], bodies[1])
    })
  }
}

test('returns a stalled HTTP 403 after the diagnostics deadline without refreshing', async t => {
  const time = mockTime(t)
  let exchanges = 0
  let chats = 0
  let cancellations = 0
  const transport = createQoderTransport({
    region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
    fetch: (async input => {
      const url = String(input)
      if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-${++exchanges}` }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
      chats++
      return new Response(new ReadableStream({
        cancel() {
          cancellations++
          return new Promise<void>(() => {})
        },
      }), { status: 403, headers: { 'x-request-id': 'forbidden-id' } })
    }) as typeof fetch,
  })
  const rejected = assert.rejects(() => collectStream(transport), (error: unknown) => {
    assert.ok(error instanceof QoderLlmError)
    assert.equal(error.code, 'AUTH')
    assert.equal(error.httpStatus, 403)
    assert.equal(error.failure.requestId, 'forbidden-id')
    return true
  })
  await nextTurn()
  time.tick(999)
  assert.equal(chats, 1)
  assert.equal(cancellations, 0)
  time.tick(1)
  await rejected
  assert.equal(chats, 1)
  assert.equal(exchanges, 1)
  assert.equal(cancellations, 1)
})

test('caller cancellation while reading HTTP 403 prevents recovery', async () => {
  const caller = new AbortController()
  let exchanges = 0
  let cancellations = 0
  const transport = createQoderTransport({
    region: 'global', resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    fetch: async input => {
      const url = String(input)
      if (url.includes('/exchange')) return Response.json({ token: `jt-${++exchanges}` })
      if (url.includes('/userinfo')) return Response.json({ id: 'offline-user' })
      return new Response(new ReadableStream({ cancel() { cancellations++ } }), { status: 403 })
    },
  })
  const rejected = assert.rejects(async () => {
    for await (const _chunk of transport.stream({ ...textRequest(), signal: caller.signal })) continue
  }, (error: unknown) => error instanceof QoderLlmError && error.code === 'ABORTED')
  await nextTurn()
  caller.abort()
  await rejected
  assert.equal(exchanges, 1)
  assert.equal(cancellations, 1)
})

for (const source of ['http', 'sse'] as const) {
  for (const [businessCode, expected] of [['112', 'QUOTA'], ['99999', 'PROVIDER_ERROR'], ['105', 'AUTH']] as const) {
    test(`${source} business rejection ${businessCode} has correct classification and bounded recovery`, async () => {
      let chats = 0
      let exchanges = 0
      const body = JSON.stringify({ code: '403', message: JSON.stringify({
        code: businessCode, message: JSON.stringify({ retryAfterSeconds: 30 }),
      }) })
      const transport = createQoderTransport({
        region: 'global', resolvePat: async () => 'pt-offline', resolveMachineId: () => 'offline-machine',
        fetch: (async input => {
          const url = String(input)
          if (url.includes('/exchange')) return new Response(JSON.stringify({ token: `jt-offline-${++exchanges}` }))
          if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'offline-user' }))
          chats++
          return source === 'http'
            ? new Response(body, { status: 403, headers: { 'x-request-id': 'business-id', 'retry-after': '60' } })
            : new Response(`data: ${JSON.stringify({ statusCodeValue: 403, body })}\n\n`, {
              headers: { 'x-request-id': 'business-id', 'retry-after': '60' },
            })
        }) as typeof fetch,
      })
      await assert.rejects(() => collectStream(transport), (error: unknown) => {
        assert.ok(error instanceof QoderLlmError)
        assert.equal(error.code, expected)
        assert.equal(error.upstreamCode, businessCode)
        assert.equal(error.source, source)
        assert.equal(error.httpStatus, source === 'http' ? 403 : 200)
        assert.equal(error.failure.requestId, 'business-id')
        assert.equal(error.failure.providerRetryAfterMs, 60_000)
        return true
      })
      const attempts = source === 'http' && businessCode === '105' ? 2 : 1
      assert.equal(chats, attempts)
      assert.equal(exchanges, attempts)
    })
  }
}

test('createQoderTransport forwards resolveMachineToken, outerProviders, and includeEnterpriseByok', async () => {
  let exchangeBody: Record<string, unknown> = {}
  let userInfoUrl = ''
  let statusHeaders: Record<string, string> = {}
  let modelListUrl = ''
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-factory',
    resolveMachineId: () => 'factory-machine',
    resolveMachineToken: () => 'factory-umid-token',
    outerProviders: ['openai', 'anthropic'],
    includeEnterpriseByok: true,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) {
        exchangeBody = JSON.parse(String(init?.body))
        return Response.json({ token: 'jt-factory', expires_in: 3600 })
      }
      if (url.includes('/userinfo')) {
        userInfoUrl = url
        return Response.json({ id: 'user-factory', name: 'Factory User', email: 'f@example.test' })
      }
      if (url.includes('/model/list')) {
        modelListUrl = url
        return Response.json({
          assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }],
          byok_enterprise: [{ key: 'ent-model', enable: true, display_name: 'Enterprise Model', source: 'byok' }],
        })
      }
      if (url.includes('/quota/usage')) return Response.json({ userQuota: { total: 10, used: 1 } })
      if (url.includes('/user/plan')) return Response.json({})
      if (url.includes('/user/status')) {
        statusHeaders = { ...(init?.headers as Record<string, string>) }
        return Response.json({ featureSwitches: { allow_byok: 1 } })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  const models = await transport.discoverModels()
  assert.deepEqual(exchangeBody, {
    personal_token: 'pt-factory',
    machine_id: 'factory-machine',
    machine_token: 'factory-umid-token',
  })
  assert.equal(new URL(userInfoUrl).searchParams.get('machine_token'), 'factory-umid-token')
  assert.equal(modelListUrl, 'https://api3.qoder.sh/algo/api/v2/model/list?Encode=1&outerProviders=openai%2Canthropic')
  assert.deepEqual(models.map(model => model.id), ['cmodel', 'ent-model'])

  await transport.readAccount()
  assert.equal(statusHeaders['Cosy-MachineToken'], 'factory-umid-token')
  assert.equal(statusHeaders['Cosy-MachineType'], undefined)
  assert.equal(statusHeaders['Cosy-MachineCode'], undefined)
})

test('transportConfig and QoderTransportRuntime forward includeEnterpriseByok into model discovery', async () => {
  assert.equal(Config({}).includeEnterpriseByok, false)
  assert.equal(transportConfig(Config({})).includeEnterpriseByok, false)
  assert.equal(transportConfig(Config({ includeEnterpriseByok: true })).includeEnterpriseByok, true)

  let catalogCalls = 0
  const runtime = new QoderTransportRuntime(
    Config({ endpointDiscovery: false, includeEnterpriseByok: false }),
    (config, runtimeContext) => createQoderTransport({
      ...config,
      ...runtimeContext,
      resolvePat: async () => 'pt-enterprise',
      resolveMachineId: () => 'enterprise-machine',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-enterprise' })
        if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'enterprise-user' })
        if (url.pathname.endsWith('/model/list')) {
          catalogCalls++
          return Response.json({
            assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }],
            byok_enterprise: [{ key: 'ent-model', enable: true, display_name: 'Enterprise Model', source: 'organization' }],
          })
        }
        throw new Error(`unexpected URL: ${url.href}`)
      }) as typeof fetch,
    }),
  )

  assert.deepEqual((await runtime.transport.discoverModels()).map(model => model.id), ['cmodel'])
  assert.equal(runtime.update(Config({ endpointDiscovery: false, includeEnterpriseByok: false })), false)
  assert.equal(runtime.update(Config({ endpointDiscovery: false, includeEnterpriseByok: true })), true)
  assert.deepEqual((await runtime.transport.discoverModels()).map(model => model.id), ['cmodel', 'ent-model'])
  assert.ok(catalogCalls >= 2)
})

const refusalCases = [
  { label: 'first-frame content filter', frames: [{ finish_reason: 'content_filter' }], text: '' },
  { label: 'sensitive finish after text', frames: [{ delta: { content: 'Prefix' } }, { finish_reason: 'sensitive' }], text: 'Prefix' },
  {
    label: 'refusal after complete tool arguments',
    frames: [
      { delta: { content: 'Prefix', tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: '{}' } }] } },
      { finish_reason: 'refusal' },
    ],
    text: 'Prefix',
  },
  { label: 'refusal delta', frames: [{ delta: { refusal: 'Upstream refusal text' } }], text: '' },
]
for (const scenario of refusalCases) {
  test(`COSY transport ends normally on ${scenario.label}`, { timeout: 2_000 }, async () => {
    const sessionId = SessionId('refused-session')
    const notices: string[] = []
    let cancelled = false
    const transport = createQoderTransport({
      region: 'global',
      resolvePat: async () => 'pt-offline',
      resolveMachineId: () => 'offline-machine',
      onModelRefusal: id => notices.push(id),
      fetch: async input => {
        const url = String(input)
        if (url.includes('/exchange')) return Response.json({ token: 'jt-offline' })
        if (url.includes('/userinfo')) return Response.json({ id: 'offline-user' })
        const body = scenario.frames.map(choice => {
          const payload = { statusCodeValue: 200, body: JSON.stringify({ choices: [choice] }) }
          return `data: ${JSON.stringify(payload)}\n\n`
        }).join('')
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode(body)) },
          cancel() { cancelled = true; return new Promise<void>(() => {}) },
        }))
      },
    })
    const assembled = new BlockAssembler()
    for await (const chunk of transport.stream({ ...textRequest(), sessionId })) assembled.push(chunk)
    assert.deepEqual(assembled.finish, { kind: 'stop' })
    assert.deepEqual(assembled.blocks(), scenario.text ? [{ type: 'text', text: scenario.text }] : [])
    assert.deepEqual(notices, [sessionId])
    assert.equal(cancelled, true)
  })
}

test('default transport uses COSY with Zstd compression for large requests', async () => {
  let modelCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-model',
    resolveMachineId: () => 'offline-machine',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return new Response(JSON.stringify({ token: 'jt-model', expires_in: 3600 }))
      if (url.includes('/userinfo')) return new Response(JSON.stringify({ id: 'user-model' }))
      assert.match(url, /algo\/api\/v2\/service\/pro\/sse\/agent_chat_generation/u)
      modelCalls++
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('content-encoding'), 'zstd')
      assert.ok(headers.get('cosy-key'))
      assert.ok(init?.body instanceof Uint8Array)
      const body = JSON.stringify({ choices: [{ delta: { content: 'cosy response' }, finish_reason: 'stop' }] })
      return new Response(`data: ${JSON.stringify({ statusCodeValue: 200, body })}\n\ndata: [DONE]\n\n`)
    }) as typeof fetch,
  })
  let text = ''
  const largeRequest: GenerateOptions = {
    ...textRequest(),
    messages: [createUserMessage({ content: [{ type: 'text', text: 'history '.repeat(2000) }], source: { kind: 'user' } })],
  }
  for await (const chunk of transport.stream(largeRequest)) if (chunk.type === 'text-delta') text += chunk.text
  assert.equal(text, 'cosy response')
  assert.equal(modelCalls, 1)
})

test('COSY SSE parsing completes or fails promptly when the upstream connection stays open', { timeout: 2_000 }, async () => {
  for (const scenario of [
    {
      label: 'normal completion',
      choice: { delta: { content: 'done' }, finish_reason: 'stop' },
      expectError: false,
    },
    {
      label: 'malformed tool call',
      choice: { delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{' } }] }, finish_reason: 'tool_calls' },
      expectError: true,
    },
  ] as const) {
    let cancelled = false
    const transport = createQoderTransport({
      region: 'global',
      resolvePat: async () => 'pt-model',
      resolveMachineId: () => 'offline-machine',
      fetch: async input => {
        const url = String(input)
        if (url.includes('/jobToken/exchange')) return Response.json({ token: 'jt-model', expires_in: 3600 })
        if (url.includes('/userinfo')) return Response.json({ id: 'user-model' })
        const frame = { statusCodeValue: 200, body: JSON.stringify({ choices: [scenario.choice] }) }
        const body = `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode(body)) },
          cancel() { cancelled = true },
        }))
      },
    })
    const run = async () => {
      const assembled = new BlockAssembler()
      for await (const chunk of transport.stream(textRequest())) assembled.push(chunk)
      return assembled
    }
    if (scenario.expectError) {
      await assert.rejects(run, (error: unknown) => error instanceof QoderLlmError && error.code === 'MALFORMED_RESPONSE')
    } else {
      const assembled = await run()
      assert.deepEqual(assembled.finish, { kind: 'stop' })
      assert.deepEqual(assembled.blocks(), [{ type: 'text', text: 'done' }])
    }
    assert.equal(cancelled, true, scenario.label)
  }
})

test('auxiliary calls skip main-turn queue ownership and endpoint pins', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let discoveryCalls = 0
  let captureCalls = 0
  const chatHosts: Array<{ purpose: string; host: string }> = []
  const run = { id: 'main-turn-run' }
  const transport = createQoderTransport({
    region: 'global',
    endpointDiscovery: true,
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => {
      captureCalls++
      return { run, retain: () => true }
    },
    fetch: async input => {
      const url = new URL(String(input))
      if (url.pathname === '/jarv/api/v1/endpoints/public/encoded') {
        discoveryCalls++
        return Response.json({
          inferNodes: discoveryCalls === 1
            ? [{ url: 'https://node-a.qoder.sh', type: 'public', region: '1' }]
            : [{ url: 'https://node-b.qoder.sh', type: 'public', region: '2' }],
        })
      }
      if (url.pathname === '/algo/api/v1/ping') return new Response(null, { status: 204 })
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      if (url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
        chatHosts.push({ purpose: activePurpose, host: url.hostname })
        return new Response('data: [DONE]\n\n')
      }
      throw new Error(`unexpected URL: ${url.href}`)
    },
  })

  let activePurpose = 'conversation'
  const sessionId = 'aux-isolation-session' as GenerateOptions['sessionId']
  await transport.warmupEndpoints?.()
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId })) continue
  assert.equal(captureCalls, 1)

  // Advance past the 5-minute discovery TTL so the next unpinned request sees node-b.
  now += 5 * 60_000 + 1
  for (const purpose of ['auto-review', 'translation', 'session-title', 'timeline-report'] as const) {
    activePurpose = purpose
    for await (const _chunk of transport.stream({
      ...textRequest(),
      sessionId,
      purpose: purpose as GenerateOptions['purpose'],
    })) continue
  }
  await transport.warmupEndpoints?.()

  activePurpose = 'conversation-next'
  for await (const _chunk of transport.stream({ ...textRequest(), sessionId })) continue

  assert.equal(captureCalls, 2)
  assert.equal(chatHosts[0]?.host, 'node-a.qoder.sh')
  // Wait for SWR discovery refresh triggered after TTL expiry to settle on node-b.
  assert.equal(chatHosts.at(-1)?.host, 'node-a.qoder.sh')
  for (const purpose of ['auto-review', 'translation', 'session-title', 'timeline-report'] as const) {
    activePurpose = `${purpose}-after-refresh`
    for await (const _chunk of transport.stream({
      ...textRequest(),
      sessionId,
      purpose: purpose as GenerateOptions['purpose'],
    })) continue
  }
  const afterRefresh = chatHosts.filter(entry => entry.purpose.endsWith('-after-refresh'))
  assert.equal(afterRefresh.length, 4)
  assert.ok(afterRefresh.every(entry => entry.host === 'node-b.qoder.sh'), JSON.stringify(afterRefresh))
})

test('transport-level assertDispatchAllowed rejects auxiliary and session-less calls during unload', async () => {
  let unloading = false
  let fetchCalls = 0
  let hostRunGuardCalls = 0
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-offline',
    resolveMachineId: () => 'offline-machine',
    captureQueueLeaseOwner: () => ({
      run: {
        id: 'main-run',
        assertDispatchAllowed: () => {
          hostRunGuardCalls++
          throw new QoderLlmError('host run guard must not run for auxiliary calls', 'ABORTED')
        },
      },
      retain: () => true,
    }),
    assertDispatchAllowed: () => {
      if (unloading) throw new QoderLlmError('Qoder provider is unloading.', 'ABORTED')
    },
    fetch: async input => {
      fetchCalls++
      const url = new URL(String(input))
      if (url.pathname.endsWith('/jobToken/exchange')) return Response.json({ token: 'jt-offline' })
      if (url.pathname.endsWith('/userinfo')) return Response.json({ id: 'offline-user' })
      return new Response('data: [DONE]\n\n')
    },
  })

  unloading = true
  const isUnloadingError = (error: unknown) =>
    error instanceof QoderLlmError && error.code === 'ABORTED' && error.message === 'Qoder provider is unloading.'
  for (const options of [
    { ...textRequest(), sessionId: 'aux-unload-session' as GenerateOptions['sessionId'], purpose: 'auto-review' as GenerateOptions['purpose'] },
    { ...textRequest(), sessionId: 'aux-unload-session' as GenerateOptions['sessionId'], purpose: 'translation' as GenerateOptions['purpose'] },
    { ...textRequest(), sessionId: undefined },
  ]) {
    await assert.rejects(async () => {
      for await (const _chunk of transport.stream(options)) continue
    }, isUnloadingError)
  }
  await assert.rejects(() => transport.getVideoTask!('video-task-1'), isUnloadingError)
  await assert.rejects(() => transport.getVideoTask!('video-task-1', undefined, 'aux-unload-session'), isUnloadingError)
  assert.equal(fetchCalls, 0)
  assert.equal(hostRunGuardCalls, 0)
})
