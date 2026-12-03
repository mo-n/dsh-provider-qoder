import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { QoderInferenceEndpointDiscovery } from '../src/qoder/transport/endpoint-discovery.ts'
import { qoderDecodeBody, qoderEncodeBody } from '../src/qoder/transport/wire/encoding.ts'

const discoveryUrl = 'https://center.qoder.sh/jarv/api/v1/endpoints/public/encoded'
const node = { url: 'https://api.qoder.sh', region: 3, type: 'public' }
const ping = new URL('/algo/api/v1/ping', node.url).href
const route = { origin: node.url, regionHeader: '3' }

test('Qoder response decoding matches the CLI fixture vectors and validates both Base64 and UTF-8', () => {
  const { vectors } = JSON.parse(readFileSync(new URL('./fixtures/qoder-cli.json', import.meta.url), 'utf8')) as {
    vectors: Array<{ plaintext: string; encoded: string }>
  }
  for (const { plaintext, encoded } of vectors) assert.equal(qoderDecodeBody(encoded), plaintext)
  assert.equal(qoderDecodeBody(qoderEncodeBody('{"model":"地区📡"}')), '{"model":"地区📡"}')
  assert.throws(() => qoderDecodeBody('invalid!~'))
  assert.throws(() => qoderDecodeBody('____$'))
  assert.throws(() => qoderDecodeBody(qoderEncodeBody(Buffer.from([0xff]))))
})

test('Global discovery probes all 5 endpoint roles deduplicated in parallel and strictly requires type public', async () => {
  const calls: Array<[string, string | null]> = []
  let stalledSignal: AbortSignal | null | undefined
  const slowPing = 'https://slow.qoder.sh/algo/api/v1/ping'
  const sharedPing = 'https://center.qoder.sh/algo/api/v1/ping'
  const fastPing = 'https://fast.qoder.sh/algo/api/v1/ping'
  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push([url, headers.get('X-Qoder-Region')])
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    assert.equal(headers.get('authorization'), null)
    assert.equal(init?.method, 'GET')
    if (url === discoveryUrl) {
      return new Response(qoderEncodeBody(JSON.stringify({
        centerNodes: [{ url: 'https://center.qoder.sh', region: 2, type: 'public' }],
        openapiNodes: [
          { url: 'https://openapi.qoder.sh', region: 1 }, // missing type -> rejected
          { url: 'https://private.qoder.sh', region: 1, type: 'private' }, // non-public -> rejected
          { url: 'https://center.qoder.sh', region: 2, type: 'public' }, // deduplicated with centerNodes
        ],
        fastMode: [{ url: 'https://fast.qoder.sh', region: 2, type: 'public' }],
        security: [{ url: 'https://fast.qoder.sh', region: 2, type: 'public' }],
        inferNodes: [
          { ...node, url: 'https://enterprise.qoder.sh', type: 'enterprise' },
          { ...node, url: 'http://api.qoder.sh' },
          { ...node, url: 'https://notqoder.sh' },
          { ...node, url: 'https://qoder.sh.example.net' },
          { ...node, url: 'https://someone@api.qoder.sh' },
          { ...node, url: 'https://api.qoder.sh:8443' },
          { ...node, url: 'https://api.qoder.sh/subpath' },
          { ...node, region: '3\r\nAuthorization: anything' },
          { ...node, region: '' },
          { ...node, region: '3'.repeat(65) },
          { ...node, region: 2 },
          { ...node, region: '2' },
          node,
          { ...node, url: 'https://slow.qoder.sh', region: 1 },
        ],
      })))
    }
    if (url === slowPing) {
      stalledSignal = init?.signal
      return new Promise<Response>(() => {})
    }
    if (url === sharedPing || url === fastPing) return new Response(null, { status: 204 })
    assert.equal(url, ping)
    return new Response(null, { status: headers.get('X-Qoder-Region') === '2' ? 503 : 204 })
  }, { probeTimeoutMs: 50 })

  assert.deepEqual(await endpoints.resolve(), route)
  assert.deepEqual(await endpoints.resolve(undefined, 'openapi'), { origin: 'https://center.qoder.sh', regionHeader: '2' })
  assert.deepEqual(await endpoints.resolve(undefined, 'center'), { origin: 'https://center.qoder.sh', regionHeader: '2' })
  assert.deepEqual(await endpoints.resolve(undefined, 'fastInference'), { origin: 'https://fast.qoder.sh', regionHeader: '2' })
  assert.deepEqual(await endpoints.resolve(undefined, 'securityInference'), { origin: 'https://fast.qoder.sh', regionHeader: '2' })
  // Only 1 ping for center+openapi shared target, 1 for fast+security, and 3 for unique inferNodes candidates.
  assert.equal(calls.filter(([u]) => u === sharedPing).length, 1)
  assert.equal(calls.filter(([u]) => u === fastPing).length, 1)
  assert.equal(stalledSignal?.aborted, true)
  assert.equal(calls.length, 6)
  assert.deepEqual(await endpoints.resolve(), route)
  assert.equal(calls.length, 6)
})

test('China discovery uses gateway discovery URL and enforces .qoder.com.cn allowlist', async () => {
  const cnDiscoveryUrl = 'https://gateway.qoder.com.cn/jarv/api/v1/endpoints/public/encoded'
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    const url = String(input)
    if (url === cnDiscoveryUrl) {
      return Response.json({
        inferNodes: [
          { url: 'https://api3.qoder.sh', region: 3, type: 'public' },
          { url: 'https://cn-infer.qoder.com.cn', region: 'cn-1', type: 'public' },
        ],
        openapiNodes: [{ url: 'https://cn-openapi.qoder.com.cn', region: 'cn-2', type: 'public' }],
      })
    }
    return new Response(null, { status: 204 })
  }, { region: 'china' })

  assert.deepEqual(await endpoints.resolve(), { origin: 'https://cn-infer.qoder.com.cn', regionHeader: 'cn-1' })
  assert.deepEqual(await endpoints.resolve(undefined, 'openapi'), { origin: 'https://cn-openapi.qoder.com.cn', regionHeader: 'cn-2' })
})

test('Non-blocking peek returns static fallback before warmup and uses SWR after expiry', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const secondRefresh = Promise.withResolvers<Response>()
  let refreshes = 0
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    if (String(input) === discoveryUrl) {
      refreshes++
      if (refreshes === 1) return Response.json({ inferNodes: [{ url: 'https://first.qoder.sh', region: 1, type: 'public' }] })
      return secondRefresh.promise
    }
    return new Response(null, { status: 204 })
  })

  // Uninitialized peek returns undefined synchronously and triggers background warmup.
  assert.equal(endpoints.peek('inference'), undefined)
  await endpoints.warmup()
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://first.qoder.sh', regionHeader: '1' })
  assert.equal(refreshes, 1)

  // Expired peek still returns stale healthy endpoint synchronously while refreshing in background.
  now += 5 * 60_000
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://first.qoder.sh', regionHeader: '1' })
  assert.equal(refreshes, 2)
  secondRefresh.resolve(Response.json({ inferNodes: [{ url: 'https://second.qoder.sh', region: 2, type: 'public' }] }))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://second.qoder.sh', regionHeader: '2' })
})

test('Runtime network failure triggers cooldown-throttled reprobe without local eviction', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let refreshes = 0
  let failNodeAPing = false
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    const url = String(input)
    if (url === discoveryUrl) {
      refreshes++
      return Response.json({
        inferNodes: [
          { url: 'https://node-a.qoder.sh', region: 1, type: 'public' },
          { url: 'https://node-b.qoder.sh', region: 2, type: 'public' },
        ],
      })
    }
    if (failNodeAPing && url === 'https://node-a.qoder.sh/algo/api/v1/ping') {
      return new Response(null, { status: 503 })
    }
    return new Response(null, { status: 204 })
  })

  await endpoints.warmup()
  const firstRoute = endpoints.resolveRoute('inference')
  assert.deepEqual(firstRoute.endpoint, { origin: 'https://node-a.qoder.sh', regionHeader: '1' })

  // Transient failure: node-a stays in cache synchronously, background reprobe runs once, and cooldown throttles repeats.
  firstRoute.onNetworkFailure?.()
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://node-a.qoder.sh', regionHeader: '1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refreshes, 2)
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://node-a.qoder.sh', regionHeader: '1' })

  firstRoute.onNetworkFailure?.()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refreshes, 2)

  // Real outage after the 15s cooldown: failing node-a's ping promotes node-b without waiting for the 5-minute TTL.
  now += 15_000
  failNodeAPing = true
  firstRoute.onNetworkFailure?.()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(refreshes, 3)
  assert.deepEqual(endpoints.peek('inference'), { origin: 'https://node-b.qoder.sh', regionHeader: '2' })
})

test('Global discovery keeps healthy backup candidates instead of aborting remaining probes after the first match', async () => {
  const debugLogs: Array<[string, Record<string, unknown>]> = []
  let backupAbortedDuringProbe: boolean | undefined
  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    const url = String(input)
    if (url === discoveryUrl) {
      return Response.json({
        inferNodes: [
          { url: 'https://fast.qoder.sh', region: 1, type: 'public' },
          { url: 'https://backup.qoder.sh', region: 2, type: 'public' },
        ],
      })
    }
    if (url === 'https://backup.qoder.sh/algo/api/v1/ping') {
      await new Promise(resolve => setTimeout(resolve, 15))
      backupAbortedDuringProbe = Boolean(init?.signal?.aborted)
      return new Response(null, { status: backupAbortedDuringProbe ? 503 : 204 })
    }
    return new Response(null, { status: 204 })
  }, {
    probeTimeoutMs: 100,
    logger: {
      debug: (message: string, details?: unknown) => {
        debugLogs.push([message, (details ?? {}) as Record<string, unknown>])
      },
    },
  })

  assert.deepEqual(await endpoints.resolve(), { origin: 'https://fast.qoder.sh', regionHeader: '1' })
  assert.equal(backupAbortedDuringProbe, false)
  const probeLogs = debugLogs.filter(([message]) => message === '[Qoder Endpoint Discovery] Probe completed')
  assert.equal(probeLogs.length, 2)
  assert.equal(probeLogs.every(([, details]) => details.ok === true), true)
  const selectedLog = debugLogs.find(([message]) => message === '[Qoder Endpoint Discovery] Selected inference endpoint')?.[1]
  const topology = selectedLog?.topology as { inference: Array<{ origin: string; regionHeader: string }> }
  assert.deepEqual(topology.inference, [
    { origin: 'https://fast.qoder.sh', regionHeader: '1' },
    { origin: 'https://backup.qoder.sh', regionHeader: '2' },
  ])
})

test('Global discovery selects a healthy later candidate even when earlier candidates stall', { timeout: 1_000 }, async () => {
  const stalledSignals = new Map<string, AbortSignal | null | undefined>()
  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    const url = String(input)
    if (url === discoveryUrl) {
      return Response.json({
        inferNodes: [
          { url: 'https://stall-1.qoder.sh', region: 1, type: 'public' },
          { url: 'https://stall-2.qoder.sh', region: 2, type: 'public' },
          { url: 'https://healthy.qoder.sh', region: 'ap-southeast-1', type: 'public' },
        ],
      })
    }
    if (url.startsWith('https://stall-')) {
      stalledSignals.set(url, init?.signal)
      return new Promise<Response>(() => {})
    }
    assert.equal(url, 'https://healthy.qoder.sh/algo/api/v1/ping')
    return new Response(null, { status: 204 })
  }, { probeTimeoutMs: 50 })

  assert.deepEqual(await endpoints.resolve(), {
    origin: 'https://healthy.qoder.sh',
    regionHeader: 'ap-southeast-1',
  })
  assert.equal(stalledSignals.get('https://stall-1.qoder.sh/algo/api/v1/ping')?.aborted, true)
  assert.equal(stalledSignals.get('https://stall-2.qoder.sh/algo/api/v1/ping')?.aborted, true)
})

test('Global discovery accepts plain JSON and refreshes an expired selection on demand', async t => {
  let now = 1_000_000
  let refreshes = 0
  t.mock.method(Date, 'now', () => now)
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    if (String(input) === discoveryUrl) {
      refreshes++
      return Response.json({ inferNodes: [{ ...node, region: refreshes }] })
    }
    assert.equal(String(input), ping)
    return new Response(null, { status: 204 })
  })

  assert.deepEqual(await endpoints.resolve(), { ...route, regionHeader: '1' })
  now += 299_999
  assert.deepEqual(await endpoints.resolve(), { ...route, regionHeader: '1' })
  now++
  assert.equal(refreshes, 1)
  assert.deepEqual(await endpoints.resolve(), { ...route, regionHeader: '2' })
  assert.equal(refreshes, 2)
})

test('Global discovery returns no endpoint on malformed or unreachable responses', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const responses = [
    new Response(undefined, { status: 503 }),
    new Response('this is not encoded JSON'),
    new Response('too large', { headers: { 'content-length': '99999999' } }),
    Response.json({ inferNodes: null }),
    Response.json({ inferNodes: [node] }),
  ]
  let probes = 0
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    if (String(input) === discoveryUrl) return responses.shift()!
    assert.equal(String(input), ping)
    probes++
    throw new Error('not reachable')
  })

  for (let remaining = responses.length; remaining > 0; remaining--) {
    assert.equal(await endpoints.resolve(), undefined)
    now += 15_000
  }
  assert.equal(responses.length, 0)
  assert.equal(probes, 1)
})

test('Global discovery caches failure briefly and retries only when requested after expiry', async t => {
  let now = 1_000_000
  let refreshes = 0
  t.mock.method(Date, 'now', () => now)
  const endpoints = new QoderInferenceEndpointDiscovery(async input => {
    if (String(input) === discoveryUrl) {
      refreshes++
      return refreshes === 1 ? new Response(null, { status: 503 }) : Response.json({ inferNodes: [node] })
    }
    assert.equal(String(input), ping)
    return new Response(null, { status: 204 })
  })

  assert.equal(await endpoints.resolve(), undefined)
  now += 14_999
  assert.equal(await endpoints.resolve(), undefined)
  now++
  assert.equal(refreshes, 1)
  assert.deepEqual(await endpoints.resolve(), route)
  assert.equal(refreshes, 2)
})

test('Global discovery shares refreshes and only cancels when the last waiter leaves', async () => {
  const pending = Promise.withResolvers<Response>()
  let upstreamSignal: AbortSignal | null | undefined
  let refreshes = 0
  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    if (String(input) === discoveryUrl) {
      upstreamSignal = init?.signal
      refreshes++
      if (refreshes === 1) return pending.promise
      return Response.json({ inferNodes: [node] })
    }
    return new Response(null, { status: 204 })
  })

  const first = new AbortController()
  const second = new AbortController()
  const firstResult = endpoints.resolve(first.signal)
  const secondResult = endpoints.resolve(second.signal)
  assert.equal(refreshes, 1)
  first.abort()
  await assert.rejects(firstResult, { code: 'ABORTED' })
  assert.equal(upstreamSignal?.aborted, false)
  second.abort()
  await assert.rejects(secondResult, { code: 'ABORTED' })
  assert.equal(upstreamSignal?.aborted, true)

  const thirdResult = endpoints.resolve()
  assert.equal(refreshes, 2)
  pending.resolve(Response.json({ inferNodes: [{ ...node, region: 1 }] }))
  assert.deepEqual(await thirdResult, route)
  assert.deepEqual(await endpoints.resolve(), route)
  assert.equal(refreshes, 2)
})

test('Global discovery observes synchronous caller cancellation during startup', { timeout: 1_000 }, async () => {
  const caller = new AbortController()
  const pending = Promise.withResolvers<Response>()
  let firstSignal: AbortSignal | null | undefined
  let refreshes = 0
  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    if (String(input) === discoveryUrl) {
      if (++refreshes === 1) {
        firstSignal = init?.signal
        caller.abort()
        return pending.promise
      }
      return Response.json({ inferNodes: [node] })
    }
    return new Response(null, { status: 204 })
  })

  await assert.rejects(endpoints.resolve(caller.signal), { code: 'ABORTED' })
  assert.equal(firstSignal?.aborted, true)
  pending.resolve(new Response(null, { status: 503 }))
  assert.deepEqual(await endpoints.resolve(), route)
  assert.equal(refreshes, 2)
})

test('Global discovery emits redacted debug logs across selection, caching, and fallback', async () => {
  const debugLogs: Array<[string, Record<string, unknown>]> = []
  const logger = {
    debug: (message: string, details?: unknown) => {
      debugLogs.push([message, (details ?? {}) as Record<string, unknown>])
    },
  }
  const encodedPayload = {
    openapiNodes: [{ url: 'https://openapi.qoder.sh', region: 1 }],
    inferNodes: [{ ...node, region: 2 }, node],
  }
  const decodedJson = JSON.stringify(encodedPayload)
  const encodedBody = qoderEncodeBody(decodedJson)

  const endpoints = new QoderInferenceEndpointDiscovery(async (input, init) => {
    const url = String(input)
    if (url === discoveryUrl) return new Response(encodedBody)
    assert.equal(url, ping)
    return new Response(null, { status: new Headers(init?.headers).get('X-Qoder-Region') === '2' ? 503 : 204 })
  }, logger)

  assert.deepEqual(await endpoints.resolve(), route)
  assert.deepEqual(await endpoints.resolve(), route)
  assert.deepEqual(debugLogs.map(([message]) => message), [
    '[Qoder Endpoint Discovery] Fetching public endpoints',
    '[Qoder Endpoint Discovery] Public endpoints response received',
    '[Qoder Endpoint Discovery] Parsed endpoint candidates',
    '[Qoder Endpoint Discovery] Probe completed',
    '[Qoder Endpoint Discovery] Probe completed',
    '[Qoder Endpoint Discovery] Selected inference endpoint',
    '[Qoder Endpoint Discovery] Using cached result',
  ])
  assert.equal(debugLogs[1]?.[1].status, 200)
  assert.equal(debugLogs[1]?.[1].rawBody, encodedBody)
  assert.equal(debugLogs[2]?.[1].encoding, 'qoder-encoded')
  assert.equal(debugLogs[2]?.[1].decodedBody, decodedJson)
  assert.deepEqual(debugLogs[2]?.[1].payload, encodedPayload)
  assert.deepEqual((debugLogs[2]?.[1].eligibleEndpoints as { inference: unknown[] }).inference, [{ origin: node.url, regionHeader: '2' }, route])
  const probeLogs = debugLogs.filter(([message]) => message === '[Qoder Endpoint Discovery] Probe completed')
  assert.equal(probeLogs.length, 2)
  const failedProbe = probeLogs.find(([, details]) => details.regionHeader === '2')?.[1]
  const okProbe = probeLogs.find(([, details]) => details.regionHeader === '3')?.[1]
  assert.equal(failedProbe?.status, 503)
  assert.equal(failedProbe?.ok, false)
  assert.equal(okProbe?.status, 204)
  assert.equal(okProbe?.ok, true)
  assert.equal(debugLogs[5]?.[1].origin, node.url)
  assert.equal(debugLogs[5]?.[1].regionHeader, '3')
  assert.equal(debugLogs[6]?.[1].fallback, false)

  const failureLogs: Array<[string, Record<string, unknown>]> = []
  const plainPayload = { inferNodes: [node] }
  const plainBody = JSON.stringify(plainPayload)
  const failing = new QoderInferenceEndpointDiscovery(async input => {
    if (String(input) === discoveryUrl) return Response.json(plainPayload)
    throw new Error('connect failed with Bearer jt-secret-token')
  }, {
    debug: (message: string, details?: unknown) => {
      failureLogs.push([message, (details ?? {}) as Record<string, unknown>])
    },
  })

  assert.equal(await failing.resolve(), undefined)
  assert.equal(await failing.resolve(), undefined)
  assert.deepEqual(failureLogs.map(([message]) => message), [
    '[Qoder Endpoint Discovery] Fetching public endpoints',
    '[Qoder Endpoint Discovery] Public endpoints response received',
    '[Qoder Endpoint Discovery] Parsed endpoint candidates',
    '[Qoder Endpoint Discovery] Probe failed',
    '[Qoder Endpoint Discovery] Falling back to static endpoint',
    '[Qoder Endpoint Discovery] Using cached result',
  ])
  assert.equal(failureLogs[1]?.[1].rawBody, plainBody)
  assert.equal(failureLogs[2]?.[1].encoding, 'json')
  assert.deepEqual(failureLogs[2]?.[1].payload, plainPayload)
  assert.match(String((failureLogs[3]?.[1].error as { message?: string }).message), /Bearer \[REDACTED\]/)
  assert.equal(failureLogs[4]?.[1].reason, 'no_reachable_candidate')
  assert.equal(failureLogs[5]?.[1].fallback, true)
})
