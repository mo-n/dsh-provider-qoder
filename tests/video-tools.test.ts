import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { QoderTransport } from '../src/qoder/transport/index.ts'
import type { QoderVideoDownloadResult, QoderVideoSubmitRequest, QoderVideoTaskInfo } from '../src/qoder/videos.ts'
import { bindQoderVideoTools, QoderVideoArtifactDeliveryError } from '../src/dsh/video-tools.ts'
import { videoArtifactName } from '../src/dsh/video-artifacts.ts'
import { QODER_SETTING_DEFAULTS } from '../src/dsh/settings-contract.ts'

const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
const mp4Bytes = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0])

async function* chunksOf(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data.subarray(0, 8)
  yield data.subarray(8)
}

function fixture(options: {
  useSaveFileOnly?: boolean
  failSave?: boolean
  noPath?: boolean
  localFiles?: Record<string, Uint8Array>
  pollDeadlineMs?: number
  nowStepMs?: number
} = {}) {
  const tools = new Map<string, ToolDefinition>()
  const effects: Array<() => void> = []
  const saved: Array<{ name: string; bytes: Uint8Array; streamed: boolean }> = []
  const logs: Array<{ level: string; details: Record<string, unknown> }> = []
  const submitted: QoderVideoSubmitRequest[] = []
  const getCalls: string[] = []
  const downloadCalls: string[] = []
  let enabled = true
  let currentTime = 0
  let submitImpl = async (req: QoderVideoSubmitRequest) => {
    submitted.push(req)
    return { taskId: 'vt-1', requestId: 'req-1', model: 'wan30', seconds: req.durationSeconds ?? 5, size: req.size }
  }
  let getImpl = async (taskId: string): Promise<QoderVideoTaskInfo> => {
    getCalls.push(taskId)
    return { taskId, status: 'completed', model: 'wan30', seconds: 5, size: '1280x720', videoUrl: 'https://cdn.example/video.mp4?sig=topsecret' }
  }
  let downloadImpl = async (url: string): Promise<QoderVideoDownloadResult> => {
    downloadCalls.push(url)
    return { mediaType: 'video/mp4', stream: chunksOf(mp4Bytes) }
  }

  const transport = {
    submitVideo: (req: QoderVideoSubmitRequest) => submitImpl(req),
    getVideoTask: (taskId: string) => getImpl(taskId),
    downloadVideo: (url: string) => downloadImpl(url),
  } as unknown as QoderTransport

  const fs = {
    processPathFromHostPath: (hostPath: string) => options.noPath ? undefined : hostPath,
    resolve: async (path: string) => ({ targetKey: path }),
    readBytes: async (target: { targetKey: string }) => {
      const data = options.localFiles?.[target.targetKey]
      if (!data) throw new Error(`ENOENT: ${target.targetKey}`)
      return data
    },
  }

  const attachments: Record<string, unknown> = {
    fileHostPath: ({ name }: { name: string }) => `/attachments/${name}`,
  }
  if (!options.useSaveFileOnly) {
    attachments.saveFileStream = async ({ data, name }: { data: AsyncIterable<Uint8Array>; name: string }) => {
      if (options.failSave) throw new Error('disk full')
      const parts: Uint8Array[] = []
      for await (const chunk of data) parts.push(chunk)
      const bytes = new Uint8Array(Buffer.concat(parts))
      saved.push({ name, bytes, streamed: true })
      return { attachmentId: 'att-video-1', name, bytes: bytes.length }
    }
  } else {
    attachments.saveFile = async ({ data, name }: { data: Uint8Array; name: string }) => {
      if (options.failSave) throw new Error('disk full')
      saved.push({ name, bytes: data, streamed: false })
      return { attachmentId: 'att-video-1', name, bytes: data.length }
    }
  }

  const ctx = {
    tools: {
      register: (tool: ToolDefinition) => {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    attachments,
    get: (name: string) => name === 'fs' ? fs : undefined,
    inject: (_deps: string[], callback: (c: unknown) => void) => callback(ctx),
    effect: (factory: () => () => void) => { effects.push(factory()) },
  }

  const binding = bindQoderVideoTools(ctx as unknown as Context, {
    logger: {
      debug: (_msg, details) => logs.push({ level: 'debug', details: (details ?? {}) as Record<string, unknown> }),
      warn: (_msg, details) => logs.push({ level: 'warn', details: (details ?? {}) as Record<string, unknown> }),
    },
    resolveTransport: () => transport,
    getVideoGenEnabled: () => enabled,
    captureHostRun: () => ({ id: 'run-1' }),
    pollInitialDelayMs: 5,
    pollIntervalMs: 5,
    pollDeadlineMs: options.pollDeadlineMs ?? 50,
    now: () => currentTime,
    sleep: async ms => { currentTime += options.nowStepMs ?? ms },
  })

  const controller = new AbortController()
  const exec = { signal: controller.signal, agent: { session: { id: 'sess-1' } } } as ToolRunContext
  return {
    tools, saved, logs, submitted, getCalls, downloadCalls, exec, controller,
    setEnabled(value: boolean) { enabled = value; binding.refresh() },
    setSubmit(fn: typeof submitImpl) { submitImpl = fn },
    setGet(fn: typeof getImpl) { getImpl = fn },
    setDownload(fn: typeof downloadImpl) { downloadImpl = fn },
    dispose() { for (const dispose of effects.reverse()) dispose() },
  }
}

test('videoGenEnabled defaults to true and toggles VideoGen/VideoGenRetrieve registration', async () => {
  assert.equal(QODER_SETTING_DEFAULTS.videoGenEnabled, true)
  assert.match(videoArtifactName('../my clip.mp4', 'video/mp4'), /^my_clip-[0-9a-f-]+\.mp4$/u)
  assert.match(videoArtifactName('clip', 'video/webm'), /^clip-[0-9a-f-]+\.webm$/u)

  const f = fixture()
  assert.deepEqual([...f.tools.keys()], ['VideoGen', 'VideoGenRetrieve'])
  const gen = f.tools.get('VideoGen')!
  const retrieve = f.tools.get('VideoGenRetrieve')!

  f.setEnabled(false)
  assert.deepEqual([...f.tools.keys()], [])
  await assert.rejects(gen.execute({ name: 'a', mode: 'text_to_video', prompt: 'p' }, f.exec), /disabled/)
  await assert.rejects(retrieve.execute({ video_id: 'vt-1' }, f.exec), /disabled/)
  f.dispose()
})

test('VideoGen polls until completed, streams video to attachment store, and never logs signed URLs', async () => {
  const f = fixture()
  let polls = 0
  f.setGet(async taskId => {
    polls++
    f.getCalls.push(taskId)
    if (polls === 1) return { taskId, status: 'in_progress' }
    return { taskId, status: 'completed', model: 'wan30', seconds: 5, size: '1280x720', videoUrl: 'https://cdn.example/video.mp4?sig=topsecret' }
  })

  const result = await f.tools.get('VideoGen')!.execute({
    name: 'sunset',
    mode: 'text_to_video',
    prompt: 'Sunset over sea',
    size: '1280x720',
  }, f.exec) as Record<string, unknown>

  assert.equal(result.status, 'completed')
  assert.equal(result.taskId, 'vt-1')
  assert.equal(polls, 2)
  assert.equal(f.saved.length, 1)
  assert.equal(f.saved[0].streamed, true)
  assert.deepEqual(f.saved[0].bytes, mp4Bytes)
  assert.ok(!JSON.stringify(f.logs).includes('topsecret'))
  const rendered = f.tools.get('VideoGen')!.output.render!({} as never, result as never)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[1].type, 'file')
  f.dispose()
})

test('VideoGen supports wait: false, poll timeout, cancel after submit, and delivery errors preserving taskId', async () => {
  const f = fixture({ pollDeadlineMs: 10, nowStepMs: 5 })
  const immediate = await f.tools.get('VideoGen')!.execute({
    name: 'async-clip',
    mode: 'text_to_video',
    prompt: 'Clouds moving',
    wait: false,
  }, f.exec) as Record<string, unknown>
  assert.equal(immediate.status, 'queued')
  assert.equal(immediate.taskId, 'vt-1')
  assert.equal(f.getCalls.length, 0)

  f.setGet(async taskId => ({ taskId, status: 'in_progress' }))
  const timedOut = await f.tools.get('VideoGen')!.execute({
    name: 'slow-clip',
    mode: 'text_to_video',
    prompt: 'Slow clouds',
  }, f.exec) as Record<string, unknown>
  assert.equal(timedOut.status, 'in_progress')
  assert.equal(timedOut.taskId, 'vt-1')
  assert.match(String(timedOut.message), /VideoGenRetrieve/)
  assert.match(String(timedOut.message), /Do not call VideoGen again/)

  f.setGet(async () => {
    f.controller.abort()
    throw new DOMException('Aborted', 'AbortError')
  })
  await assert.rejects(
    f.tools.get('VideoGen')!.execute({ name: 'cancel-clip', mode: 'text_to_video', prompt: 'Cancel me' }, f.exec),
    /video_id=vt-1/,
  )
  f.dispose()

  const f2 = fixture({ failSave: true })
  await assert.rejects(
    f2.tools.get('VideoGen')!.execute({ name: 'fail-save', mode: 'text_to_video', prompt: 'Save fails' }, f2.exec),
    (err: unknown) => {
      assert.ok(err instanceof QoderVideoArtifactDeliveryError)
      assert.equal(err.taskId, 'vt-1')
      assert.ok(err.message.includes('VideoGenRetrieve'))
      assert.ok(!err.message.includes('topsecret'))
      return true
    },
  )
  assert.ok(!JSON.stringify(f2.logs).includes('topsecret'))
  f2.dispose()
})

test('VideoGen resolves first_frame and reference images from local fs, data URL, and public HTTPS URL', async () => {
  const f = fixture({ localFiles: { '/work/frame.png': pngBytes } })

  await f.tools.get('VideoGen')!.execute({
    name: 'from-local',
    mode: 'first_frame_to_video',
    prompt: 'Animate local frame',
    media: { first_frame: { type: 'image', source: '/work/frame.png' } },
    wait: false,
  }, f.exec)
  assert.deepEqual(f.submitted[0].inputReference, {
    role: 'first_frame', kind: 'bytes', data: pngBytes, mediaType: 'image/png',
  })

  const dataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`
  await f.tools.get('VideoGen')!.execute({
    name: 'from-data',
    mode: 'reference_to_video',
    prompt: 'Animate data url',
    media: { references: [{ type: 'image', source: dataUrl }] },
    wait: false,
  }, f.exec)
  assert.equal(f.submitted[1].inputReference?.role, 'reference')
  assert.equal(f.submitted[1].inputReference?.kind, 'bytes')

  await f.tools.get('VideoGen')!.execute({
    name: 'from-url',
    mode: 'reference_to_video',
    prompt: 'Animate url',
    media: { references: [{ type: 'image', source: 'https://cdn.example/ref.png' }] },
    wait: false,
  }, f.exec)
  assert.deepEqual(f.submitted[2].inputReference, {
    role: 'reference', kind: 'url', url: 'https://cdn.example/ref.png',
  })

  await assert.rejects(
    f.tools.get('VideoGen')!.execute({
      name: 'bad-http',
      mode: 'first_frame_to_video',
      prompt: 'http rejected',
      media: { first_frame: { type: 'image', source: 'http://cdn.example/ref.png' } },
      wait: false,
    }, f.exec),
    /HTTPS/,
  )

  await assert.rejects(
    f.tools.get('VideoGen')!.execute({
      name: 'bad-two-refs',
      mode: 'reference_to_video',
      prompt: 'two refs rejected',
      media: { references: [{ type: 'image', source: 'https://cdn.example/1.png' }, { type: 'image', source: 'https://cdn.example/2.png' }] },
      wait: false,
    }, f.exec),
    /exactly one/,
  )
  f.dispose()
})

test('VideoGenRetrieve remembers task filename, supports wait: true, handles failed tasks, and falls back to saveFile', async () => {
  const f = fixture({ useSaveFileOnly: true })
  await f.tools.get('VideoGen')!.execute({
    name: 'remembered-name',
    mode: 'text_to_video',
    prompt: 'Test retrieve',
    wait: false,
  }, f.exec)

  let checks = 0
  f.setGet(async taskId => {
    checks++
    if (checks === 1) return { taskId, status: 'queued' }
    return { taskId, status: 'completed', model: 'wan30', seconds: 5, size: '720P', videoUrl: 'https://cdn.example/video.mp4?sig=secret2' }
  })

  const pending = await f.tools.get('VideoGenRetrieve')!.execute({ video_id: 'vt-1' }, f.exec) as Record<string, unknown>
  assert.equal(pending.status, 'queued')
  assert.equal(f.saved.length, 0)

  const done = await f.tools.get('VideoGenRetrieve')!.execute({ video_id: 'vt-1', wait: true }, f.exec) as Record<string, unknown>
  assert.equal(done.status, 'completed')
  assert.equal(f.saved.length, 1)
  assert.equal(f.saved[0].streamed, false)
  assert.match(f.saved[0].name, /^remembered-name-/u)

  f.setGet(async taskId => ({ taskId, status: 'failed', error: { code: '5001', message: 'Backend error' } }))
  const failed = await f.tools.get('VideoGenRetrieve')!.execute({ video_id: 'vt-fail' }, f.exec) as Record<string, unknown>
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.error, { code: '5001', message: 'Backend error' })
  f.dispose()
})

test('saveVideoArtifact closes download stream on pre-iteration errors, aborts, and invalid media types', async () => {
  const { saveVideoArtifact } = await import('../src/dsh/video-artifacts.ts')
  const makeVideo = (mediaType = 'video/mp4') => {
    let closed = 0
    return {
      video: {
        mediaType,
        stream: chunksOf(mp4Bytes),
        close: async () => { closed++ },
      },
      closed: () => closed,
    }
  }
  const fs = { processPathFromHostPath: (p: string) => p }

  const v1 = makeVideo()
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    saveVideoArtifact({ fileHostPath: () => '/a', saveFileStream: async () => { throw new Error('unused') } }, fs, 'x', v1.video, aborted.signal),
  )
  assert.equal(v1.closed(), 1)

  const v2 = makeVideo('video/invalid')
  await assert.rejects(
    saveVideoArtifact({ fileHostPath: () => '/a', saveFileStream: async () => { throw new Error('unused') } }, fs, 'x', v2.video, new AbortController().signal),
    /Unsupported generated video media type/,
  )
  assert.equal(v2.closed(), 1)

  const v3 = makeVideo()
  await assert.rejects(
    saveVideoArtifact({ fileHostPath: () => '/a', saveFileStream: async () => { throw new Error('pre-iteration reject') } }, fs, 'x', v3.video, new AbortController().signal),
    /pre-iteration reject/,
  )
  assert.equal(v3.closed(), 1)

  // Standard AttachmentStore base throws ATTACHMENT_FILES_UNSUPPORTED without consuming stream -> fallback to saveFile.
  const v4 = makeVideo()
  let fallbackSaved: Uint8Array | undefined
  const unsupported = () => Object.assign(new Error('stream unsupported'), { code: 'ATTACHMENT_FILES_UNSUPPORTED' })
  const savedFromFallback = await saveVideoArtifact(
    {
      fileHostPath: ({ name }) => `/fallback/${name}`,
      saveFileStream: async () => { throw unsupported() },
      saveFile: async ({ data, name }) => {
        fallbackSaved = data
        return { attachmentId: 'att-fallback' as never, name: name ?? 'video.mp4', bytes: data.byteLength }
      },
    },
    fs,
    'fallback',
    v4.video,
    new AbortController().signal,
  )
  assert.match(savedFromFallback.path, /^\/fallback\/fallback-/u)
  assert.deepEqual(fallbackSaved, mp4Bytes)
  assert.equal(v4.closed(), 1)

  // If saveFileStream already consumed a chunk before rejecting, do NOT fall back to saveFile.
  const v5 = makeVideo()
  let fallbackCalled = false
  await assert.rejects(
    saveVideoArtifact(
      {
        fileHostPath: ({ name }) => `/fallback/${name}`,
        saveFileStream: async ({ data }) => {
          const it = data[Symbol.asyncIterator]()
          await it.next()
          throw unsupported()
        },
        saveFile: async ({ data, name }) => {
          fallbackCalled = true
          return { attachmentId: 'att-should-not-happen' as never, name: name ?? 'video.mp4', bytes: data.byteLength }
        },
      },
      fs,
      'consumed',
      v5.video,
      new AbortController().signal,
    ),
    /stream unsupported/,
  )
  assert.equal(fallbackCalled, false)
  assert.equal(v5.closed(), 1)
})

test('VideoGen polling retries transient errors with safe diagnostics and fails fast on permanent HTTP errors', async () => {
  const { QoderLlmError } = await import('../src/qoder/errors.ts')
  const tools = new Map<string, ToolDefinition>()
  const warns: Array<{ msg: string; detail: Record<string, unknown> }> = []
  let pollAttempt = 0
  let getImpl = async (taskId: string): Promise<QoderVideoTaskInfo> => ({ taskId, status: 'in_progress' })

  const transport = {
    submitVideo: async () => ({ taskId: 'vt-poll', requestId: 'req-poll', model: 'wan30', seconds: 5 }),
    getVideoTask: (taskId: string) => {
      pollAttempt++
      return getImpl(taskId)
    },
    downloadVideo: async () => ({ mediaType: 'video/mp4', stream: chunksOf(mp4Bytes) }),
  } as unknown as QoderTransport

  const ctx = {
    tools: { register: (t: ToolDefinition) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    attachments: {
      fileHostPath: ({ name }: { name: string }) => `/attachments/${name}`,
      saveFileStream: async ({ name }: { name: string }) => ({ attachmentId: 'att-poll', name, bytes: mp4Bytes.byteLength }),
    },
    get: () => ({ processPathFromHostPath: (p: string) => p }),
    inject: (_deps: string[], cb: (c: unknown) => void) => cb(ctx),
    effect: () => {},
  }

  let nowMs = 0
  bindQoderVideoTools(ctx as unknown as Context, {
    logger: {
      warn: (msg: string, detail?: unknown) => {
        warns.push({ msg, detail: (detail ?? {}) as Record<string, unknown> })
      },
    },
    resolveTransport: () => transport,
    getVideoGenEnabled: () => true,
    pollInitialDelayMs: 10,
    pollIntervalMs: 10,
    pollDeadlineMs: 1000,
    now: () => nowMs,
    sleep: async ms => { nowMs += ms },
  })

  const execCtx = {
    signal: new AbortController().signal,
    agent: { session: { id: 'sess-poll' } },
  } as unknown as ToolRunContext

  getImpl = async taskId => {
    if (pollAttempt === 1) {
      throw new QoderLlmError('transient reset', 'TRANSPORT', { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) })
    }
    if (pollAttempt === 2) {
      const err = new QoderLlmError('service unavailable', 'PROVIDER_ERROR')
      err.httpStatus = 503
      err.upstreamCode = '5030'
      throw err
    }
    return { taskId, status: 'completed', videoUrl: 'https://cdn.example/video.mp4?sign=secret' }
  }
  const recovered = await tools.get('VideoGen')!.execute({
    name: 'recovered',
    mode: 'text_to_video',
    prompt: 'Recover from transient errors',
  }, execCtx) as Record<string, unknown>
  assert.equal(recovered.status, 'completed')
  assert.equal(warns.length, 2)
  assert.equal(warns[0].detail.reason, 'Video request transport failed')
  assert.equal(warns[0].detail.errorCode, 'ECONNRESET')
  assert.equal(warns[1].detail.reason, 'Video request failed (HTTP 503)')
  assert.equal(warns[1].detail.httpStatus, 503)
  assert.equal(warns[1].detail.upstreamCode, '5030')

  for (const status of [403, 404]) {
    pollAttempt = 0
    nowMs = 0
    warns.length = 0
    getImpl = async () => {
      const err = new QoderLlmError(`http ${status}`, 'PROVIDER_ERROR')
      err.httpStatus = status
      throw err
    }
    await assert.rejects(
      tools.get('VideoGen')!.execute({
        name: `perm-${status}`,
        mode: 'text_to_video',
        prompt: `Fail fast on ${status}`,
      }, execCtx),
      /video_id=vt-poll.*Do not call VideoGen again/u,
    )
    assert.equal(pollAttempt, 1)
    assert.equal(warns.length, 0)
  }
})

test('VideoGen forwards session cwd, enforces polling deadline after sleep and during status fetch, and VideoGenRetrieve wraps cancellation', async () => {
  const resolvedCalls: Array<{ path: string; cwd?: string }> = []
  const tools = new Map<string, ToolDefinition>()
  let nowMs = 0
  let getCalls = 0
  let getImpl = async (taskId: string, _signal?: AbortSignal): Promise<QoderVideoTaskInfo> => ({ taskId, status: 'in_progress' })
  let sleepStep = 20

  const transport = {
    submitVideo: async () => ({ taskId: 'vt-cwd', requestId: 'req-cwd', model: 'wan30', seconds: 5 }),
    getVideoTask: (taskId: string, signal?: AbortSignal) => {
      getCalls++
      return getImpl(taskId, signal)
    },
    downloadVideo: async () => ({ mediaType: 'video/mp4', stream: chunksOf(mp4Bytes) }),
  } as unknown as QoderTransport

  const ctx = {
    tools: { register: (t: ToolDefinition) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    attachments: { fileHostPath: ({ name }: { name: string }) => `/attachments/${name}`, saveFileStream: async () => ({ attachmentId: 'a', name: 'v.mp4', bytes: 1 }) },
    get: () => ({
      processPathFromHostPath: (p: string) => p,
      resolve: async (path: string, opts?: { cwd?: string }) => {
        resolvedCalls.push({ path, cwd: opts?.cwd })
        return { targetKey: path }
      },
      readBytes: async () => pngBytes,
    }),
    inject: (_deps: string[], cb: (c: unknown) => void) => cb(ctx),
    effect: () => {},
  }

  bindQoderVideoTools(ctx as unknown as Context, {
    resolveTransport: () => transport,
    getVideoGenEnabled: () => true,
    pollInitialDelayMs: 20,
    pollIntervalMs: 20,
    pollDeadlineMs: 20,
    now: () => nowMs,
    sleep: async ms => { nowMs += sleepStep > 0 ? sleepStep : ms },
  })

  const execWithCwd = {
    signal: new AbortController().signal,
    agent: { session: { id: 'sess-cwd', header: { cwd: '/workspace/project' } } },
  } as unknown as ToolRunContext

  // sleep consumes the full 20ms deadline -> must not issue getVideoTask
  const out = await tools.get('VideoGen')!.execute({
    name: 'cwd-video',
    mode: 'first_frame_to_video',
    prompt: 'Relative frame',
    media: { first_frame: { type: 'image', source: 'frame.png' } },
  }, execWithCwd) as Record<string, unknown>
  assert.deepEqual(resolvedCalls, [{ path: 'frame.png', cwd: '/workspace/project' }])
  assert.equal(getCalls, 0)
  assert.equal(out.status, 'queued')

  // In-flight getVideoTask hits remaining polling budget timeout -> returns last pending status
  nowMs = 0
  sleepStep = 5
  getCalls = 0
  getImpl = async (taskId, signal) => {
    if (getCalls === 1) return { taskId, status: 'in_progress' }
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  const timedOutRetrieve = await tools.get('VideoGenRetrieve')!.execute({ video_id: 'vt-timeout', wait: true }, {
    signal: new AbortController().signal,
    agent: { session: { id: 'sess-timeout' } },
  } as unknown as ToolRunContext) as Record<string, unknown>
  assert.equal(timedOutRetrieve.status, 'in_progress')

  // Caller cancellation during VideoGenRetrieve wait preserves video_id guidance
  const cancelController = new AbortController()
  nowMs = 0
  sleepStep = 5
  getImpl = async (taskId, signal) => {
    if (getCalls === 2) {
      cancelController.abort(new DOMException('Cancelled', 'AbortError'))
      signal?.throwIfAborted()
    }
    return { taskId, status: 'in_progress' }
  }
  getCalls = 0
  await assert.rejects(
    tools.get('VideoGenRetrieve')!.execute({ video_id: 'vt-cancel', wait: true }, {
      signal: cancelController.signal,
      agent: { session: { id: 'sess-cancel' } },
    } as unknown as ToolRunContext),
    /video_id=vt-cancel.*VideoGenRetrieve/,
  )
})
