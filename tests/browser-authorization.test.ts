import { deferred, mockTime, nextTurn } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { QoderBrowserAuthorization } from '../src/qoder/transport/browser-authorization.ts'
import { QoderBrowserAuthorizationManager, browserAuthorizationKey } from '../src/dsh/browser-authorization.ts'
import { createQoderTransport } from '../src/qoder/transport/index.ts'
import type { QoderAuthorizationTransport, QoderBrowserGrant } from '../src/qoder/authorization.ts'
import type { QoderRegion } from '../src/qoder/region.ts'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'

const json = (value: unknown) => new Response(JSON.stringify(value))
function grant(region: QoderRegion = 'global', id: string = region): QoderBrowserGrant {
  return { id, region, credentials: { userID: id, name: `Subscriber ${id}`, email: `${id}@example.test`,
    authToken: `device-${id}`, machineID: 'test-machine' }, refreshToken: `refresh-${id}`, expiresAt: Date.now() + 3_600_000 }
}

/** Serialized, clone-on-read durable store shared by restarted managers. */
function storage() {
  const records = new Map<string, CredentialRecord>()
  const locks = new Map<string, Promise<unknown>>()
  let failWrites = false
  let writable = true
  let beforeCommit: (() => Promise<void>) | undefined
  const provider = {
    resolve: async () => ({ value: 'saved-pat', source: 'file' }),
    describeRecord: async () => ({ configured: true, writable }),
    readRecord: async (key: string) => structuredClone(records.get(key)),
    modifyRecord: (key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) => {
      const promise = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const next = await mutate(structuredClone(records.get(key)))
        if (next !== undefined) {
          assert.deepEqual(next, JSON.parse(JSON.stringify(next)), 'credential records must survive a JSON round trip, as required by credentials-local')
          await beforeCommit?.()
          if (failWrites || !writable) throw new Error('mock disk unavailable')
          records.set(key, structuredClone(next))
        }
        return structuredClone(records.get(key))
      })
      locks.set(key, promise)
      return promise
    },
  } as unknown as CredentialProvider
  return { provider, records,
    seed(value: QoderBrowserGrant) { records.set(browserAuthorizationKey(value.region), { kind: 'grant', payload: { version: 1, method: 'browser', grant: value } }) },
    fail(value: boolean) { failWrites = value }, readonly() { writable = false },
    beforeCommit(callback?: () => Promise<void>) { beforeCommit = callback },
  }
}
function fixture(store = storage(), refresh?: QoderAuthorizationTransport['refresh'], preparation?: Promise<void>) {
  const completions = new Map<QoderRegion, ReturnType<typeof deferred<QoderBrowserGrant>>>()
  let begins = 0
  const manager = new QoderBrowserAuthorizationManager({ credentials: store.provider, changed: () => {},
    transport: region => ({
      begin: async () => {
        begins++
        await preparation
        const done = deferred<QoderBrowserGrant>()
        completions.set(region, done)
        return { url: `https://${region === 'china' ? 'qoder.cn' : 'qoder.com'}/device/selectAccounts?challenge=test`,
          expiresAt: Date.now() + 300_000, complete: () => done.promise }
      },
      refresh: refresh ?? (async value => value),
    }),
  })
  return { store, manager, completions, begins: () => begins,
    async finish(region: QoderRegion, value = grant(region)) { completions.get(region)!.resolve(value); await nextTurn() },
  }
}

test('browser device flow binds PKCE to the website, polls 404, verifies identity and returns region-scoped credentials', async t => {
  const time = mockTime(t)
  for (const region of ['global', 'china'] as const) {
    let website!: URL
    let polls = 0
    const auth = new QoderBrowserAuthorization({ region, pollIntervalMs: 1000, resolveMachineId: async () => 'bound-machine',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        assert.equal(url.hostname, region === 'china' ? 'openapi.qoder.com.cn' : 'openapi.qoder.sh')
        if (url.pathname.endsWith('/poll')) {
          assert.equal(url.searchParams.get('nonce'), website.searchParams.get('nonce'))
          const verifier = url.searchParams.get('verifier')!
          assert.equal(createHash('sha256').update(verifier).digest('base64url'), website.searchParams.get('challenge'))
          return ++polls === 1 ? new Response('', { status: 404 })
            : json({ token: 'device-test', refresh_token: 'refresh-test', expires_in: 3600, refresh_token_expires_in: 30 * 86400 })
        }
        assert.equal(url.pathname, '/api/v1/userinfo')
        return json({ id: 'verified-id', name: 'Verified subscriber', email: 'verified@example.test' })
      }) as typeof fetch,
    })
    const flow = await auth.begin(new AbortController().signal)
    website = new URL(flow.url)
    assert.equal(website.origin, region === 'china' ? 'https://qoder.cn' : 'https://qoder.com')
    assert.equal(website.searchParams.get('machine_id'), 'bound-machine')
    assert.equal(website.searchParams.get('challenge_method'), 'S256')
    assert.equal(website.searchParams.has('verifier'), false)
    const pending = flow.complete()
    await nextTurn() // A consumed 404 response arms the polling delay.
    time.tick(999)
    assert.equal(polls, 1)
    time.tick(1)
    const result = await pending
    assert.equal(result.region, region)
    assert.equal(result.credentials.userID, 'verified-id')
    assert.equal(result.credentials.machineID, 'bound-machine')
    assert.equal(result.refreshToken, 'refresh-test')
    assert.ok(result.refreshExpiresAt! > result.expiresAt)
    assert.ok(result.refreshExpiresAt! > Date.now() + 29 * 86_400_000, 'multi-day refresh lifetimes are seconds, not milliseconds')
    assert.equal(polls, 2)
  }
})

test('browser refresh keeps the bound machine ID and fills it for an older grant', async () => {
  let resolutions = 0
  const requestIds: string[] = []
  const authorization = new QoderBrowserAuthorization({
    region: 'china',
    resolveMachineId: async () => { resolutions++; return 'china-machine' },
    fetch: async (_input, init) => {
      requestIds.push(JSON.parse(String(init?.body)).machine_id)
      return json({ token: 'new-device', refresh_token: 'new-refresh' })
    },
  })
  const existing = grant('china')
  const refreshed = await authorization.refresh(existing, undefined, existing.credentials.authToken)
  assert.equal(refreshed.credentials.machineID, 'test-machine')
  assert.equal(resolutions, 0)
  const legacy = { ...existing, credentials: { ...existing.credentials, machineID: undefined } }
  const upgraded = await authorization.refresh(legacy, undefined, legacy.credentials.authToken)
  assert.equal(upgraded.credentials.machineID, 'china-machine')
  assert.equal(resolutions, 1)
  assert.deepEqual(requestIds, ['test-machine', 'china-machine'])
})

test('browser polling cancellation, timeout and malformed responses never expose verifier or provider bodies', async t => {
  const time = mockTime(t)
  const controller = new AbortController()
  const cancelledAuth = new QoderBrowserAuthorization({ region: 'global', pollIntervalMs: 1, resolveMachineId: () => 'test',
    fetch: (async () => { controller.abort(); throw new Error('sensitive URL') }) as typeof fetch })
  const flow = await cancelledAuth.begin(controller.signal)
  await assert.rejects(flow.complete(), (error: QoderLlmError) => error.code === 'ABORTED' && !error.message.includes('sensitive'))
  const timeoutAuth = new QoderBrowserAuthorization({ region: 'global', loginTimeoutMs: 5, pollIntervalMs: 1, resolveMachineId: () => 'test',
    fetch: (async () => new Response('', { status: 404 })) as typeof fetch })
  let settled = false
  const rejected = assert.rejects((await timeoutAuth.begin(new AbortController().signal)).complete(), (error: QoderLlmError) => error.code === 'TIMEOUT').then(() => { settled = true })
  await nextTurn()
  time.tick(4)
  await nextTurn()
  assert.equal(settled, false)
  time.tick(1)
  await rejected
  const badAuth = new QoderBrowserAuthorization({ region: 'global', resolveMachineId: () => 'test',
    fetch: (async () => new Response('private-provider-body')) as typeof fetch })
  await assert.rejects((await badAuth.begin(new AbortController().signal)).complete(), (error: QoderLlmError) => error.code === 'MALFORMED_RESPONSE' && !error.message.includes('private'))
})

test('device renewal is lazy, rotates both tokens, preserves subscriber identity and uses the matching region', async () => {
  let calls = 0
  const auth = new QoderBrowserAuthorization({ region: 'china', fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls++
    assert.equal(String(input), 'https://openapi.qoder.com.cn/api/v1/deviceToken/refresh')
    assert.deepEqual(JSON.parse(String(init?.body)), { refresh_token: 'refresh-china', machine_id: 'test-machine' })
    return json({ device_token: 'rotated-device', refresh_token: 'rotated-refresh', expires_in: 3600 })
  }) as typeof fetch })
  const original = grant('china')
  assert.equal(await auth.refresh(original), original)
  assert.equal(calls, 0)
  const rotated = await auth.refresh(original, undefined, original.credentials.authToken)
  assert.equal(rotated.credentials.authToken, 'rotated-device')
  assert.equal(rotated.refreshToken, 'rotated-refresh')
  assert.equal(rotated.credentials.userID, original.credentials.userID)
  assert.equal(rotated.id, original.id)
  assert.equal(calls, 1)
})

test('shared login persists JSON-only credentials, excludes secrets from views and survives restart', async () => {
  const preparation = deferred<void>()
  const f = fixture(storage(), undefined, preparation.promise)
  assert.equal((await f.manager.describe('global')).method, 'pat')
  const starting = Promise.all([f.manager.begin('global'), f.manager.begin('global')])
  await nextTurn()
  assert.equal(f.begins(), 1)
  preparation.resolve()
  const [first, concurrent] = await starting
  assert.equal(first.attempt?.url, 'https://qoder.com/device/selectAccounts?challenge=test')
  assert.deepEqual(concurrent.attempt, first.attempt)
  const value = grant()
  value.refreshExpiresAt = undefined
  value.credentials.organizationId = undefined
  value.credentials.organizationTags = undefined
  await f.finish('global', value)
  const view = await f.manager.describe('global')
  assert.equal(view.attempt?.phase, 'complete')
  assert.equal(view.configured, true)
  assert.equal(view.method, 'browser')
  assert.equal(view.profile?.id, 'global')
  assert.doesNotMatch(JSON.stringify(view), /device-global|refresh-global|authToken|refreshToken|machineID/)
  await f.manager.dispose()
  const restarted = fixture(f.store)
  const lease = await restarted.manager.lease('global')
  assert.equal((await lease!.resolve()).authToken, 'device-global')
  assert.equal((await restarted.manager.describe('china')).method, 'pat')
  await restarted.manager.dispose()
})

test('late completion after cancellation cannot replace the previous subscriber or another region', async () => {
  const f = fixture()
  f.store.seed(grant('global', 'previous'))
  await f.manager.begin('global')
  const cancelling = f.manager.cancel('global')
  await f.finish('global', grant('global', 'late'))
  await cancelling
  assert.equal((await f.manager.describe('global')).profile?.id, 'previous')
  assert.equal((await f.manager.describe('global')).attempt?.phase, 'cancelled')
  assert.equal((await f.manager.describe('china')).profile, undefined)
  await f.manager.dispose()
})

test('failed login persistence preserves the prior authorization', async () => {
  const f = fixture()
  f.store.seed(grant('global', 'previous'))
  await f.manager.begin('global')
  f.store.fail(true)
  await f.finish('global', grant('global', 'replacement'))
  assert.equal((await f.manager.describe('global')).profile?.id, 'previous')
  assert.equal((await f.manager.describe('global')).attempt?.phase, 'failed')
  assert.equal((await f.manager.describe('global')).attempt?.failure, 'storage')
  await f.manager.dispose()
})

test('cancellation while the store is committing restores the prior authorization', async () => {
  const f = fixture()
  f.store.seed(grant('global', 'previous'))
  const committing = deferred<void>()
  const release = deferred<void>()
  f.store.beforeCommit(async () => { committing.resolve(); await release.promise })
  await f.manager.begin('global')
  f.completions.get('global')!.resolve(grant('global', 'replacement'))
  await committing.promise
  const cancelled = f.manager.cancel('global')
  f.store.beforeCommit(undefined)
  release.resolve()
  await cancelled
  assert.equal((await f.manager.describe('global')).profile?.id, 'previous')
  await f.manager.dispose()
})

test('concurrent rejections serialize one rotation, and another process reuses the saved token', async () => {
  const store = storage()
  const original = grant()
  store.seed(original)
  let rotations = 0
  const refresh: QoderAuthorizationTransport['refresh'] = async (value, _signal, rejected) => {
    if (rejected !== value.credentials.authToken) return value
    rotations++
    await nextTurn()
    return { ...value, credentials: { ...value.credentials, authToken: 'rotated-device' }, refreshToken: 'rotated-refresh' }
  }
  const first = fixture(store, refresh)
  const second = fixture(store, refresh)
  const a = (await first.manager.lease('global'))!
  const b = (await second.manager.lease('global'))!
  const results = await Promise.all([a.resolve(undefined, original.credentials.authToken), b.resolve(undefined, original.credentials.authToken)])
  assert.equal(rotations, 1)
  assert.ok(results.every(value => value.authToken === 'rotated-device'))
  await first.manager.dispose()
  await second.manager.dispose()
})

test('rotated credentials survive a failed write in memory and are saved on next use without rotating again', async () => {
  const original = grant()
  let rotations = 0
  const f = fixture(storage(), async (value, _signal, rejected) => {
    if (rejected !== value.credentials.authToken) return value
    rotations++
    return { ...value, credentials: { ...value.credentials, authToken: 'new-device' }, refreshToken: 'new-refresh' }
  })
  f.store.seed(original)
  const lease = (await f.manager.lease('global'))!
  f.store.fail(true)
  assert.equal((await lease.resolve(undefined, original.credentials.authToken)).authToken, 'new-device')
  assert.equal((await f.manager.describe('global')).unsaved, true)
  f.store.fail(false)
  assert.equal((await lease.resolve()).authToken, 'new-device')
  assert.equal((await f.manager.describe('global')).unsaved, false)
  assert.equal(rotations, 1)
  const restarted = fixture(f.store)
  assert.equal((await (await restarted.manager.lease('global'))!.resolve()).authToken, 'new-device')
  await restarted.manager.dispose()
  await f.manager.dispose()
})

test('logout fences stale refresh and does not silently fall back to a saved PAT, including after restart', async () => {
  const f = fixture()
  f.store.seed(grant())
  const lease = (await f.manager.lease('global'))!
  await f.manager.select('global', 'none')
  assert.deepEqual(await f.store.provider.readRecord(browserAuthorizationKey('global')), {
    kind: 'grant', payload: { version: 1, method: 'none' },
  })
  await assert.rejects(lease.resolve(undefined, 'device-global'), (error: QoderLlmError) => error.code === 'ABORTED')
  await assert.rejects(f.manager.lease('global'), (error: QoderLlmError) => error.code === 'MISSING_CREDENTIAL')
  const restarted = fixture(f.store)
  await assert.rejects(restarted.manager.lease('global'), (error: QoderLlmError) => error.code === 'MISSING_CREDENTIAL')
  assert.equal((await restarted.manager.select('global', 'pat')).method, 'pat')
  assert.equal(await restarted.manager.lease('global'), undefined)
  await f.manager.dispose()
  await restarted.manager.dispose()
})

test('transient refresh failures retain authorization while explicit invalidation requires sign-in', async () => {
  let code = 'TRANSPORT'
  const f = fixture(storage(), async () => { throw new QoderLlmError('mock refresh failure', code) })
  f.store.seed(grant())
  const lease = (await f.manager.lease('global'))!
  await assert.rejects(lease.resolve(undefined, 'device-global'))
  assert.equal((await f.manager.describe('global')).expired, false)
  code = 'AUTH'
  await assert.rejects(lease.resolve(undefined, 'device-global'))
  assert.equal((await f.manager.describe('global')).expired, true)
  await assert.rejects(f.manager.lease('global'), (error: QoderLlmError) => error.code === 'AUTH')
  const restarted = fixture(f.store)
  await assert.rejects(restarted.manager.lease('global'), (error: QoderLlmError) => error.code === 'AUTH')
  await restarted.manager.select('global', 'pat')
  assert.equal((await restarted.manager.describe('global')).configured, true)
  assert.equal((await restarted.manager.describe('global')).expired, false)
  await restarted.manager.dispose()
  await f.manager.dispose()
})

test('read-only stores cannot start authorization, and a corrupt record never falls back to PAT', async () => {
  const f = fixture()
  f.store.readonly()
  await assert.rejects(f.manager.begin('global'), /read-only/)
  assert.equal(f.begins(), 0)
  f.store.records.set(browserAuthorizationKey('global'), { kind: 'grant', payload: { version: 99, method: 'browser' } })
  await assert.rejects(f.manager.lease('global'), /invalid/)
  assert.equal((await f.manager.describe('global')).configured, false)
  await f.manager.dispose()
})

test('a previously saved fresh authorization can still be used when the credential store becomes read-only', async () => {
  const f = fixture()
  f.store.seed(grant())
  f.store.readonly()
  const lease = (await f.manager.lease('global'))!
  assert.equal((await lease.resolve()).authToken, 'device-global')
  await f.manager.dispose()
})

test('region changes fence a login delayed by the writability check and cancel an already waiting login', async () => {
  const f = fixture()
  const original = f.store.provider.describeRecord.bind(f.store.provider)
  const release = deferred<void>()
  f.store.provider.describeRecord = async key => { await release.promise; return original(key) }
  const starting = f.manager.begin('global')
  f.manager.activateRegion('china')
  release.resolve()
  await assert.rejects(starting, (error: QoderLlmError) => error.code === 'ABORTED')
  assert.equal(f.begins(), 0)
  f.manager.activateRegion('global')
  await f.manager.begin('global')
  f.manager.activateRegion('china')
  await f.finish('global')
  assert.equal((await f.manager.describe('global')).method, 'pat')
  assert.equal((await f.manager.describe('global')).attempt?.phase, 'cancelled')
  await f.manager.dispose()
})

test('caller cancellation during the refresh HTTP exchange does not discard the rotated tokens', async () => {
  const controller = new AbortController()
  const started = deferred<AbortSignal>()
  const response = deferred<Response>()
  const auth = new QoderBrowserAuthorization({ region: 'global', fetch: (async (_input, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    return Promise.race([response.promise, new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })])
  }) as typeof fetch })
  const f = fixture(storage(), auth.refresh.bind(auth))
  f.store.seed(grant())
  const lease = (await f.manager.lease('global'))!
  const resolving = lease.resolve(controller.signal, 'device-global')
  const rejected = assert.rejects(resolving, (error: QoderLlmError) => error.code === 'ABORTED')
  const requestSignal = await started.promise
  controller.abort()
  // Upstream has accepted the rotation, but its response has not reached DSH yet.
  const requestWasAborted = requestSignal.aborted
  response.resolve(json({ device_token: 'rotated-after-cancel', refresh_token: 'rotated-refresh', expires_in: 3600 }))
  await rejected
  assert.equal(requestWasAborted, false)
  const saved = await f.store.provider.readRecord(browserAuthorizationKey('global'))
  assert.equal((saved as { payload: { grant: QoderBrowserGrant } }).payload.grant.credentials.authToken, 'rotated-after-cancel')
  assert.equal((saved as { payload: { grant: QoderBrowserGrant } }).payload.grant.refreshToken, 'rotated-refresh')
  await f.manager.dispose()
})

test('an existing operation keeps its subscriber after replacement while new operations use the replacement', async () => {
  const f = fixture()
  f.store.seed(grant('global', 'first'))
  const old = (await f.manager.lease('global'))!
  await f.manager.begin('global')
  await f.finish('global', grant('global', 'second'))
  assert.equal((await old.resolve()).userID, 'first')
  assert.equal((await (await f.manager.lease('global'))!.resolve()).userID, 'second')
  await assert.rejects(old.resolve(undefined, 'device-first'), (error: QoderLlmError) => error.code === 'ABORTED')
  await f.manager.dispose()
})

test('browser credentials power model discovery and account reads without PAT exchange, recovering one authentication rejection', async () => {
  const store = storage()
  store.seed(grant())
  let rotations = 0
  const f = fixture(store, async (value, _signal, rejected) => {
    if (rejected !== value.credentials.authToken) return value
    rotations++
    return { ...value, credentials: { ...value.credentials, authToken: 'renewed-device' } }
  })
  let modelCalls = 0
  const transport = createQoderTransport({ region: 'global', resolvePat: async () => { throw new Error('PAT must not be read') },
    resolveCredential: signal => f.manager.lease('global', signal),
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/model/list')) return ++modelCalls === 1 ? new Response('', { status: 401 }) : json({ assistant: [{ key: 'cmodel', enable: true, display_name: 'Cantus' }] })
      if (url.includes('/quota/usage')) return json({ userQuota: { total: 10, used: 1 } })
      if (url.includes('/user/plan') || url.includes('/user/status')) return json({})
      throw new Error('Unexpected upstream route')
    }) as typeof fetch })
  assert.equal((await transport.discoverModels())[0].id, 'cmodel')
  assert.equal(rotations, 1)
  assert.equal((await transport.readAccount()).profile.id, 'global')
  await f.manager.dispose()
})

test('browser authorization streams model output and retries a pre-stream rejection with rotated credentials and the same body', async () => {
  const f = fixture(storage(), async (value, _signal, rejected) => rejected === value.credentials.authToken
    ? { ...value, credentials: { ...value.credentials, authToken: 'renewed-for-chat' } } : value)
  f.store.seed(grant())
  const bodies: string[] = []
  const transport = createQoderTransport({ region: 'global', resolvePat: async () => { throw new Error('Unexpected PAT resolution') },
    resolveCredential: signal => f.manager.lease('global', signal),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.match(String(input), /agent_chat_generation/)
      bodies.push(String(init?.body))
      return bodies.length === 1 ? new Response('', { status: 401 }) : new Response(
        [{ choices: [{ delta: { content: 'browser-authorized output' }, finish_reason: 'stop' }] }, '[DONE]']
          .map(body => `data: ${JSON.stringify({ statusCodeValue: 200, body: typeof body === 'string' ? body : JSON.stringify(body) })}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }) as typeof fetch,
  })
  const chunks = []
  const request: GenerateOptions = { provider: 'dsh-provider-qoder', model: 'cmodel', messages: [
    createUserMessage({ content: [{ type: 'text', text: 'offline test' }], source: { kind: 'user' } }),
  ] }
  for await (const chunk of transport.stream(request, { id: 'cmodel', name: 'Cantus' })) chunks.push(chunk)
  assert.match(JSON.stringify(chunks), /browser-authorized output/)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  await f.manager.dispose()
})

test('browser authorization forwards explicit machineToken across selectAccounts, poll, userinfo and refresh', async () => {
  let pollUrl!: URL
  let userInfoUrl!: URL
  let refreshBody: Record<string, unknown> = {}
  const auth = new QoderBrowserAuthorization({
    region: 'global',
    resolveMachineId: async () => 'browser-machine',
    resolveMachineToken: async () => '  umid-browser-token  ',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/deviceToken/poll')) {
        pollUrl = url
        return json({ token: 'device-1', refresh_token: 'refresh-1', expires_in: 3600 })
      }
      if (url.pathname.endsWith('/userinfo')) {
        userInfoUrl = url
        return json({ id: 'user-browser', name: 'Browser User', email: 'b@example.test' })
      }
      if (url.pathname.endsWith('/deviceToken/refresh')) {
        refreshBody = JSON.parse(String(init?.body))
        return json({ device_token: 'device-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  const flow = await auth.begin(new AbortController().signal)
  const website = new URL(flow.url)
  assert.equal(website.searchParams.get('machine_token'), 'umid-browser-token')

  const initial = await flow.complete()
  assert.equal(pollUrl.searchParams.get('machine_token'), 'umid-browser-token')
  assert.equal(userInfoUrl.searchParams.get('machine_token'), 'umid-browser-token')
  assert.equal(initial.credentials.machineToken, 'umid-browser-token')

  const rotated = await auth.refresh(initial, undefined, initial.credentials.authToken)
  assert.deepEqual(refreshBody, {
    refresh_token: 'refresh-1',
    machine_id: 'browser-machine',
    machine_token: 'umid-browser-token',
  })
  assert.equal(rotated.credentials.machineToken, 'umid-browser-token')
})

test('browser authorization carries the UMID triplet through login, persistence and device token rotation', async () => {
  const identity = { machineToken: 'umid-token', machineType: '8', machineCode: 'umid-code' }
  const params = { machine_token: 'umid-token', machine_type: '8', machine_code: 'umid-code' }
  let resolutions = 0
  const checkParams = (url: URL) => {
    for (const [key, value] of Object.entries(params)) assert.equal(url.searchParams.get(key), value)
  }
  const auth = new QoderBrowserAuthorization({
    region: 'global',
    resolveMachineId: () => 'bound-machine-id',
    resolveMachineIdentity: () => { resolutions++; return identity },
    fetch: async (input, init) => {
      const url = new URL(String(input))
      switch (url.pathname) {
        case '/api/v1/deviceToken/poll':
          checkParams(url)
          return json({ token: 'device-1', refresh_token: 'refresh-1' })
        case '/api/v1/userinfo':
          checkParams(url)
          return json({ id: 'subscriber' })
        case '/api/v1/deviceToken/refresh':
          assert.deepEqual(JSON.parse(String(init?.body)), {
            refresh_token: 'refresh-1', machine_id: 'bound-machine-id', ...params,
          })
          return json({ device_token: 'device-2', refresh_token: 'refresh-2' })
        default: throw new Error('Unexpected mocked route')
      }
    },
  })
  const f = fixture()
  await f.manager.begin('global')
  const flow = await auth.begin(new AbortController().signal)
  checkParams(new URL(flow.url))
  await f.finish('global', await flow.complete())
  await f.manager.dispose()

  const restarted = fixture(f.store, auth.refresh.bind(auth))
  const lease = (await restarted.manager.lease('global'))!
  const initial = await lease.resolve()
  const rotated = await lease.resolve(undefined, initial.authToken)
  for (const credentials of [initial, rotated]) {
    const { machineToken, machineType, machineCode, machineID } = credentials
    assert.deepEqual({ machineToken, machineType, machineCode }, identity)
    assert.equal(machineID, 'bound-machine-id')
  }
  assert.equal(rotated.authToken, 'device-2')
  assert.equal(resolutions, 1)
  await restarted.manager.dispose()
})

test('browser begin and refresh honor abort and timeout when resolveMachineToken stalls', async t => {
  const time = mockTime(t)
  const pendingAuth = new QoderBrowserAuthorization({
    region: 'global',
    loginTimeoutMs: 10,
    resolveMachineId: () => 'browser-machine',
    resolveMachineToken: () => new Promise<string>(() => {}),
    fetch: (async () => { throw new Error('unexpected network call') }) as typeof fetch,
  })

  const caller = new AbortController()
  const abortedBegin = assert.rejects(
    pendingAuth.begin(caller.signal),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'ABORTED',
  )
  caller.abort()
  await abortedBegin

  const timedOutBegin = assert.rejects(
    pendingAuth.begin(new AbortController().signal),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'TIMEOUT',
  )
  await nextTurn()
  time.tick(10)
  await timedOutBegin

  const legacyGrant = grant('global')
  legacyGrant.credentials.machineID = undefined
  const refreshCaller = new AbortController()
  const abortedRefresh = assert.rejects(
    pendingAuth.refresh(legacyGrant, refreshCaller.signal, legacyGrant.credentials.authToken),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'ABORTED',
  )
  refreshCaller.abort()
  await abortedRefresh
})

test('browser refresh keeps bound machineID without mixing current machineToken, binds legacy grants, and strips blank tokens', async () => {
  const bodies: Array<Record<string, unknown>> = []
  let tokenResolutions = 0
  const auth = new QoderBrowserAuthorization({
    region: 'global',
    resolveMachineId: async () => 'current-machine',
    resolveMachineToken: async () => {
      tokenResolutions++
      return 'current-umid-token'
    },
    fetch: (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return json({ device_token: 'rotated-device', refresh_token: 'rotated-refresh', expires_in: 3600 })
    }) as typeof fetch,
  })

  const boundWithoutToken = grant('global')
  const refreshedBound = await auth.refresh(boundWithoutToken, undefined, boundWithoutToken.credentials.authToken)
  assert.equal(tokenResolutions, 0)
  assert.deepEqual(bodies[0], { refresh_token: 'refresh-global', machine_id: 'test-machine' })
  assert.equal('machineToken' in refreshedBound.credentials, false)

  const blankTokenGrant = grant('global')
  blankTokenGrant.credentials.machineToken = '   '
  const refreshedBlank = await auth.refresh(blankTokenGrant, undefined, blankTokenGrant.credentials.authToken)
  assert.equal(tokenResolutions, 0)
  assert.deepEqual(bodies[1], { refresh_token: 'refresh-global', machine_id: 'test-machine' })
  assert.equal('machineToken' in refreshedBlank.credentials, false)

  const legacyGrant = grant('global')
  legacyGrant.credentials.machineID = undefined
  const upgraded = await auth.refresh(legacyGrant, undefined, legacyGrant.credentials.authToken)
  assert.equal(tokenResolutions, 1)
  assert.deepEqual(bodies[2], {
    refresh_token: 'refresh-global',
    machine_id: 'current-machine',
    machine_token: 'current-umid-token',
  })
  assert.equal(upgraded.credentials.machineID, 'current-machine')
  assert.equal(upgraded.credentials.machineToken, 'current-umid-token')
})

test('saved non-string machineToken fails with AUTH error and whitespace machineToken is stripped on decode', async () => {
  const store = storage()
  const invalidGrant = grant('global')
  ;(invalidGrant.credentials as unknown as Record<string, unknown>).machineToken = 7
  store.seed(invalidGrant)
  const manager = new QoderBrowserAuthorizationManager({
    credentials: store.provider,
    transport: () => ({ begin: async () => { throw new Error('unused') }, refresh: async value => value }),
    changed: () => {},
  })
  await assert.rejects(
    manager.lease('global'),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'AUTH',
  )

  const blankGrant = grant('global')
  blankGrant.credentials.machineToken = '  \t  '
  store.seed(blankGrant)
  const lease = (await manager.lease('global'))!
  const creds = await lease.resolve()
  assert.equal('machineToken' in creds, false)
  await manager.dispose()
})

test('saved UMID machine type and code must be strings and blanks are stripped on decode', async () => {
  const f = fixture()
  for (const field of ['machineType', 'machineCode'] as const) {
    const invalid = grant()
    Object.assign(invalid.credentials, { [field]: 7 })
    f.store.seed(invalid)
    await assert.rejects(f.manager.lease('global'), { code: 'AUTH' })
  }
  const blank = grant()
  Object.assign(blank.credentials, { machineToken: 'token', machineType: ' ', machineCode: '\t' })
  f.store.seed(blank)
  const creds = await (await f.manager.lease('global'))!.resolve()
  assert.equal(creds.machineToken, 'token')
  assert.equal('machineType' in creds, false)
  assert.equal('machineCode' in creds, false)
  await f.manager.dispose()
})
