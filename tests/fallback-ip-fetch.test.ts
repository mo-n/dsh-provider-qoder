import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { request as httpsRequest, RequestOptions } from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib'
import { fetchQoderViaFallbackIp, isQoderFallbackIp } from '../src/qoder/transport/fallback-ip-fetch.ts'

const origin = 'https://api3.qoder.sh'
const ip = '1.1.1.1'

interface MockRequest extends EventEmitter {
  end: (body?: Buffer) => void
}

function mockRequest(
  respond: (target: URL, options: RequestOptions, callback: (message: IncomingMessage) => void, request: MockRequest, body?: Buffer) => void,
): typeof httpsRequest {
  return ((target: URL, options: RequestOptions, callback: (message: IncomingMessage) => void) => {
    const request = new EventEmitter() as MockRequest
    request.end = body => respond(target, options, callback, request, body)
    return request
  }) as unknown as typeof httpsRequest
}

test('Qoder fallback IPs must be public IP literals without scope IDs', () => {
  assert.equal(isQoderFallbackIp(ip), true)
  assert.equal(isQoderFallbackIp('2606:4700:4700::1111'), true)
  for (const candidate of ['https://1.1.1.1', '1.1.1.1:443', '127.0.0.1', '192.168.0.1', '169.254.169.254',
    '::1', '::ffff:1.1.1.1', '2606:4700:4700::1111%eth0', '[2606:4700:4700::1111]', 123]) {
    assert.equal(isQoderFallbackIp(candidate), false, String(candidate))
  }
})

test('fallback HTTPS connects to the IP authority with the same request path and CLI TLS behavior', async () => {
  const payload = Uint8Array.of(0, 128, 255)
  const fallbackIp = '2606:4700:4700::1111'
  const stream = new PassThrough()
  const native = mockRequest((target, options, callback, _request, body) => {
    assert.equal(target.href, `https://[${fallbackIp}]/algo/api/v1/chat?channel=test`)
    assert.equal(options.servername, undefined)
    assert.equal(options.rejectUnauthorized, false)
    assert.equal(options.agent, false)
    assert.equal(options.method, 'POST')
    assert.deepEqual(options.headers, {
      'accept-encoding': 'identity', authorization: 'test-credential', 'content-encoding': 'zstd', 'content-length': '3',
    })
    assert.deepEqual(body, Buffer.from(payload))
    assert.equal(options.lookup, undefined)
    callback(Object.assign(stream, {
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'request-id' }, statusCode: 200,
    }) as unknown as IncomingMessage)
  })
  const response = await fetchQoderViaFallbackIp(`${origin}/algo/api/v1/chat?channel=test`, {
    method: 'POST', headers: { authorization: 'test-credential', host: 'incorrect.example', 'content-encoding': 'zstd' }, body: payload,
  }, fallbackIp, native)
  assert.equal(response.headers.get('x-request-id'), 'request-id')
  const reader = response.body!.getReader()
  stream.write('data: event\n\n')
  assert.deepEqual(Buffer.from((await reader.read()).value!), Buffer.from('data: event\n\n'))
  stream.end()
  assert.equal((await reader.read()).done, true)
})

test('fallback HTTPS retains fetch decoding if a response arrives compressed', async () => {
  const content = Buffer.from('{"available":true}')
  for (const [encoding, compress] of [
    ['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync], ['zstd', zstdCompressSync],
  ] as const) {
    const native = mockRequest((_target, _options, callback) => callback(Object.assign(Readable.from([compress(content)]), {
      headers: { 'content-encoding': encoding }, statusCode: 200,
    }) as IncomingMessage))
    const response = await fetchQoderViaFallbackIp(origin, {}, ip, native)
    assert.deepEqual(await response.json(), { available: true }, encoding)
  }
})

test('fallback HTTPS rejects unsafe targets and aborts before opening a socket', async () => {
  const native = mockRequest(() => assert.fail('No request should be dispatched'))
  await assert.rejects(fetchQoderViaFallbackIp(origin, {}, '10.0.0.1', native), /Invalid Qoder fallback IP target/)
  await assert.rejects(fetchQoderViaFallbackIp('https://1.1.1.1', {}, ip, native), /Invalid Qoder fallback IP target/)
  await assert.rejects(fetchQoderViaFallbackIp('http://api3.qoder.sh', {}, ip, native), /Invalid Qoder fallback IP target/)
  const aborted = new Error('Cancelled')
  await assert.rejects(fetchQoderViaFallbackIp(origin, { signal: AbortSignal.abort(aborted) }, ip, native), error => error === aborted)
})

test('fallback HTTPS rejects credential redirects and preserves HTTP failures and caller abort reasons', async () => {
  let attempts = 0
  const native = mockRequest((target, _options, callback) => {
    assert.equal(target.origin, `https://${ip}`)
    attempts += 1
    callback(Object.assign(Readable.from([]), { headers: { location: 'https://other.example' }, statusCode: 307 }) as IncomingMessage)
  })
  await assert.rejects(fetchQoderViaFallbackIp(origin, { redirect: 'follow' }, ip, native), /Unexpected Qoder fallback IP redirect/)
  assert.equal(attempts, 1)

  const rejected = mockRequest((_target, _options, callback) => callback(Object.assign(Readable.from([Buffer.from('unavailable')]), {
    headers: {}, statusCode: 503, statusMessage: 'Service Unavailable',
  }) as IncomingMessage))
  const response = await fetchQoderViaFallbackIp(origin, {}, ip, rejected)
  assert.equal(response.status, 503)
  assert.equal(response.statusText, 'Service Unavailable')
  assert.equal(await response.text(), 'unavailable')

  const controller = new AbortController()
  const cancelled = new Error('Cancelled after dispatch')
  const interrupted = mockRequest((_target, options, _callback, request) => {
    assert.equal(options.signal, controller.signal)
    options.signal!.addEventListener('abort', () => request.emit('error', new Error('Native abort')), { once: true })
    queueMicrotask(() => controller.abort(cancelled))
  })
  await assert.rejects(fetchQoderViaFallbackIp(origin, { signal: controller.signal }, ip, interrupted), error => error === cancelled)
})
