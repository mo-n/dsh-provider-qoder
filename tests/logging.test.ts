import test from 'node:test'
import assert from 'node:assert/strict'
import {
  logParsedResponse,
  redactLogPayload,
  redactLogUrl,
  redactLogValue,
} from '../src/qoder/transport/logging.ts'

test('Qoder diagnostics redact credentials and subscriber identifiers while preserving useful fields', () => {
  const redacted = redactLogValue({
    id: 'user-123456',
    email: 'subscriber@example.com',
    authorization: 'Bearer jt-secret-token',
    nested: {
      personal_token: 'pt-personal-secret',
      unit: 'credits',
      remaining: 42,
    },
  })
  const output = JSON.stringify(redacted)
  assert.doesNotMatch(output, /user-123456|subscriber@example\.com|jt-secret-token|pt-personal-secret/)
  assert.match(output, /credits/)
  assert.match(output, /42/)
})

test('Qoder diagnostics redact token-like values in JSON and plain-text payloads', () => {
  assert.doesNotMatch(JSON.stringify(redactLogPayload('{"token":"jt-json-secret"}')), /jt-json-secret/)
  assert.doesNotMatch(String(redactLogPayload('upstream rejected pt-plain-secret')), /pt-plain-secret/)
})

test('Qoder diagnostics redact JSON credentials in error messages and arrays', () => {
  const message = JSON.stringify([{ token: 'arbitrary-private-value', code: 'AUTH' }])
  const output = JSON.stringify(redactLogValue(new Error(message)))
  assert.doesNotMatch(output, /arbitrary-private-value/)
  assert.match(output, /AUTH/)
  assert.match(output, /REDACTED/)
})

test('Qoder diagnostics omit encoded credentials when JSON cannot be safely inspected', () => {
  const secret = 'arbitrary-private-value'
  const json = JSON.stringify({ token: secret })
  let encoded = json
  for (let index = 0; index < 6; index++) encoded = JSON.stringify(encoded)
  for (const value of [
    { a: { b: { c: { d: json } } } },
    encoded,
    JSON.stringify({ token: secret, padding: 'x'.repeat(16 * 1024) }),
    `{"token":"${secret}",`,
  ]) {
    const output = JSON.stringify(redactLogValue(value))
    assert.doesNotMatch(output, /arbitrary-private-value/)
    assert.match(output, /TRUNCATED/)
  }
})

test('parsed subscriber profile diagnostics mask every supported user identifier spelling', () => {
  const entries: unknown[] = []
  logParsedResponse({ debug: (...args) => entries.push(args) }, 'auth.user-info', {
    id: 'subscriber-123456', uid: 'subscriber-123456',
    userId: 'subscriber-123456', user_id: 'subscriber-123456',
  })
  assert.doesNotMatch(JSON.stringify(entries), /subscriber-123456/)
  assert.match(JSON.stringify(entries), /…3456/)
})

test('Qoder diagnostics preserve nested fetch failure codes while redacting causes', () => {
  const cause = Object.assign(new Error('connect timeout pt-connect-secret'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  })
  assert.deepEqual(redactLogValue(new TypeError('fetch failed', { cause })), {
    name: 'TypeError',
    message: 'fetch failed',
    cause: {
      name: 'Error',
      message: 'connect timeout [REDACTED]',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    },
  })
})

test('Qoder diagnostics retain aggregate connection failures and redact nested details', () => {
  const failures = [
    Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
    Object.assign(new Error('DNS lookup failed'), { code: 'EAI_AGAIN' }),
  ]
  const error = new TypeError('fetch failed', {
    cause: new AggregateError(failures, 'connection attempts failed', {
      cause: { authorization: 'Bearer private-value', userId: 'user-123456' },
    }),
  })
  const output = JSON.stringify(redactLogValue(error))
  assert.match(output, /ECONNRESET/)
  assert.match(output, /EAI_AGAIN/)
  assert.doesNotMatch(output, /private-value|user-123456/)
})

test('Qoder diagnostics bound cyclic causes and aggregate error collections', () => {
  const error = new Error('cyclic failure')
  error.cause = error
  assert.match(JSON.stringify(redactLogValue(error)), /\[TRUNCATED\]/)
  const aggregate = new AggregateError(Array.from({ length: 100 }, () => error), 'many failures')
  const redacted = redactLogValue(aggregate) as { errors: unknown[] }
  assert.equal(redacted.errors.length, 50)
  assert.match(JSON.stringify(redacted), /\[TRUNCATED\]/)
})

test('parsed response logging uses one event shape and redacts its result', () => {
  const entries: Array<{ message: string; details: unknown }> = []
  logParsedResponse({
    debug: (message, details) => entries.push({ message, details }),
  }, 'auth.exchange', {
    token: 'jt-parsed-secret',
    expires_in: 3_600_000,
  })

  assert.equal(entries[0]?.message, '[Qoder Response] Parsed')
  assert.deepEqual(entries[0]?.details, {
    operation: 'auth.exchange',
    result: {
      token: '[REDACTED]',
      expires_in: 3_600_000,
    },
  })
})

test('error diagnostics redact arbitrary credentials inside nested JSON causes and retain classification facts', () => {
  const error = Object.assign(new Error('queued'), {
    code: 'RATE_LIMIT', upstreamCode: '10605', source: 'sse', httpStatus: 200,
    failure: { message: 'queued', code: 'RATE_LIMIT', status: 403, requestId: 'queue-id' },
    cause: JSON.stringify({ code: '10605', message: JSON.stringify({ token: 'arbitrary-private-value' }) }),
  })
  const logged = redactLogValue(error) as Record<string, unknown>
  assert.equal(logged.upstreamCode, '10605')
  assert.equal(logged.httpStatus, 200)
  assert.equal((logged.failure as Record<string, unknown>).status, 403)
  assert.ok(!JSON.stringify(logged).includes('arbitrary-private-value'))
})

test('redactLogUrl strips sensitive query tokens while preserving non-sensitive parameters', () => {
  const token = 'fake+machine&value'
  const url = `https://openapi.qoder.sh/api/v1/userinfo?Encode=1&machine_token=${encodeURIComponent(token)}&verifier=pkce-secret`
  const redacted = redactLogUrl(url)
  assert.equal(redacted, 'https://openapi.qoder.sh/api/v1/userinfo?Encode=1&machine_token=REDACTED&verifier=REDACTED')
  assert.ok(!redacted.includes(token))
  assert.ok(!redacted.includes(encodeURIComponent(token)))
  assert.ok(!redacted.includes('pkce-secret'))

  const signedUrl = 'https://statics.qoder.com/cloud/obj.png?sign=deadbeef1234&sig=s1&signature=s2&X-Oss-Signature=oss&X-Amz-Signature=amz&time=1797823835&Expires=1800415835'
  const redactedSigned = redactLogUrl(signedUrl)
  assert.equal(redactedSigned, 'https://statics.qoder.com/cloud/obj.png?sign=REDACTED&sig=REDACTED&signature=REDACTED&X-Oss-Signature=REDACTED&X-Amz-Signature=REDACTED&time=1797823835&Expires=1800415835')
  assert.ok(!redactedSigned.includes('deadbeef1234'))
  assert.ok(!redactedSigned.includes('=oss'))
  assert.ok(!redactedSigned.includes('=amz'))

  const cleanUrl = 'https://openapi.qoder.sh/api/v1/userinfo?Encode=1'
  assert.equal(redactLogUrl(cleanUrl), cleanUrl)
})
