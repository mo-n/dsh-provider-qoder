/** Native DSH video generation and retrieval tools; Qoder transport owns every upstream operation. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { QoderTransport } from '../qoder/transport/index.ts'
import type { QoderHostRun } from '../qoder/turn.ts'
import { QoderLlmError } from '../qoder/errors.ts'
import {
  detectRasterImageMediaType,
  maxVideoInputImageBytes,
  qoderVideoSizes,
  validateVideoTaskId,
  videoFailureDetails,
  type QoderVideoInputReference,
  type QoderVideoMode,
  type QoderVideoSize,
  type QoderVideoTaskInfo,
} from '../qoder/videos.ts'
import type { QoderLogger } from '../qoder/transport/logging.ts'
import { saveVideoArtifact, type VideoArtifactAttachmentStore } from './video-artifacts.ts'

export const defaultVideoPollInitialDelayMs = 2_000
export const defaultVideoPollIntervalMs = 10_000
export const defaultVideoPollDeadlineMs = 10 * 60 * 1_000
const maxRememberedTaskNames = 256
const maxInputDataUrlCharacters = 4 * Math.ceil(maxVideoInputImageBytes / 3) + 1024

export interface QoderVideoToolsOptions {
  logger?: QoderLogger
  resolveTransport(): QoderTransport
  getVideoGenEnabled(): boolean
  captureHostRun?(sessionId: string): QoderHostRun | undefined
  pollInitialDelayMs?: number
  pollIntervalMs?: number
  pollDeadlineMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Recovery metadata identifies the completed task; never resubmit VideoGen. */
export class QoderVideoArtifactDeliveryError extends Error {
  readonly code = 'VIDEO_DELIVERY_FAILED'
  readonly taskId: string
  declare readonly videoUrl: string

  constructor(taskId: string, videoUrl: string, cause: unknown) {
    super(`Qoder video task completed, but file delivery failed: ${videoFailureDetails(cause).reason}. Do not call VideoGen again; call VideoGenRetrieve with video_id=${taskId} to retry delivery.`, { cause })
    this.name = 'QoderVideoArtifactDeliveryError'
    this.taskId = taskId
    Object.defineProperty(this, 'videoUrl', { value: videoUrl, enumerable: false })
  }
}

function nonblank(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} must be a non-empty string`)
  return value
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function decodeInputImageDataUrl(raw: string): { data: Uint8Array; mediaType: string } {
  if (raw.length > maxInputDataUrlCharacters) {
    throw new QoderLlmError(`Input image exceeds the ${maxVideoInputImageBytes} byte limit.`, 'INVALID_REQUEST')
  }
  const header = /^data:(image\/[a-z0-9.+-]+);base64,/iu.exec(raw)
  if (!header?.[1]) {
    throw new QoderLlmError('Input image data URL must be a base64-encoded image.', 'INVALID_REQUEST')
  }
  const encoded = raw.slice(header[0].length).replace(/\s+/gu, '')
  if (encoded.length === 0 || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
    throw new QoderLlmError('Input image data URL contains invalid base64 data.', 'INVALID_REQUEST')
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  if (Math.floor(3 * encoded.length / 4) - padding > maxVideoInputImageBytes) {
    throw new QoderLlmError(`Input image exceeds the ${maxVideoInputImageBytes} byte limit.`, 'INVALID_REQUEST')
  }
  const data = new Uint8Array(Buffer.from(encoded, 'base64'))
  const detected = detectRasterImageMediaType(data)
  if (!detected) {
    throw new QoderLlmError('Input image must be a supported raster image (PNG, JPEG, WebP, or GIF).', 'INVALID_REQUEST')
  }
  return { data, mediaType: detected }
}

type VideoMediaArg = {
  first_frame?: { type: 'image'; source: string }
  references?: Array<{ type: 'image'; source: string }>
}

type VideoFileSystem = Pick<FileSystem, 'processPathFromHostPath'>
  & Partial<Pick<FileSystem, 'resolve' | 'readBytes'>>

async function resolveInputReference(
  mode: QoderVideoMode,
  media: VideoMediaArg | undefined,
  fs: VideoFileSystem,
  signal: AbortSignal,
  cwd?: string,
): Promise<QoderVideoInputReference | undefined> {
  if (mode === 'text_to_video') {
    if (media?.first_frame !== undefined || (media?.references !== undefined && media.references.length > 0)) {
      throw new QoderLlmError('VideoGen text_to_video mode does not accept media input.', 'INVALID_REQUEST')
    }
    return undefined
  }

  let source: string | undefined
  let role: 'first_frame' | 'reference'
  if (mode === 'first_frame_to_video') {
    role = 'first_frame'
    if (media?.references !== undefined && media.references.length > 0) {
      throw new QoderLlmError('VideoGen first_frame_to_video mode only accepts media.first_frame.', 'INVALID_REQUEST')
    }
    source = media?.first_frame?.source
    if (!source?.trim()) {
      throw new QoderLlmError('VideoGen first_frame_to_video mode requires media.first_frame.', 'INVALID_REQUEST')
    }
  } else {
    role = 'reference'
    if (media?.first_frame !== undefined) {
      throw new QoderLlmError('VideoGen reference_to_video mode only accepts media.references.', 'INVALID_REQUEST')
    }
    const refs = media?.references
    if (!Array.isArray(refs) || refs.length !== 1 || !refs[0]?.source?.trim()) {
      throw new QoderLlmError('VideoGen reference_to_video mode requires exactly one image in media.references.', 'INVALID_REQUEST')
    }
    source = refs[0].source
  }

  const trimmed = source.trim()
  if (/^https:\/\//iu.test(trimmed)) {
    return { role, kind: 'url', url: trimmed }
  }
  if (/^http:\/\//iu.test(trimmed)) {
    throw new QoderLlmError('VideoGen input image URL must use HTTPS.', 'INVALID_REQUEST')
  }
  if (/^data:/iu.test(trimmed)) {
    const decoded = decodeInputImageDataUrl(trimmed)
    return { role, kind: 'bytes', data: decoded.data, mediaType: decoded.mediaType }
  }
  if (typeof fs.resolve !== 'function' || typeof fs.readBytes !== 'function') {
    throw new QoderLlmError('Host filesystem does not support reading local input images.', 'INVALID_REQUEST')
  }
  const target = await fs.resolve(trimmed, { ...cwd === undefined ? {} : { cwd }, signal })
  const data = await fs.readBytes(target, signal, maxVideoInputImageBytes)
  const detected = detectRasterImageMediaType(data)
  if (!detected) {
    throw new QoderLlmError('Input image must be a supported raster image (PNG, JPEG, WebP, or GIF).', 'INVALID_REQUEST')
  }
  return { role, kind: 'bytes', data, mediaType: detected }
}

function rememberTaskName(store: Map<string, string>, taskId: string, name: string): void {
  store.delete(taskId)
  store.set(taskId, name)
  while (store.size > maxRememberedTaskNames) {
    const oldest = store.keys().next()
    if (oldest.done) break
    store.delete(oldest.value)
  }
}

const transientNetworkErrorCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
])

function isTransientVideoPollError(error: unknown): boolean {
  if (error instanceof QoderLlmError) {
    if (error.code === 'TRANSPORT' || error.code === 'TIMEOUT') return true
    if (typeof error.httpStatus === 'number') {
      return error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500
    }
    return false
  }
  if (error instanceof Error && error.name === 'TimeoutError') return true
  const code = videoFailureDetails(error).errorCode
  return code !== undefined && transientNetworkErrorCodes.has(code)
}

function renderVideoToolOutput(_args: unknown, value: unknown) {
  const record = value as { attachment?: { attachmentId: string; name: string; bytes: number } }
  if (record.attachment) {
    return [
      { type: 'text' as const, text: JSON.stringify(value) },
      { type: 'file' as const, attachment: { ...record.attachment, attachmentId: AttachmentId(record.attachment.attachmentId) } },
    ]
  }
  return [{ type: 'text' as const, text: JSON.stringify(value) }]
}

function formatVideoSpecs(task: { model?: string; seconds?: number; size?: string }): Record<string, unknown> {
  return {
    ...task.model !== undefined ? { model: task.model } : {},
    ...task.seconds !== undefined ? { seconds: task.seconds } : {},
    ...task.size !== undefined ? { size: task.size } : {},
  }
}

/** Register VideoGen and VideoGenRetrieve only while enabled and supported by host capabilities. */
export function bindQoderVideoTools(ctx: Context, options: QoderVideoToolsOptions): { refresh(): void } {
  const registrations = new Set<() => void>()
  const refreshers = new Set<() => void>()
  const taskNames = new Map<string, string>()
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const pollInitialDelayMs = options.pollInitialDelayMs ?? defaultVideoPollInitialDelayMs
  const pollIntervalMs = options.pollIntervalMs ?? defaultVideoPollIntervalMs
  const pollDeadlineMs = options.pollDeadlineMs ?? defaultVideoPollDeadlineMs

  const pollUntilSettled = async (
    transport: QoderTransport,
    taskId: string,
    sessionId: string | undefined,
    signal: AbortSignal,
    initialStatus: QoderVideoTaskInfo['status'] = 'queued',
  ): Promise<QoderVideoTaskInfo> => {
    const deadline = now() + pollDeadlineMs
    let delay = pollInitialDelayMs
    let last: QoderVideoTaskInfo = { taskId, status: initialStatus }
    while (true) {
      const remaining = deadline - now()
      if (remaining <= 0) return last
      await sleep(Math.min(delay, remaining), signal)
      signal.throwIfAborted()
      const budget = deadline - now()
      if (budget <= 0) return last
      const budgetSignal = AbortSignal.timeout(budget)
      const pollSignal = AbortSignal.any([signal, budgetSignal])
      try {
        last = await transport.getVideoTask!(taskId, pollSignal, sessionId)
      } catch (error) {
        if (signal.aborted) throw error
        if (budgetSignal.aborted || deadline - now() <= 0) return last
        if (!isTransientVideoPollError(error)) throw error
        // Transient poll errors do not imply the task failed; keep checking until deadline.
        options.logger?.warn?.('[Qoder Video] Status poll failed; continuing', { taskId, ...videoFailureDetails(error) })
      }
      if (last.status === 'completed' || last.status === 'failed') return last
      delay = pollIntervalMs
    }
  }

  const deliverCompletedVideo = async (
    transport: QoderTransport,
    attachments: VideoArtifactAttachmentStore,
    fs: VideoFileSystem,
    name: string,
    task: QoderVideoTaskInfo,
    signal: AbortSignal,
  ) => {
    if (!task.videoUrl) {
      throw new QoderVideoArtifactDeliveryError(task.taskId, '', new Error('Video download rejected'))
    }
    const started = now()
    options.logger?.debug?.('[Qoder Video] Delivery started', { taskId: task.taskId, stage: 'video-delivery' })
    try {
      const video = await transport.downloadVideo!(task.videoUrl, signal)
      const artifact = await saveVideoArtifact(attachments, fs, name, video, signal)
      options.logger?.debug?.('[Qoder Video] Delivery completed', {
        taskId: task.taskId,
        stage: 'video-delivery',
        durationMs: now() - started,
        bytes: artifact.attachment.bytes,
      })
      return artifact
    } catch (error) {
      options.logger?.warn?.('[Qoder Video] Delivery failed', {
        taskId: task.taskId,
        stage: 'video-delivery',
        durationMs: now() - started,
        cancelled: signal.aborted,
        ...videoFailureDetails(error),
      })
      throw new QoderVideoArtifactDeliveryError(task.taskId, task.videoUrl, error)
    }
  }

  ctx.inject(['tools', 'attachments', 'fs'], videoCtx => {
    let removeGen: (() => void) | undefined
    let removeRetrieve: (() => void) | undefined
    const fs = videoCtx.get('fs') as VideoFileSystem | undefined

    const refresh = () => {
      const transport = options.resolveTransport()
      const available = options.getVideoGenEnabled()
        && typeof transport.submitVideo === 'function'
        && typeof transport.getVideoTask === 'function'
        && typeof transport.downloadVideo === 'function'
        && typeof fs?.processPathFromHostPath === 'function'
        && typeof videoCtx.attachments.fileHostPath === 'function'
        && (typeof videoCtx.attachments.saveFileStream === 'function' || typeof videoCtx.attachments.saveFile === 'function')
      if (!available) {
        removeGen?.(); removeGen = undefined
        removeRetrieve?.(); removeRetrieve = undefined
        return
      }
      if (!removeGen) {
        removeGen = videoCtx.tools.register(defineTool({
          name: 'VideoGen',
          description: 'Generate a video with Qoder and save it as a durable file. Call only when the user explicitly asks for a video; generation may consume credits and cannot be cancelled after submission. Supports text_to_video, first_frame_to_video, and reference_to_video. Never call VideoGen again after a timeout, cancellation, or delivery failure once a taskId is returned; use VideoGenRetrieve with that video_id instead.',
          parameters: {
            name: { type: 'string', required: true, description: 'Display filename; directory components are removed.' },
            mode: {
              type: 'string',
              required: true,
              enum: ['text_to_video', 'first_frame_to_video', 'reference_to_video'],
              description: 'Generation mode: text_to_video accepts no media; first_frame_to_video requires media.first_frame; reference_to_video requires one image in media.references.',
            },
            prompt: { type: 'string', required: true, description: 'Detailed description of subject motion, camera movement, lighting, and style.' },
            media: {
              type: 'object',
              additionalProperties: false,
              description: 'Optional input image grouped by role. Currently limited to one image.',
              properties: {
                first_frame: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    type: { type: 'string', required: true, enum: ['image'] },
                    source: { type: 'string', required: true, description: 'Local file path, public HTTPS URL, or base64 image data URL.' },
                  },
                },
                references: {
                  type: 'array',
                  description: 'Reference media array; currently accepts exactly one image.',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      type: { type: 'string', required: true, enum: ['image'] },
                      source: { type: 'string', required: true, description: 'Local file path, public HTTPS URL, or base64 image data URL.' },
                    },
                  },
                },
              },
            },
            size: {
              type: 'string',
              enum: [...qoderVideoSizes],
              description: 'Output size or resolution tier. Omit for server-side adaptive output.',
            },
            duration_seconds: {
              type: 'integer',
              description: 'Video duration in seconds (integer from 2 to 30; defaults to 5).',
            },
            wait: {
              type: 'boolean',
              description: 'Wait for completion and download the video file (defaults to true). Set false to return the taskId immediately.',
            },
          },
          output: {
            schema: { type: 'json' },
            render: renderVideoToolOutput,
          },
          async execute(args, exec) {
            if (!options.getVideoGenEnabled()) throw new Error('Qoder video generation is disabled.')
            nonblank(args.name, 'name')
            nonblank(args.prompt, 'prompt')
            const mode = args.mode as QoderVideoMode
            const durationSeconds = args.duration_seconds ?? 5
            if (!Number.isInteger(durationSeconds) || durationSeconds < 2 || durationSeconds > 30) {
              throw new Error('duration_seconds must be an integer between 2 and 30')
            }
            const size = args.size as QoderVideoSize | undefined
            if (size !== undefined && !(qoderVideoSizes as readonly string[]).includes(size)) {
              throw new Error(`size must be one of: ${qoderVideoSizes.join(', ')}`)
            }
            const transport = options.resolveTransport()
            if (!transport.submitVideo || !transport.getVideoTask || !transport.downloadVideo || !fs) {
              throw new Error('Qoder video generation is unavailable.')
            }
            exec.signal.throwIfAborted()
            const cwd = (exec.agent?.session as { header?: { cwd?: string } } | undefined)?.header?.cwd
            const inputReference = await resolveInputReference(mode, args.media, fs, exec.signal, cwd)
            const sessionId = exec.agent?.session.id
            const hostRun = sessionId === undefined ? undefined : options.captureHostRun?.(sessionId)
            exec.signal.throwIfAborted()
            const submitted = await transport.submitVideo({
              mode,
              prompt: args.prompt,
              size,
              durationSeconds,
              inputReference,
              sessionId,
              hostRun,
            }, exec.signal)
            rememberTaskName(taskNames, submitted.taskId, args.name)

            if (args.wait === false) {
              return {
                status: 'queued',
                taskId: submitted.taskId,
                requestId: submitted.requestId,
                ...formatVideoSpecs({ model: submitted.model, seconds: submitted.seconds, size: submitted.size }),
                message: `Video task submitted (video_id=${submitted.taskId}). Call VideoGenRetrieve with this video_id to check status and download when ready. Do not call VideoGen again for this task.`,
              }
            }

            let task: QoderVideoTaskInfo
            try {
              task = await pollUntilSettled(transport, submitted.taskId, sessionId, exec.signal, 'queued')
            } catch (error) {
              if (exec.signal.aborted) {
                throw new QoderLlmError(
                  `Waiting for video task was cancelled after submission (video_id=${submitted.taskId}). The task may still be running upstream; do not call VideoGen again. Use VideoGenRetrieve with video_id=${submitted.taskId}.`,
                  'ABORTED',
                  { cause: error },
                )
              }
              throw new QoderLlmError(
                `Failed while waiting for video task (video_id=${submitted.taskId}). Do not call VideoGen again; use VideoGenRetrieve with video_id=${submitted.taskId}.`,
                'PROVIDER_ERROR',
                { cause: error },
              )
            }

            if (task.status === 'failed') {
              const detail = task.error ? `${task.error.code}: ${task.error.message}` : 'Unknown error'
              throw new QoderLlmError(`Qoder video generation failed (video_id=${submitted.taskId}): ${detail}`, 'PROVIDER_ERROR')
            }
            if (task.status !== 'completed') {
              return {
                status: task.status,
                taskId: submitted.taskId,
                requestId: submitted.requestId,
                ...formatVideoSpecs({
                  model: task.model ?? submitted.model,
                  seconds: task.seconds ?? submitted.seconds,
                  size: task.size ?? submitted.size,
                }),
                message: `Video task is still ${task.status} after waiting (video_id=${submitted.taskId}). Do not call VideoGen again; use VideoGenRetrieve with video_id=${submitted.taskId}.`,
              }
            }

            const artifact = await deliverCompletedVideo(transport, videoCtx.attachments, fs, args.name, task, exec.signal)
            const { attachmentId, name, bytes } = artifact.attachment
            return {
              status: 'completed',
              taskId: task.taskId,
              requestId: submitted.requestId,
              path: artifact.path,
              ...formatVideoSpecs({
                model: task.model ?? submitted.model,
                seconds: task.seconds ?? submitted.seconds,
                size: task.size ?? submitted.size,
              }),
              attachment: { attachmentId, name, bytes },
            }
          },
        }))
      }
      if (!removeRetrieve) {
        removeRetrieve = videoCtx.tools.register(defineTool({
          name: 'VideoGenRetrieve',
          description: 'Check the status of a Qoder video generation task by video_id. When completed, downloads and saves the video as a durable file without resubmitting generation.',
          parameters: {
            video_id: { type: 'string', required: true, description: 'The task ID returned by VideoGen.' },
            name: { type: 'string', description: 'Optional display filename when saving the video.' },
            wait: { type: 'boolean', description: 'Wait until the task finishes before returning (defaults to false).' },
          },
          output: {
            schema: { type: 'json' },
            render: renderVideoToolOutput,
          },
          async execute(args, exec) {
            if (!options.getVideoGenEnabled()) throw new Error('Qoder video generation is disabled.')
            const taskId = validateVideoTaskId(args.video_id)
            const transport = options.resolveTransport()
            if (!transport.getVideoTask || !transport.downloadVideo || !fs) {
              throw new Error('Qoder video retrieval is unavailable.')
            }
            const sessionId = exec.agent?.session.id
            exec.signal.throwIfAborted()
            let task: QoderVideoTaskInfo
            try {
              task = await transport.getVideoTask(taskId, exec.signal, sessionId)
              if (args.wait === true && task.status !== 'completed' && task.status !== 'failed') {
                task = await pollUntilSettled(transport, taskId, sessionId, exec.signal, task.status)
              }
            } catch (error) {
              if (exec.signal.aborted) {
                throw new QoderLlmError(
                  `Waiting for video task was cancelled (video_id=${taskId}). Do not call VideoGen again; retry with VideoGenRetrieve using video_id=${taskId}.`,
                  'ABORTED',
                  { cause: error },
                )
              }
              throw new QoderLlmError(
                `Failed while checking video task (video_id=${taskId}). Do not call VideoGen again; retry with VideoGenRetrieve using video_id=${taskId}.`,
                'PROVIDER_ERROR',
                { cause: error },
              )
            }
            if (task.status === 'failed') {
              return {
                status: 'failed',
                taskId: task.taskId,
                ...formatVideoSpecs(task),
                error: task.error ? { code: task.error.code, message: task.error.message } : { code: 'unknown', message: 'Unknown error' },
              }
            }
            if (task.status !== 'completed') {
              return {
                status: task.status,
                taskId: task.taskId,
                ...formatVideoSpecs(task),
                message: `Video task ${task.taskId} is still ${task.status}. Check again later with VideoGenRetrieve.`,
              }
            }
            const fileName = args.name?.trim() || taskNames.get(taskId) || `video_${taskId.slice(0, 12)}`
            const artifact = await deliverCompletedVideo(transport, videoCtx.attachments, fs, fileName, task, exec.signal)
            const { attachmentId, name, bytes } = artifact.attachment
            return {
              status: 'completed',
              taskId: task.taskId,
              path: artifact.path,
              ...formatVideoSpecs(task),
              attachment: { attachmentId, name, bytes },
            }
          },
        }))
      }
    }

    refreshers.add(refresh)
    refresh()
    const dispose = () => {
      refreshers.delete(refresh)
      removeGen?.(); removeGen = undefined
      removeRetrieve?.(); removeRetrieve = undefined
    }
    registrations.add(dispose)
    videoCtx.effect(() => () => { registrations.delete(dispose); dispose() })
  })

  ctx.effect(() => () => {
    for (const dispose of registrations) dispose()
    registrations.clear()
    taskNames.clear()
  })

  return { refresh: () => { for (const refresh of refreshers) refresh() } }
}
