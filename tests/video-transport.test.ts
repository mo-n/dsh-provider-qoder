import test from 'node:test'
import assert from 'node:assert/strict'
import { getQoderVideoStatusUrl, getQoderVideoSubmitUrl } from '../src/qoder/transport/endpoints.ts'
import {
  detectRasterImageMediaType,
  detectVideoMediaType,
  downloadVideo,
  getVideoTask,
  maxVideoBytes,
  maxVideoInputImageBytes,
  qoderDefaultVideoModel,
  submitVideo,
  validateVideoGeneration,
  validateVideoTaskId,
  type VideoToolDependencies,
} from '../src/qoder/transport/video-tools.ts'
import { createQoderTransport } from '../src/qoder/transport/index.ts'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { videoFailureDetails } from '../src/qoder/videos.ts'
import type { CosyCredentials } from '../src/qoder/transport/wire/cosy.ts'

const creds: CosyCredentials = {
  userID: 'video-user',
  authToken: 'jt-video',
  name: 'Video User',
  email: '',
  machineID: 'video-machine',
}

const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
const mp4Bytes = (extra = 0): Uint8Array<ArrayBuffer> => {
  const buf = new Uint8Array(16 + extra)
  Buffer.from(buf.buffer).write('ftyp', 4, 'ascii')
  Buffer.from(buf.buffer).write('isom', 8, 'ascii')
  return buf
}
const ftypWithBrand = (brand: string): Uint8Array => {
  const buf = Buffer.alloc(16)
  buf.write('ftyp', 4, 'ascii')
  buf.write(brand, 8, 'ascii')
  return new Uint8Array(buf)
}
const webmBytes = (): Uint8Array => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f, 0x42, 0x86, 0x81, 0x01])
const aviBytes = (): Uint8Array => {
  const buf = Buffer.alloc(16)
  buf.write('RIFF', 0, 'ascii')
  buf.write('AVI ', 8, 'ascii')
  return new Uint8Array(buf)
}
const oggBytes = (): Uint8Array => {
  const buf = Buffer.alloc(16)
  buf.write('OggS', 0, 'ascii')
  return new Uint8Array(buf)
}

function decodeBody(body: BodyInit | null | undefined): Record<string, unknown> {
  const custom = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
  const standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const raw = typeof body === 'string' ? body : Buffer.from(body as Uint8Array).toString('utf8')
  const rearranged = [...raw].map(char => char === '$' ? '=' : standard[custom.indexOf(char)]).join('')
  const third = Math.floor(rearranged.length / 3)
  const base64 = rearranged.slice(-third) + rearranged.slice(third, -third) + rearranged.slice(0, third)
  return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'))
}

async function readStream(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let len = 0
  for await (const chunk of stream) {
    chunks.push(chunk)
    len += chunk.byteLength
  }
  return new Uint8Array(Buffer.concat(chunks, len))
}

function deps(fetch: typeof globalThis.fetch, extra: Partial<VideoToolDependencies> = {}): VideoToolDependencies {
  return {
    fetch,
    region: 'global',
    resolveCredentials: async () => creds,
    ...extra,
  }
}

test('video endpoints follow global and china regions and encode task IDs', () => {
  assert.equal(getQoderVideoSubmitUrl('global'), 'https://api3.qoder.sh/algo/api/v2/service/pro/videos?Encode=1')
  assert.equal(getQoderVideoSubmitUrl('china'), 'https://gateway.qoder.com.cn/algo/api/v2/service/pro/videos?Encode=1')
  assert.equal(getQoderVideoSubmitUrl('global', 'https://alt.qoder.sh'), 'https://alt.qoder.sh/algo/api/v2/service/pro/videos?Encode=1')
  assert.equal(getQoderVideoStatusUrl('global', 'task/1?x=2'), 'https://api3.qoder.sh/algo/api/v2/service/pro/videos/task%2F1%3Fx%3D2')
  assert.equal(getQoderVideoStatusUrl('china', 'vt-123'), 'https://gateway.qoder.com.cn/algo/api/v2/service/pro/videos/vt-123')
})

test('magic-byte detectors recognize raster images and video containers', () => {
  assert.equal(detectRasterImageMediaType(pngBytes), 'image/png')
  assert.equal(detectRasterImageMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectRasterImageMediaType(Buffer.from('RIFF\0\0\0\0WEBP')), 'image/webp')
  assert.equal(detectRasterImageMediaType(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(detectRasterImageMediaType(Buffer.from('not-an-image')), undefined)

  assert.equal(detectVideoMediaType(mp4Bytes()), 'video/mp4')
  assert.equal(detectVideoMediaType(ftypWithBrand('mp42')), 'video/mp4')
  assert.equal(detectVideoMediaType(ftypWithBrand('qt  ')), 'video/quicktime')
  assert.equal(detectVideoMediaType(webmBytes()), 'video/webm')
  assert.equal(detectVideoMediaType(aviBytes()), 'video/x-msvideo')
  assert.equal(detectVideoMediaType(oggBytes()), 'video/ogg')
  assert.equal(detectVideoMediaType(ftypWithBrand('avif')), undefined)
  assert.equal(detectVideoMediaType(ftypWithBrand('heic')), undefined)
  assert.equal(detectVideoMediaType(ftypWithBrand('mif1')), undefined)
  assert.equal(detectVideoMediaType(ftypWithBrand('M4A ')), undefined)
  assert.equal(detectVideoMediaType(Buffer.from('not-a-video-file!!')), undefined)
})

test('validateVideoGeneration and validateVideoTaskId enforce modes, bounds, and URL safety', () => {
  validateVideoGeneration({ mode: 'text_to_video', prompt: 'Ocean waves', durationSeconds: 5, size: '1280x720' })
  validateVideoGeneration({
    mode: 'first_frame_to_video',
    prompt: 'Slow pan',
    inputReference: { role: 'first_frame', kind: 'url', url: 'https://cdn.example.com/frame.png' },
  })
  validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'Match style',
    inputReference: { role: 'reference', kind: 'bytes', data: pngBytes, mediaType: 'image/png' },
  })

  assert.throws(() => validateVideoGeneration({ mode: 'text_to_video', prompt: '   ' }))
  assert.throws(() => validateVideoGeneration({ mode: 'text_to_video', prompt: 'ok', durationSeconds: 1 }))
  assert.throws(() => validateVideoGeneration({ mode: 'text_to_video', prompt: 'ok', durationSeconds: 31 }))
  assert.throws(() => validateVideoGeneration({ mode: 'text_to_video', prompt: 'ok', durationSeconds: 5.5 }))
  assert.throws(() => validateVideoGeneration({ mode: 'text_to_video', prompt: 'ok', size: '640x480' as never }))
  assert.throws(() => validateVideoGeneration({
    mode: 'text_to_video',
    prompt: 'ok',
    inputReference: { role: 'first_frame', kind: 'url', url: 'https://cdn.example.com/a.png' },
  }))
  assert.throws(() => validateVideoGeneration({ mode: 'first_frame_to_video', prompt: 'ok' }))
  assert.throws(() => validateVideoGeneration({
    mode: 'first_frame_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'https://cdn.example.com/a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'http://cdn.example.com/a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'https://127.0.0.1/a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'https://localhost./a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'https://foo.local./a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'url', url: 'https://user:pass@cdn.example.com/a.png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'bytes', data: Buffer.from('text'), mediaType: 'image/png' },
  }))
  assert.throws(() => validateVideoGeneration({
    mode: 'reference_to_video',
    prompt: 'ok',
    inputReference: { role: 'reference', kind: 'bytes', data: new Uint8Array(maxVideoInputImageBytes + 1), mediaType: 'image/png' },
  }))

  assert.equal(validateVideoTaskId('  task_abc-123  '), 'task_abc-123')
  assert.throws(() => validateVideoTaskId(''))
  assert.throws(() => validateVideoTaskId('../escape'))
  assert.throws(() => validateVideoTaskId('bad id'))
})

test('submitVideo sends signed COSY envelope for all 3 modes with string seconds and business.type=text2video', async () => {
  const seen: Array<{ url: string; headers: Headers; outer: Record<string, unknown>; inner: Record<string, unknown> }> = []
  let businessReported = 0
  const publishCalls: string[] = []
  const transportDeps = deps(async (input, init) => {
    const outer = decodeBody(init?.body)
    const inner = JSON.parse(String(outer.payload)) as Record<string, unknown>
    seen.push({ url: String(input), headers: new Headers(init?.headers), outer, inner })
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    return Response.json({ id: `task-${seen.length}` })
  }, {
    publishInputImage: async (_data, mediaType) => {
      publishCalls.push(mediaType)
      return 'https://oss.qoder.sh/uploaded-ref.png'
    },
    onBusinessRequest: req => {
      businessReported++
      assert.equal(req.business.type, 'text2video')
      assert.equal(req.modelKey, qoderDefaultVideoModel)
    },
  })

  const r1 = await submitVideo({ mode: 'text_to_video', prompt: 'Sunrise over mountains', size: '1280x720', durationSeconds: 8 }, transportDeps)
  assert.deepEqual({ taskId: r1.taskId, model: r1.model, seconds: r1.seconds, size: r1.size }, {
    taskId: 'task-1', model: 'wan30', seconds: 8, size: '1280x720',
  })
  assert.equal(seen[0].inner.seconds, '8')
  assert.equal(seen[0].inner.input_reference, undefined)
  assert.match(seen[0].headers.get('Authorization') ?? '', /^Bearer COSY\./)
  assert.equal(seen[0].headers.get('X-Request-ID'), r1.requestId)
  assert.ok(seen[0].headers.get('X-Session-ID'))
  assert.ok(seen[0].headers.get('X-RequestSet-ID'))

  await submitVideo({
    mode: 'first_frame_to_video',
    prompt: 'Camera zooms in',
    inputReference: { role: 'first_frame', kind: 'url', url: 'https://cdn.example.com/start.png' },
  }, transportDeps)
  assert.deepEqual(seen[1].inner.input_reference, { type: 'first_frame', image_url: 'https://cdn.example.com/start.png' })

  await submitVideo({
    mode: 'reference_to_video',
    prompt: 'Animate character',
    inputReference: { role: 'reference', kind: 'bytes', data: pngBytes, mediaType: 'image/png' },
  }, transportDeps)
  assert.deepEqual(publishCalls, ['image/png'])
  assert.deepEqual(seen[2].inner.input_reference, { type: 'reference', image_url: 'https://oss.qoder.sh/uploaded-ref.png' })
  assert.equal(businessReported, 3)
})

test('submitVideo retries only on explicit HTTP 401 and never retries 5xx or network drops', async () => {
  let calls = 0
  let refreshes = 0
  const okAfter401 = await submitVideo(
    { mode: 'text_to_video', prompt: 'retry 401' },
    deps(async () => {
      calls++
      return calls === 1
        ? Response.json({ code: 401 }, { status: 401 })
        : Response.json({ task_id: 'task-recovered' })
    }, {
      refreshCredentials: async () => {
        refreshes++
        return { ...creds, authToken: 'jt-new' }
      },
    }),
  )
  assert.equal(okAfter401.taskId, 'task-recovered')
  assert.equal(calls, 2)
  assert.equal(refreshes, 1)

  let serverCalls = 0
  await assert.rejects(
    submitVideo({ mode: 'text_to_video', prompt: 'no retry 500' }, deps(async () => {
      serverCalls++
      return Response.json({ code: 50001 }, { status: 500 })
    })),
    /HTTP 500/,
  )
  assert.equal(serverCalls, 1)

  let netCalls = 0
  await assert.rejects(
    submitVideo({ mode: 'text_to_video', prompt: 'no retry network' }, deps(async () => {
      netCalls++
      throw new TypeError('socket hang up')
    })),
    /do not automatically resubmit/,
  )
  assert.equal(netCalls, 1)
})

test('getVideoTask parses statuses, normalizes unknown status to in_progress, and retries HTTP 401 once', async () => {
  let calls = 0
  const info = await getVideoTask('task-9', deps(async (input, init) => {
    calls++
    assert.equal(init?.method, 'GET')
    assert.equal(String(input), 'https://api3.qoder.sh/algo/api/v2/service/pro/videos/task-9')
    if (calls === 1) return new Response('', { status: 401 })
    return Response.json({
      id: 'task-9',
      status: 'completed',
      model: 'wan30',
      seconds: '6',
      size: '720P',
      video_url: 'https://cdn.example.com/out.mp4?sig=secret',
    })
  }, {
    refreshCredentials: async () => ({ ...creds, authToken: 'jt-refreshed' }),
  }), undefined, 'sess-1')
  assert.equal(calls, 2)
  assert.equal(info.status, 'completed')
  assert.equal(info.seconds, 6)
  assert.equal(info.size, '720P')
  assert.equal(info.videoUrl, 'https://cdn.example.com/out.mp4?sig=secret')

  const unknown = await getVideoTask('task-u', deps(async () => Response.json({ taskId: 'task-u', status: 'rendering' })))
  assert.equal(unknown.status, 'in_progress')

  const failed = await getVideoTask('task-f', deps(async () => Response.json({
    task_id: 'task-f',
    status: 'failed',
    error: { code: 4002, message: 'Moderation rejected' },
  })))
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.error, { code: '4002', message: 'Moderation rejected' })
})

test('downloadVideo validates URLs, redirects, content types, magic bytes, size cap, and omits auth headers', async () => {
  const seenInits: RequestInit[] = []
  const dlDeps = deps(async () => { throw new Error('must not call api fetch') }, {
    resolveDownloadAddresses: async host => host === 'bad.example' ? ['10.0.0.1'] : ['93.184.216.34'],
    download: async (url, init) => {
      seenInits.push(init)
      assert.equal(new Headers(init.headers).get('authorization'), null)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      if (url === 'https://cdn.example/redirect.mp4') {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example/final.mp4' } })
      }
      if (url === 'https://cdn.example/final.mp4') {
        return new Response(mp4Bytes(4), { headers: { 'content-type': 'video/mp4' } })
      }
      if (url === 'https://cdn.example/toobig.mp4') {
        return new Response(mp4Bytes(), { headers: { 'content-length': String(maxVideoBytes + 1) } })
      }
      if (url === 'https://cdn.example/badtype.mp4') {
        return new Response(mp4Bytes(), { headers: { 'content-type': 'text/html' } })
      }
      if (url === 'https://cdn.example/badmagic.mp4') {
        return new Response(Buffer.from('<html>not a video</html>'), { headers: { 'content-type': 'video/mp4' } })
      }
      if (url === 'https://cdn.example/redir-private.mp4') {
        return new Response(null, { status: 302, headers: { location: 'https://bad.example/secret.mp4' } })
      }
      return new Response(null, { status: 404 })
    },
  })

  const ok = await downloadVideo('https://cdn.example/redirect.mp4', dlDeps)
  assert.equal(ok.mediaType, 'video/mp4')
  const bytes = await readStream(ok.stream)
  assert.deepEqual(bytes, mp4Bytes(4))
  assert.equal(seenInits.length, 2)

  await assert.rejects(downloadVideo('data:video/mp4;base64,AAAA', dlDeps), /Unsafe video URL/)
  await assert.rejects(downloadVideo('https://localhost./v.mp4', dlDeps), /Unsafe video URL/)
  await assert.rejects(downloadVideo('https://foo.local./v.mp4', dlDeps), /Unsafe video URL/)
  await assert.rejects(downloadVideo('https://bad.example/private.mp4', dlDeps), /Unsafe video address/)
  await assert.rejects(downloadVideo('https://cdn.example/toobig.mp4', dlDeps), /256 MiB/)
  await assert.rejects(downloadVideo('https://cdn.example/badtype.mp4', dlDeps), /Unsupported video content type/)
  await assert.rejects(downloadVideo('https://cdn.example/badmagic.mp4', dlDeps), /not a supported video format/)
  await assert.rejects(downloadVideo('https://cdn.example/redir-private.mp4', dlDeps), /Unsafe video address/)

  const secretDetail = videoFailureDetails(new Error('https://cdn.example/secret?token=supersecret'))
  assert.equal(secretDetail.reason, 'Operation failed')
  assert.ok(!JSON.stringify(secretDetail).includes('supersecret'))
  assert.equal(videoFailureDetails(new Error('Unsafe video address')).reason, 'Unsafe video address')
  assert.equal(videoFailureDetails(new Error('Video download failed')).reason, 'Video download failed')
  assert.equal(videoFailureDetails(new QoderLlmError('timed out', 'TIMEOUT')).reason, 'Video request timed out')
  assert.equal(videoFailureDetails(new QoderLlmError('net down', 'TRANSPORT')).reason, 'Video request transport failed')
  const httpErr = new QoderLlmError('https://cdn.example/?sign=topsecret', 'PROVIDER_ERROR')
  httpErr.httpStatus = 403
  httpErr.upstreamCode = '105'
  assert.deepEqual(videoFailureDetails(httpErr), {
    reason: 'Video request failed (HTTP 403)',
    httpStatus: 403,
    upstreamCode: '105',
  })
})

test('DefaultQoderTransport integrates video submission via center upload and inline fallback', async () => {
  const uploaded: string[] = []
  let failUpload = false
  const capturedInners: Array<Record<string, unknown>> = []
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-video',
    resolveMachineId: () => 'machine-video',
    fetch: (async (input, init) => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return Response.json({ token: 'jt-video', expires_in: 3600 })
      if (url.includes('/userinfo')) return Response.json({ id: 'user-video' })
      if (url.includes('/image/upload')) {
        uploaded.push(url)
        return failUpload
          ? new Response('', { status: 503 })
          : Response.json({ result: { oss_url: 'https://oss.qoder.sh/video-ref.png' } })
      }
      if (url.includes('/videos')) {
        const outer = decodeBody(init?.body)
        capturedInners.push(JSON.parse(String(outer.payload)) as Record<string, unknown>)
        return Response.json({ id: `vt-${capturedInners.length}` })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })

  const first = await transport.submitVideo!({
    mode: 'first_frame_to_video',
    prompt: 'Pan across scene',
    inputReference: { role: 'first_frame', kind: 'bytes', data: pngBytes, mediaType: 'image/png' },
  })
  assert.equal(first.taskId, 'vt-1')
  assert.equal(uploaded.length, 1)
  assert.deepEqual(capturedInners[0].input_reference, {
    type: 'first_frame',
    image_url: 'https://oss.qoder.sh/video-ref.png',
  })

  failUpload = true
  const altPng = new Uint8Array([...pngBytes, 1])
  await transport.submitVideo!({
    mode: 'reference_to_video',
    prompt: 'Fallback inline',
    inputReference: { role: 'reference', kind: 'bytes', data: altPng, mediaType: 'image/png' },
  })
  assert.match((capturedInners[1].input_reference as { image_url: string }).image_url, /^data:image\/png;base64,/)
})

test('submitVideo preserves hosted turn business identity, downloadVideo close releases unstarted streams, getVideoTask redacts error URLs, and upload 401 refreshes lease', async () => {
  const { qoderTurnTracker } = await import('../src/qoder/transport/wire/prepare.ts')
  const hostRun = { id: 'hosted-video-run' }
  const chatTurn = qoderTurnTracker.resolveTurnIdentity(
    JSON.stringify(['global', creds.userID, 'sess-hosted']),
    [{ role: 'user', content: 'start turn' }],
    'conversation',
    '00000000-0000-4000-8000-000000000001',
    'cmodel',
    hostRun,
  )
  let videoBusinessId = ''
  await submitVideo(
    { mode: 'text_to_video', prompt: 'video in same turn', sessionId: 'sess-hosted', hostRun },
    deps(async (_input, init) => {
      const outer = decodeBody(init?.body)
      const inner = JSON.parse(String(outer.payload)) as { metadata: { business: { id: string; model_key: string } } }
      videoBusinessId = inner.metadata.business.id
      assert.equal(inner.metadata.business.model_key, qoderDefaultVideoModel)
      return Response.json({ id: 'vt-hosted' })
    }),
  )
  const nextChatTurn = qoderTurnTracker.resolveTurnIdentity(
    JSON.stringify(['global', creds.userID, 'sess-hosted']),
    [{ role: 'user', content: 'start turn' }],
    'conversation',
    '00000000-0000-4000-8000-000000000002',
    'cmodel',
    hostRun,
  )
  assert.equal(videoBusinessId, chatTurn.businessId)
  assert.equal(nextChatTurn.businessId, chatTurn.businessId)

  let bodyCancelled = false
  const rawBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(mp4Bytes(8))
    },
    cancel() {
      bodyCancelled = true
    },
  })
  const dl = await downloadVideo('https://cdn.example/unstarted.mp4', deps(async () => {
    throw new Error('must not call api fetch')
  }, {
    resolveDownloadAddresses: async () => ['93.184.216.34'],
    download: async () => new Response(rawBody, { headers: { 'content-type': 'video/mp4' } }),
  }))
  assert.equal(rawBody.locked, true)
  assert.ok(dl.close)
  await dl.close()
  await dl.close()
  assert.equal(rawBody.locked, false)
  assert.equal(bodyCancelled, true)

  const redacted = await getVideoTask('task-redact', deps(async () => Response.json({
    task_id: 'task-redact',
    status: 'failed',
    error: {
      code: 'err https://cdn.example/secret?sig=abc',
      message: 'rejected https://cdn.example/out.mp4?token=xyz and data:image/png;base64,AAA',
    },
  })))
  assert.equal(redacted.error?.code, 'err [redacted-url]')
  assert.equal(redacted.error?.message, 'rejected [redacted-url] and [redacted-data-url]')

  let tokenExchanges = 0
  let uploadCalls = 0
  let videoPostCalls = 0
  const videoAuthHeaders: string[] = []
  const uploadedUrls: string[] = []
  const transport = createQoderTransport({
    region: 'global',
    resolvePat: async () => 'pt-video-401',
    resolveMachineId: () => 'machine-video-401',
    fetch: (async (input, init) => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return Response.json({ token: `jt-${++tokenExchanges}`, expires_in: 3600 })
      if (url.includes('/userinfo')) return Response.json({ id: 'user-video-401' })
      if (url.includes('/image/upload')) {
        uploadCalls++
        return uploadCalls === 1
          ? new Response('', { status: 401 })
          : Response.json({ result: { oss_url: 'https://oss.qoder.sh/refreshed.png' } })
      }
      if (url.includes('/videos')) {
        videoPostCalls++
        const headers = new Headers(init?.headers)
        videoAuthHeaders.push(headers.get('Authorization') ?? headers.get('cosy-key') ?? '')
        const inner = JSON.parse(String(decodeBody(init?.body).payload)) as { input_reference?: { image_url?: string } }
        uploadedUrls.push(inner.input_reference?.image_url ?? '')
        return Response.json({ id: 'vt-refreshed' })
      }
      throw new Error(`unexpected URL: ${url}`)
    }) as typeof fetch,
  })
  await transport.submitVideo!({
    mode: 'first_frame_to_video',
    prompt: 'Refresh lease on center 401',
    inputReference: { role: 'first_frame', kind: 'bytes', data: new Uint8Array([...pngBytes, 9]), mediaType: 'image/png' },
  })
  assert.equal(uploadCalls, 2)
  assert.equal(tokenExchanges, 2)
  assert.equal(videoPostCalls, 1)
  assert.match(videoAuthHeaders[0], /^Bearer COSY\./u)
  assert.deepEqual(uploadedUrls, ['https://oss.qoder.sh/refreshed.png'])

  // Verify submitVideo re-reads credentials immediately after publishInputImage refreshes the lease.
  let currentCreds: CosyCredentials = { ...creds, authToken: 'jt-stale' }
  let seenSubmittedAuthToken = ''
  let resolveCount = 0
  await submitVideo(
    {
      mode: 'first_frame_to_video',
      prompt: 'Use refreshed lease token',
      inputReference: { role: 'first_frame', kind: 'bytes', data: pngBytes, mediaType: 'image/png' },
    },
    deps(async () => Response.json({ id: 'vt-after-refresh' }), {
      resolveCredentials: async () => {
        resolveCount++
        return currentCreds
      },
      publishInputImage: async () => {
        currentCreds = { ...creds, authToken: 'jt-fresh' }
        return 'https://oss.qoder.sh/fresh.png'
      },
      onBusinessRequest: req => {
        seenSubmittedAuthToken = req.credentials.authToken
      },
    }),
  )
  assert.equal(resolveCount, 2)
  assert.equal(seenSubmittedAuthToken, 'jt-fresh')
})
