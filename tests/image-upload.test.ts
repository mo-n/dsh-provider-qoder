import { deferred, mockTime } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import type { RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { QoderLlmError } from '../src/qoder/errors.ts'
import {
  buildQoderImageMultipart,
  QoderImageUploader,
  readQoderImageUrl,
} from '../src/qoder/transport/image-upload.ts'
import { getQoderImageUploadUrl } from '../src/qoder/transport/endpoints.ts'
import { computeSigPath } from '../src/qoder/transport/wire/cosy.ts'
import type { CosyCredentials } from '../src/qoder/transport/wire/cosy.ts'

const credentials: CosyCredentials = {
  userID: 'user-1',
  authToken: 'jt-token',
  name: 'User',
  email: 'user@example.com',
  machineID: 'machine-1',
}

function requestImage(overrides: Partial<RequestImageAttachment> = {}): RequestImageAttachment {
  return {
    variantId: 'sha256:variant-1' as never,
    attachment: {
      attachmentId: 'sha256:image-1' as never,
      mediaType: 'image/png',
      bytes: 3,
      width: 1,
      height: 1,
    },
    data: new Uint8Array([1, 2, 3]),
    mediaType: 'image/png',
    bytes: 3,
    width: 1,
    height: 1,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: true,
    ...overrides,
  } as RequestImageAttachment
}

const okUpload = (): Response => new Response(JSON.stringify({ result: { oss_url: 'https://oss.qoder.sh/a.png' } }))

test('publishes an image and returns the center object URL', async () => {
  let seen: { url: string; init?: RequestInit } | undefined
  const uploader = new QoderImageUploader({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = { url: String(input), init }
      return okUpload()
    }) as typeof fetch,
  })

  const url = await uploader.resolveImageUrl(requestImage(), credentials)
  assert.equal(url, 'https://oss.qoder.sh/a.png')
  assert.equal(seen?.init?.method, 'PUT')
  assert.match(seen?.url ?? '', /^https:\/\/center\.qoder\.sh\/algo\/api\/v2\/image\/upload\?request_id=/u)
})

test('signs the multipart body length rather than the raw bytes', async () => {
  let headers: Record<string, string> = {}
  let bodyLength = 0
  const uploader = new QoderImageUploader({
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>
      bodyLength = (init?.body as Uint8Array).byteLength
      return okUpload()
    }) as typeof fetch,
  })

  await uploader.resolveImageUrl(requestImage(), credentials)
  // Validate the actual signature rather than non-CLI diagnostic headers.
  const [, payload, signature] = headers.Authorization.split('.')
  assert.equal(signature, createHashHex([
    payload, headers['Cosy-Key'], headers['Cosy-Date'], String(bodyLength),
    '/api/v2/image/upload',
  ].join('\n')))

})

function createHashHex(value: string): string {
  return crypto.createHash('md5').update(Buffer.from(value, 'utf8')).digest('hex')
}

test('multipart payload carries one file field with the media-type extension', () => {
  const { body, boundary } = buildQoderImageMultipart(new Uint8Array([1, 2, 3]), 'image/jpeg', 'fixed')
  const text = body.toString('latin1')
  assert.equal(boundary, '----qodercli-fixed')
  assert.ok(text.startsWith('------qodercli-fixed\r\n'))
  assert.ok(text.includes('Content-Disposition: form-data; name="file"; filename="image.jpg"\r\n'))
  assert.ok(text.includes('Content-Type: image/jpeg\r\n\r\n'))
  assert.ok(text.endsWith('\r\n------qodercli-fixed--\r\n'))
  assert.ok(body.includes(Buffer.from([1, 2, 3])))
})

test('reads the documented response URL precedence and rejects unusable values', () => {
  assert.equal(readQoderImageUrl({ url: 'https://a/1' }), 'https://a/1')
  assert.equal(readQoderImageUrl({ result: { url: 'https://a/2' } }), 'https://a/2')
  assert.equal(readQoderImageUrl({ result: { oss_url: 'https://a/3' } }), 'https://a/3')
  assert.equal(readQoderImageUrl({ data: { url: 'https://a/4' } }), 'https://a/4')
  assert.equal(readQoderImageUrl({ data: { oss_url: 'https://a/5' } }), 'https://a/5')
  assert.equal(
    readQoderImageUrl({ url: 'https://first', result: { oss_url: 'https://second' } }),
    'https://first',
  )
  assert.equal(readQoderImageUrl({ url: '   ' }), undefined)
  assert.equal(readQoderImageUrl({ url: 'not a url' }), undefined)
  assert.equal(readQoderImageUrl(null), undefined)
})

test('remembers a published URL so an identical image uploads once', async () => {
  let uploads = 0
  const uploader = new QoderImageUploader({
    fetch: (async () => {
      uploads++
      return okUpload()
    }) as typeof fetch,
  })

  const first = await uploader.resolveImageUrl(requestImage(), credentials)
  const second = await uploader.resolveImageUrl(requestImage(), credentials)
  assert.equal(uploads, 1)
  assert.equal(first, second)
})

test('separates cached URLs by subscriber and by request variant', async () => {
  let uploads = 0
  const uploader = new QoderImageUploader({
    fetch: (async () => {
      uploads++
      return okUpload()
    }) as typeof fetch,
  })

  await uploader.resolveImageUrl(requestImage(), credentials)
  await uploader.resolveImageUrl(requestImage(), { ...credentials, userID: 'user-2' })
  await uploader.resolveImageUrl(requestImage({ variantId: 'sha256:variant-2' as never }), credentials)
  assert.equal(uploads, 3)
})

test('republishes an image after its remembered URL expires', async () => {
  let uploads = 0
  let clock = 1_000
  const uploader = new QoderImageUploader({
    cacheTtlMs: 60_000,
    now: () => clock,
    fetch: (async () => {
      uploads++
      return okUpload()
    }) as typeof fetch,
  })

  await uploader.resolveImageUrl(requestImage(), credentials)
  clock += 30_000
  await uploader.resolveImageUrl(requestImage(), credentials)
  assert.equal(uploads, 1)
  clock += 31_000
  await uploader.resolveImageUrl(requestImage(), credentials)
  assert.equal(uploads, 2)
})

test('evicts the coldest entry once the cache is full', async () => {
  let uploads = 0
  const uploader = new QoderImageUploader({
    cacheCapacity: 2,
    fetch: (async () => {
      uploads++
      return okUpload()
    }) as typeof fetch,
  })

  const a = requestImage({ variantId: 'v-a' as never })
  const b = requestImage({ variantId: 'v-b' as never })
  const c = requestImage({ variantId: 'v-c' as never })
  await uploader.resolveImageUrl(a, credentials)
  await uploader.resolveImageUrl(b, credentials)
  await uploader.resolveImageUrl(a, credentials) // refresh recency of a
  await uploader.resolveImageUrl(c, credentials) // evicts b
  assert.equal(uploads, 3)
  await uploader.resolveImageUrl(a, credentials)
  assert.equal(uploads, 3)
  await uploader.resolveImageUrl(b, credentials)
  assert.equal(uploads, 4)
})

test('shares one publication between concurrent callers', async () => {
  const started = deferred()
  const release = deferred()
  let uploads = 0
  const uploader = new QoderImageUploader({
    fetch: (async () => {
      uploads++
      started.resolve()
      await release.promise
      return okUpload()
    }) as typeof fetch,
  })

  const pending = Promise.all([
    uploader.resolveImageUrl(requestImage(), credentials),
    uploader.resolveImageUrl(requestImage(), credentials),
  ])
  await started.promise
  assert.equal(uploads, 1)
  release.resolve()
  const [first, second] = await pending
  assert.equal(uploads, 1)
  assert.equal(first, second)
})

test('keeps the request alive by degrading to a data URL', async () => {
  const cases: Array<{ name: string; respond: () => Response | Promise<Response> }> = [
    { name: 'server error', respond: () => new Response('', { status: 500 }) },
    { name: 'invalid json', respond: () => new Response('<html>') },
    { name: 'missing url', respond: () => new Response(JSON.stringify({ result: {} })) },
    { name: 'network failure', respond: () => { throw new Error('socket hang up') } },
  ]

  for (const scenario of cases) {
    const warnings: string[] = []
    const uploader = new QoderImageUploader({
      logger: { warn: (message: string) => warnings.push(message) },
      fetch: (async () => scenario.respond()) as typeof fetch,
    })
    const url = await uploader.resolveImageUrl(requestImage(), credentials)
    assert.equal(url, 'data:image/png;base64,AQID', scenario.name)
    assert.deepEqual(warnings, ['[image-upload] upload failed, keeping base64 image'], scenario.name)
  }
})

test('degrades when the upload exceeds its deadline', async t => {
  const time = mockTime(t)
  const started = deferred()
  let signal!: AbortSignal
  const warnings: string[] = []
  const uploader = new QoderImageUploader({
    timeoutMs: 10,
    logger: { warn: (message: string) => warnings.push(message) },
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init!.signal!
      started.resolve()
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as typeof fetch,
  })

  const pending = uploader.resolveImageUrl(requestImage(), credentials)
  await started.promise
  time.tick(9)
  assert.equal(signal.aborted, false)
  assert.deepEqual(warnings, [])
  time.tick(1)
  assert.equal(signal.reason.name, 'TimeoutError')
  assert.equal(await pending, 'data:image/png;base64,AQID')
  assert.equal(warnings.length, 1)
})

test('does not remember a degraded data URL', async () => {
  let uploads = 0
  const uploader = new QoderImageUploader({
    fetch: (async () => {
      uploads++
      return uploads === 1 ? new Response('', { status: 500 }) : okUpload()
    }) as typeof fetch,
  })

  assert.equal(await uploader.resolveImageUrl(requestImage(), credentials), 'data:image/png;base64,AQID')
  assert.equal(await uploader.resolveImageUrl(requestImage(), credentials), 'https://oss.qoder.sh/a.png')
  assert.equal(uploads, 2)
})

test('refreshes credentials once when the center rejects authorization', async () => {
  for (const status of [401, 403]) {
    let uploads = 0
    let refreshes = 0
    const uploader = new QoderImageUploader({
      refreshCredentials: async () => {
        refreshes++
        return { ...credentials, authToken: 'jt-refreshed' }
      },
      fetch: (async () => {
        uploads++
        return uploads === 1 ? new Response('', { status }) : okUpload()
      }) as typeof fetch,
    })

    const url = await uploader.resolveImageUrl(requestImage(), credentials)
    assert.equal(url, 'https://oss.qoder.sh/a.png')
    assert.equal(refreshes, 1)
    assert.equal(uploads, 2)
  }
})

test('degrades after a refreshed credential is still rejected', async () => {
  let uploads = 0
  const uploader = new QoderImageUploader({
    logger: { warn: () => {} },
    refreshCredentials: async () => credentials,
    fetch: (async () => {
      uploads++
      return new Response('', { status: 401 })
    }) as typeof fetch,
  })

  assert.equal(await uploader.resolveImageUrl(requestImage(), credentials), 'data:image/png;base64,AQID')
  assert.equal(uploads, 2)
})

test('propagates caller cancellation as an aborted error', async () => {
  const controller = new AbortController()
  const uploader = new QoderImageUploader({
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    })) as typeof fetch,
  })

  const pending = uploader.resolveImageUrl(requestImage(), credentials, controller.signal)
  controller.abort()
  await assert.rejects(pending, (error: Error) => {
    assert.ok(error instanceof QoderLlmError)
    assert.equal((error as QoderLlmError).code, 'ABORTED')
    return true
  })
})

test('bounds how many publications run at once', async () => {
  const started = Array.from({ length: 6 }, () => deferred())
  const releases = Array.from({ length: 6 }, () => deferred())
  let calls = 0
  let active = 0
  let peak = 0
  const uploader = new QoderImageUploader({
    maxConcurrency: 2,
    fetch: (async () => {
      const index = calls++
      active++
      started[index].resolve()
      peak = Math.max(peak, active)
      await releases[index].promise
      active--
      return okUpload()
    }) as typeof fetch,
  })

  const pending = Promise.all(Array.from({ length: 6 }, (_value, index) =>
    uploader.resolveImageUrl(requestImage({ variantId: `v-${index}` as never }), credentials)))
  await Promise.all(started.slice(0, 2).map(stage => stage.promise))
  assert.equal(calls, 2)
  assert.equal(active, 2)
  for (let index = 0; index < 4; index++) {
    releases[index].resolve()
    await started[index + 2].promise
    assert.equal(calls, index + 3)
    assert.equal(active, 2)
  }
  releases[4].resolve(); releases[5].resolve()
  await pending
  assert.equal(active, 0)
  assert.equal(peak, 2)
})

test('targets center endpoints with /algo in the HTTP URL but not the signature path', () => {
  const url = getQoderImageUploadUrl('china', 'req-1')
  assert.equal(url, 'https://gateway.qoder.com.cn/algo/api/v2/image/upload?request_id=req-1')
  assert.equal(computeSigPath(url), '/api/v2/image/upload')
  assert.equal(
    getQoderImageUploadUrl('global', 'req-1'),
    'https://center.qoder.sh/algo/api/v2/image/upload?request_id=req-1',
  )
  assert.equal(computeSigPath(getQoderImageUploadUrl('global')), '/api/v2/image/upload')
})

test('cancelled queued uploads do not block later publications', async () => {
  const releases: Array<() => void> = []
  const uploader = new QoderImageUploader({
    maxConcurrency: 1,
    fetch: (async () => {
      await new Promise<void>(resolve => releases.push(resolve))
      return okUpload()
    }) as typeof fetch,
  })
  const cancelled = new AbortController()
  const remaining = new AbortController()
  const first = uploader.resolveImageUrl(requestImage(), credentials)
  const second = uploader.resolveImageUrl(requestImage({ variantId: 'cancelled' as never }), credentials, cancelled.signal)
  const third = uploader.resolveImageUrl(requestImage({ variantId: 'remaining' as never }), credentials, remaining.signal)
  const rejected = assert.rejects(second, { code: 'ABORTED' })
  cancelled.abort()
  await rejected
  releases.shift()!()
  await first
  await new Promise<void>(resolve => setImmediate(resolve))
  const started = releases.length
  if (started === 0) {
    const cleanup = assert.rejects(third, { code: 'ABORTED' })
    remaining.abort()
    await cleanup
  } else {
    releases.shift()!()
    await third
  }
  assert.equal(started, 1, 'the live queued upload must receive the released slot')
})

test('default upload request_id and multipart boundary omit UUID hyphens', async () => {
  const { boundary } = buildQoderImageMultipart(new Uint8Array([1, 2, 3]), 'image/png')
  assert.match(boundary, /^----qodercli-[0-9a-f]{32}$/u)

  let seenUrl!: URL
  let contentType = ''
  const uploader = new QoderImageUploader({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = new URL(String(input))
      contentType = (init?.headers as Record<string, string>)['Content-Type'] ?? ''
      return okUpload()
    }) as typeof fetch,
  })

  await uploader.resolveImageUrl(requestImage(), credentials)
  assert.match(seenUrl.searchParams.get('request_id') ?? '', /^[0-9a-f]{32}$/u)
  assert.match(contentType, /^multipart\/form-data; boundary=----qodercli-[0-9a-f]{32}$/u)
})

test('image upload debug logs redact signed query parameters for succeeded and cache hit entries', async () => {
  const signedUrl = 'https://statics.qoder.com/cloud/demo.png?sign=supersecret-sign&time=1797823835&Expires=1800415835&location=qoder-southeast'
  const logs: Array<{ message: string; payload: unknown }> = []
  const uploader = new QoderImageUploader({
    logger: { debug: (message: string, payload?: unknown) => { logs.push({ message, payload }) } },
    fetch: (async () => new Response(JSON.stringify({ result: { oss_url: signedUrl } }))) as typeof fetch,
  })

  assert.equal(await uploader.resolveImageUrl(requestImage(), credentials), signedUrl)
  assert.equal(await uploader.resolveImageUrl(requestImage(), credentials), signedUrl)

  const succeeded = logs.find(entry => entry.message === '[image-upload] succeeded')
  const cacheHit = logs.find(entry => entry.message === '[image-upload] cache hit')
  assert.ok(succeeded)
  assert.ok(cacheHit)
  assert.ok(!JSON.stringify(succeeded.payload).includes('supersecret-sign'))
  assert.ok(!JSON.stringify(cacheHit.payload).includes('supersecret-sign'))
  assert.match(String((succeeded.payload as { url?: string }).url), /sign=REDACTED/u)
  assert.match(String((cacheHit.payload as { url?: string }).url), /sign=REDACTED/u)
})
