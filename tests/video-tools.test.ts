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
  const f = fixture({ pollDeadlineMs: 10, nowStepMs: 15 })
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
