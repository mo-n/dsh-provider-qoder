import { deferred } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdDecompressSync } from 'node:zlib'
import { QoderRequestCompression, compressionRejection, requestCompressionDisableTtlMs } from '../src/qoder/transport/request-compression.ts'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { streamQoderChat } from '../src/qoder/transport/chat.ts'
import { qoderEncodeBodyBytes } from '../src/qoder/transport/wire/encoding.ts'
import { Config } from '../src/dsh/config.ts'
import { createQoderTransport } from '../src/qoder/transport/index.ts'
import { transportConfig } from '../src/dsh/transport-runtime.ts'

const body = JSON.stringify({ messages: [{ role: 'user', content: '历史 history '.repeat(2000) }] })
let endpoint = 0
function options() {
  return {
    url: `https://compression-${++endpoint}.example/model`, body, enabled: true,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test', 'Content-Length': '100' },
    signal: new AbortController().signal, requestId: 'test-request',
  }
}

test('Zstd preserves complete UTF-8 JSON and removes stale content length', async () => {
  const args = options()
  await new QoderRequestCompression().send({ ...args, dispatch: async (wire, headers) => {
    assert.ok(wire instanceof Uint8Array)
    assert.equal(zstdDecompressSync(wire).toString('utf8'), body)
    assert.ok(wire.byteLength < Buffer.byteLength(body))
    assert.equal(headers['Content-Encoding'], 'zstd')
    assert.equal(headers.Authorization, 'Bearer test')
    assert.ok(!('Content-Length' in headers))
    return new Response('ok')
  } })
})

test('compression sends identity when the caller leaves its setting unspecified', async () => {
  const { enabled: _enabled, ...args } = options()
  await new QoderRequestCompression().send({ ...args, dispatch: async (wire, headers) => {
    assert.equal(wire, body)
    assert.equal(new Headers(headers).get('content-encoding'), null)
    return new Response('ok')
  } })
})

test('small, disabled, VPC and pre-encoded requests send identity', async () => {
  for (const override of [{ body: 'small' }, { enabled: false },
    { url: 'https://team.vpc.qoder.com.cn/model' },
    { headers: { 'Content-Encoding': 'gzip' } }]) {
    const args = { ...options(), ...override }
    await new QoderRequestCompression().send({ ...args, dispatch: async wire => {
      assert.equal(wire, args.body)
      return new Response('ok')
    } })
  }
})

test('every identity dispatch reports its byte count and skip reason', async () => {
  const compression = new QoderRequestCompression()
  const logs: unknown[][] = []
  await compression.send({ ...options(), enabled: false,
    logger: { debug: (...details) => logs.push(details) },
    dispatch: async () => new Response('ok'),
  })
  assert.deepEqual(compression.diagnostics, {
    encoding: 'identity', originalBytes: Buffer.byteLength(body), sentBytes: Buffer.byteLength(body), reason: 'disabled',
  })
  assert.equal(logs[0][0], '[Qoder Request] Dispatch')
})

test('only qodercli compression-specific rejections qualify', () => {
  assert.equal(compressionRejection(415, 'unsupported zstd'), 'unsupported_encoding')
  assert.equal(compressionRejection(415, 'unsupported image'), undefined)
  assert.equal(compressionRejection(400, "invalid character '(' in JSON"), 'invalid_json_at_origin')
  assert.equal(compressionRejection(400, 'invalid JSON field'), undefined)
  const signature = '{"code":101,"message":"signature is invalid"}'
  assert.equal(compressionRejection(403, signature), 'signature_invalid')
  assert.equal(compressionRejection(403, '{"code":105,"message":"signature invalid"}'), undefined)
  assert.equal(compressionRejection(500, 'zstd content-encoding error'), undefined)
})

test('ordinary rejection and network failure never replay automatically', async () => {
  for (const status of [400, 401, 403, 415, 500]) {
    let calls = 0
    const response = await new QoderRequestCompression().send({ ...options(), dispatch: async () => {
      calls++
      return new Response('generic error', { status })
    } })
    assert.equal(response.status, status)
    assert.equal(calls, 1)
  }
  let calls = 0
  await assert.rejects(new QoderRequestCompression().send({ ...options(), dispatch: async () => {
    calls++
    throw new Error('network failure')
  } }), /network failure/u)
  assert.equal(calls, 1)
})

test('cancellation interrupts a stalled compression-rejection probe without replay', async t => {
  const reading = deferred()
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 1000, 'the probe creates its own deadline after cloning the response')
    reading.resolve()
    return new AbortController().signal
  })
  const controller = new AbortController()
  let calls = 0
  const operation = new QoderRequestCompression().send({ ...options(), signal: controller.signal,
    dispatch: async () => {
      calls++
      return new Response(new ReadableStream(), { status: 415 })
    },
  })
  const rejected = assert.rejects(operation, { name: 'AbortError' })
  await reading.promise
  assert.equal(controller.signal.aborted, false)
  controller.abort()
  await rejected
  assert.equal(calls, 1)
})

test('compression rejection disables the endpoint and delegates retry with new identity to DSH', async () => {
  const args = options()
  let calls = 0
  await assert.rejects(new QoderRequestCompression().send({ ...args, dispatch: async () => {
    calls++
    return new Response('{"code":101,"message":"signature invalid"}', { status: 403 })
  } }), (error: unknown) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  assert.equal(calls, 1)
  await new QoderRequestCompression().send({ ...args, dispatch: async wire => {
    assert.equal(wire, body)
    return new Response('ok')
  } })
  await new QoderRequestCompression().send({ ...args, url: args.url + '?different=query', dispatch: async wire => {
    assert.equal(wire, body)
    return new Response('ok')
  } })
  await new QoderRequestCompression().send({ ...args, url: args.url + '/other', dispatch: async wire => {
    assert.ok(wire instanceof Uint8Array)
    return new Response('ok')
  } })
})

test('SSE encoding rejection delegates recovery only while unconfirmed', async () => {
  const args = options()
  const compression = new QoderRequestCompression()
  await compression.send({ ...args, dispatch: async () => new Response('stream') })
  const error = new QoderLlmError('signature invalid', 'PROVIDER_ERROR', {
    status: 403, cause: '{"code":101,"message":"signature invalid"}',
  })
  assert.throws(() => compression.rejectStreamError(error),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  const confirmed = new QoderRequestCompression()
  await confirmed.send({ ...options(), dispatch: async () => new Response('stream') })
  confirmed.confirm()
  assert.doesNotThrow(() => confirmed.rejectStreamError(error))
})

test('a subsequent identity dispatch clears compressedEndpoint before rejectStreamError', async () => {
  const args = options()
  const compression = new QoderRequestCompression()
  await compression.send({ ...args, dispatch: async wire => {
    assert.ok(wire instanceof Uint8Array)
    return new Response('stream')
  } })
  await compression.send({ ...args, enabled: false, dispatch: async wire => {
    assert.equal(wire, body)
    return new Response('stream')
  } })
  const error = new QoderLlmError('signature invalid', 'PROVIDER_ERROR', {
    status: 403, cause: '{"code":101,"message":"signature invalid"}',
  })
  assert.doesNotThrow(() => compression.rejectStreamError(error))
})

test('already cancelled requests never dispatch', async () => {
  await assert.rejects(new QoderRequestCompression().send({
    ...options(), signal: AbortSignal.abort(), dispatch: async () => { throw new Error('unexpected dispatch') },
  }), { name: 'AbortError' })
})

test('compression tuning uses configuration and ignores former environment variables', async () => {
  const keys = ['QODER_ZSTD_REQUEST_BODY_MIN_CHARS', 'QODER_ZSTD_REQUEST_BODY_LEVEL']
  const saved = keys.map(key => process.env[key])
  try {
    process.env.QODER_ZSTD_REQUEST_BODY_MIN_CHARS = '1'
    process.env.QODER_ZSTD_REQUEST_BODY_LEVEL = '22'
    const shortBody = 'a'.repeat(1000)
    await new QoderRequestCompression().send({ ...options(), body: shortBody, dispatch: async wire => {
      assert.equal(wire, shortBody)
      return new Response('ok')
    } })
    for (const enabled of [false, true]) {
      const logs: unknown[][] = []
      await new QoderRequestCompression().send({ ...options(), enabled, body: shortBody, minChars: 1000, level: 3,
        logger: { debug: (...details) => logs.push(details) },
        dispatch: async wire => {
          if (enabled) {
            assert.ok(wire instanceof Uint8Array)
            assert.equal(zstdDecompressSync(wire).toString(), shortBody)
          } else assert.equal(wire, shortBody)
          return new Response('ok')
        },
      })
      if (enabled) assert.equal((logs.find(entry => entry[0] === '[Qoder Request] Sending zstd')?.[1] as { level: number }).level, 3)
    }
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
  }
})

test('compression configuration supplies defaults and rejects invalid tuning', () => {
  const defaults = Config({})
  assert.equal(defaults.requestCompression, true)
  assert.equal(defaults.requestCompressionMinChars, 4096)
  assert.equal(defaults.requestCompressionLevel, 1)
  assert.equal(Config({ requestCompression: false }).requestCompression, false)
  assert.equal(transportConfig({}).requestCompression, true)
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => Config({ requestCompressionMinChars: value }))
  }
  for (const value of [0, -1, 1.5, 23]) {
    assert.throws(() => Config({ requestCompressionLevel: value }))
  }
  assert.equal(Config({ requestCompressionLevel: 22 }).requestCompressionLevel, 22)
})

test('profile compression defaults and overrides reach the COSY transport', async () => {
  const cases = [
    { config: { requestCompressionLevel: 3 }, compressed: true },
    { config: { requestCompressionMinChars: Number.MAX_SAFE_INTEGER }, compressed: false },
    { config: { requestCompression: false }, compressed: false },
  ]
  for (const { config, compressed } of cases) {
    const logs: unknown[][] = []
    let encoding: string | null | undefined
    const transport = createQoderTransport({
      ...transportConfig(Config(config)),
      resolvePat: async () => { throw new Error('unexpected PAT resolution') },
      resolveCredential: async () => ({ key: 'offline-compression', resolve: async () => ({
        userID: 'offline-compression', authToken: 'offline-token', name: '', email: '', machineID: 'offline-machine',
      }) }),
      logger: { debug: (...details) => logs.push(details) },
      fetch: (async (_url, init) => {
        encoding = new Headers(init?.headers).get('content-encoding')
        return new Response('{}', { status: 500 })
      }) as typeof fetch,
    })
    await assert.rejects(async () => {
      for await (const _chunk of transport.stream({ provider: 'dsh-provider-qoder', model: 'cmodel',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'history '.repeat(1000) }], source: { kind: 'user' } })],
      })) continue
    }, (error: unknown) => error instanceof QoderLlmError && error.code === 'SERVER')
    assert.equal(encoding, compressed ? 'zstd' : null)
    if (compressed) {
      assert.equal((logs.find(entry => entry[0] === '[Qoder Request] Sending zstd')?.[1] as { level: number }).level, 3)
    }
  }
})

test('COSY compresses WAF bytes and returns a DSH-retryable pre-output SSE rejection', async () => {
  const request: GenerateOptions = { provider: 'dsh-provider-qoder', model: 'cmodel', messages: [] }
  let calls = 0
  const credentials = { userID: 'compression-user', authToken: 'test', name: '', email: '', machineID: 'offline-machine' }
  await assert.rejects(async () => {
    for await (const _chunk of streamQoderChat(request, undefined, credentials,
      [{ role: 'user', content: 'history '.repeat(2000) }], {
        requestCompression: true, region: 'china', responseHeaderTimeoutMs: 1000, streamIdleTimeoutMs: 1000,
        fetch: (async (_url, init) => {
          calls++
          assert.equal(new Headers(init?.headers).get('content-encoding'), 'zstd')
          const encoded = zstdDecompressSync(init?.body as Uint8Array)
          // WAF body is ASCII, not plaintext JSON, and has the codec's padding.
          assert.ok(!encoded.toString().startsWith('{'))
          assert.ok(encoded.byteLength > qoderEncodeBodyBytes('{}').byteLength)
          return new Response(`data: ${JSON.stringify({ statusCodeValue: 403, body: '{"code":101,"message":"signature invalid"}' })}\n\n`)
        }) as typeof fetch,
      })) continue
  }, (error: unknown) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  assert.equal(calls, 1)
})

test('endpoint capability is re-probed after the disable TTL expires', async t => {
  const time = t.mock.timers
  time.enable({ apis: ['Date'], now: 20_000 })
  const args = options()
  const rejection = '{"code":101,"message":"signature invalid"}'
  const rejectCompressed = async () => assert.rejects(new QoderRequestCompression().send({ ...args, dispatch: async wire => {
    assert.equal(wire instanceof Uint8Array, true)
    return new Response(rejection, { status: 403 })
  } }), (error: unknown) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  await rejectCompressed()

  await new QoderRequestCompression().send({ ...args, dispatch: async wire => {
    assert.equal(wire instanceof Uint8Array, false)
    return new Response('ok')
  } })
  time.tick(requestCompressionDisableTtlMs - 1)
  await new QoderRequestCompression().send({ ...args, dispatch: async wire => {
    assert.equal(wire instanceof Uint8Array, false)
    return new Response('ok')
  } })
  time.tick(1)
  await rejectCompressed()
})

function decodeCosyBody(value: Uint8Array): { request_id: string } {
  const custom = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
  const standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const rearranged = [...Buffer.from(value).toString()].map(char => char === '$' ? '=' : standard[custom.indexOf(char)]).join('')
  const third = Math.floor(rearranged.length / 3)
  const base64 = rearranged.slice(-third) + rearranged.slice(third, -third) + rearranged.slice(0, third)
  return JSON.parse(Buffer.from(base64, 'base64').toString()) as { request_id: string }
}

test('COSY compresses history exceeding 256 KiB and keeps request identity across HTTP 401 recovery', async () => {
  const largeText = 'large history '.repeat(25000)
  const request: GenerateOptions = {
    provider: 'dsh-provider-qoder', model: 'cmodel',
    messages: [createUserMessage({ content: [{ type: 'text', text: largeText }], source: { kind: 'user' } })],
  }
  const credentials = { userID: 'compression-user', authToken: 'old', name: '', email: '', machineID: 'offline-machine' }
  const ids: string[] = []
  let refreshes = 0
  const text: string[] = []
  for await (const chunk of streamQoderChat(request, undefined, credentials,
    [{ role: 'user', content: largeText }], {
      requestCompression: true, region: 'global', responseHeaderTimeoutMs: 1000, streamIdleTimeoutMs: 1000,
      refreshCredentials: async () => { refreshes++; return { ...credentials, authToken: 'new' } },
      fetch: (async (_url, init) => {
        const headers = new Headers(init?.headers)
        assert.equal(headers.get('content-encoding'), 'zstd')
        const decoded = zstdDecompressSync(init?.body as Uint8Array)
        assert.ok(decoded.byteLength > 262144)
        ids.push(decodeCosyBody(decoded).request_id)
        if (ids.length === 1) return new Response('{}', { status: 401 })
        const frame = JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
        return new Response(`data: ${JSON.stringify({ statusCodeValue: 200, body: frame })}\n\ndata: [DONE]\n\n`)
      }) as typeof fetch,
    })) if (chunk.type === 'text-delta') text.push(chunk.text)
  assert.equal(text.join(''), 'ok')
  assert.equal(refreshes, 1)
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
})
