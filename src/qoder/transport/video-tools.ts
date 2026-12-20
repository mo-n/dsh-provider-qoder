/** Qoder video submission, status retrieval, and validated streaming download protocols. */
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { QoderLlmError } from '../errors.ts'
import {
  qoderVideoSizes,
  videoFailureDetails,
  type QoderVideoDownloadResult,
  type QoderVideoInputReference,
  type QoderVideoMode,
  type QoderVideoSize,
  type QoderVideoSubmitRequest,
  type QoderVideoSubmitResult,
  type QoderVideoTaskError,
  type QoderVideoTaskInfo,
  type QoderVideoTaskStatus,
} from '../videos.ts'
import type { QoderLogger } from './logging.ts'
import type { QoderEndpointRoute } from './endpoint-discovery.ts'
import { getQoderVideoStatusUrl, getQoderVideoSubmitUrl, type QoderRegion } from './endpoints.ts'
import { pinnedDownload } from './image-tools.ts'
import { isPublicIpAddress } from './public-ip.ts'
import { buildAuthHeaders, type CosyCredentials } from './wire/cosy.ts'
import { qoderEncodeBody } from './wire/encoding.ts'
import { qoderSessionId, qoderTurnTracker } from './wire/prepare.ts'
import { qoderIdeVersion } from './wire/client-identity.ts'
import { defaultMaxErrorBytes, defaultMaxJsonBytes, readLimitedText } from './request.ts'
import type { QoderBusinessRequest } from './business-finish.ts'

export const qoderDefaultVideoModel = 'wan30'
export const maxVideoInputImageBytes = 10 * 1024 * 1024
export const maxVideoBytes = 256 * 1024 * 1024
export const defaultVideoSubmitTimeoutMs = 60_000
export const defaultVideoStatusTimeoutMs = 30_000
export const defaultVideoDownloadTimeoutMs = 600_000
export const maxVideoRedirects = 5

const videoModes = new Set<QoderVideoMode>(['text_to_video', 'first_frame_to_video', 'reference_to_video'])
const videoSizes = new Set<string>(qoderVideoSizes)

type Obj = Record<string, unknown>
const record = (value: unknown): Obj | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function pickString(obj: Obj | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const found = nonEmptyString(obj[key])
    if (found !== undefined) return found
  }
  return undefined
}

function pickFiniteNumber(obj: Obj | undefined, keys: readonly string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function safeUpstreamCode(raw: string): string | undefined {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return undefined }
  const visit = (candidate: unknown, depth = 0): string | undefined => {
    if (depth > 4 || candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
    const object = candidate as Record<string, unknown>
    for (const key of ['code', 'error_code', 'errorCode', 'errCode']) {
      const field = object[key]
      const normalized = typeof field === 'number' && Number.isFinite(field) ? String(field)
        : typeof field === 'string' ? field.trim() : undefined
      if (normalized && /^-?\d{1,16}$/u.test(normalized) && !/^-?0+$/u.test(normalized)) return normalized
    }
    for (const key of ['error', 'details', 'data', 'payload', 'body']) {
      const nested = visit(object[key], depth + 1)
      if (nested) return nested
    }
    return undefined
  }
  return visit(value)
}

function sanitizeUpstreamErrorText(raw: string, maxLength: number): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/giu, '[redacted-url]')
    .replace(/data:[^\s"'<>]+/giu, '[redacted-data-url]')
    .trim()
    .slice(0, maxLength)
}

function safeTaskErrorCode(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw === 'string' && raw.trim().length > 0) return sanitizeUpstreamErrorText(raw, 64)
  return undefined
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'AbortError'
    || ('code' in error && (error.code === 'ABORTED' || error.code === 'ABORT_ERR'))
  )
}

/** Detect PNG, JPEG, WebP, or GIF magic bytes for video input references. */
export function detectRasterImageMediaType(bytes: Uint8Array): string | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (b.length >= 6 && /^GIF8[79]a$/u.test(b.toString('ascii', 0, 6))) return 'image/gif'
  return undefined
}

/** Detect MP4, QuickTime, WebM/Matroska, AVI, or Ogg magic bytes. */
export function detectVideoMediaType(bytes: Uint8Array): string | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    const brand = b.toString('ascii', 8, 12)
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm'
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'AVI ') return 'video/x-msvideo'
  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS') return 'video/ogg'
  return undefined
}

function validatePublicUrl(raw: string, requireHttps: boolean, label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Unsafe ${label} URL`)
  }
  const allowedProtocol = requireHttps ? url.protocol === 'https:' : (url.protocol === 'https:' || url.protocol === 'http:')
  if (!allowedProtocol) throw new Error(`Unsafe ${label} URL`)
  if (url.username || url.password) throw new Error(`Unsafe ${label} URL`)
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if (!hostname) throw new Error(`Unsafe ${label} URL`)
  if (isIP(hostname)) {
    if (!isPublicIpAddress(hostname)) throw new Error(`Unsafe ${label} address`)
    return url
  }
  if (!hostname.includes('.')) throw new Error(`Unsafe ${label} URL`)
  if (/(?:^|\.)(?:localhost|local|internal|test|invalid)$/iu.test(hostname)) throw new Error(`Unsafe ${label} URL`)
  return url
}

function validateInputReference(mode: QoderVideoMode, ref: QoderVideoInputReference | undefined): void {
  if (mode === 'text_to_video') {
    if (ref !== undefined) {
      throw new QoderLlmError('VideoGen text_to_video mode does not accept media input.', 'INVALID_REQUEST')
    }
    return
  }
  const expectedRole = mode === 'first_frame_to_video' ? 'first_frame' : 'reference'
  if (ref === undefined) {
    throw new QoderLlmError(`VideoGen ${mode} mode requires a ${expectedRole} image.`, 'INVALID_REQUEST')
  }
  if (ref.role !== expectedRole) {
    throw new QoderLlmError(`VideoGen ${mode} mode requires inputReference role "${expectedRole}".`, 'INVALID_REQUEST')
  }
  if (ref.kind === 'url') {
    try {
      validatePublicUrl(ref.url, true, 'video')
    } catch {
      throw new QoderLlmError('VideoGen input image URL must be a public HTTPS URL without credentials.', 'INVALID_REQUEST')
    }
    return
  }
  if (ref.data.byteLength === 0) {
    throw new QoderLlmError('VideoGen input image is empty.', 'INVALID_REQUEST')
  }
  if (ref.data.byteLength > maxVideoInputImageBytes) {
    throw new QoderLlmError(`VideoGen input image exceeds the ${maxVideoInputImageBytes} byte limit.`, 'INVALID_REQUEST')
  }
  const detected = detectRasterImageMediaType(ref.data)
  if (!detected) {
    throw new QoderLlmError('VideoGen input image must be a supported raster image (PNG, JPEG, WebP, or GIF).', 'INVALID_REQUEST')
  }
}

export function validateVideoGeneration(request: QoderVideoSubmitRequest): void {
  if (!videoModes.has(request.mode)) {
    throw new QoderLlmError(`Unsupported VideoGen mode "${String(request.mode)}".`, 'INVALID_REQUEST')
  }
  if (!nonEmptyString(request.prompt)) {
    throw new QoderLlmError('VideoGen requires a non-empty prompt.', 'INVALID_REQUEST')
  }
  if (request.size !== undefined && !videoSizes.has(request.size)) {
    throw new QoderLlmError(`VideoGen size must be one of: ${qoderVideoSizes.join(', ')}.`, 'INVALID_REQUEST')
  }
  const duration = request.durationSeconds ?? 5
  if (!Number.isInteger(duration) || duration < 2 || duration > 30) {
    throw new QoderLlmError('VideoGen duration_seconds must be an integer between 2 and 30.', 'INVALID_REQUEST')
  }
  validateInputReference(request.mode, request.inputReference)
}

export function validateVideoTaskId(taskId: string): string {
  const trimmed = nonEmptyString(taskId)
  if (!trimmed || trimmed.length > 256 || /[\s/?#\\\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new QoderLlmError('VideoGenRetrieve requires a valid video_id.', 'INVALID_REQUEST')
  }
  return trimmed
}

export interface VideoToolDependencies {
  logger?: QoderLogger
  fetch: typeof fetch
  region: QoderRegion
  endpointRoute?: QoderEndpointRoute
  assertDispatchAllowed?: () => void
  onBusinessRequest?: (request: QoderBusinessRequest) => void
  resolveCredentials: (signal?: AbortSignal) => Promise<CosyCredentials>
  refreshCredentials?: (rejected: CosyCredentials, signal?: AbortSignal) => Promise<CosyCredentials>
  publishInputImage?: (data: Uint8Array, mediaType: string, credentials: CosyCredentials, signal: AbortSignal) => Promise<string>
  submitTimeoutMs?: number
  statusTimeoutMs?: number
  downloadTimeoutMs?: number
  resolveDownloadAddresses?: (hostname: string) => Promise<readonly string[]>
  download?: (url: string, init: RequestInit, addresses: readonly string[]) => Promise<Response>
}

function abortableOperation<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}

function parseTaskStatus(raw: string | undefined): QoderVideoTaskStatus {
  switch (raw) {
    case 'queued':
    case 'in_progress':
    case 'completed':
    case 'failed':
      return raw
    default:
      return 'in_progress'
  }
}

function parseTaskInfo(payload: unknown): QoderVideoTaskInfo {
  const root = record(payload)
  const taskId = pickString(root, ['id', 'taskId', 'task_id'])
  if (!taskId) {
    throw new QoderLlmError('Qoder video status response did not include a task id.', 'MALFORMED_RESPONSE')
  }
  const model = pickString(root, ['model'])
  const prompt = pickString(root, ['prompt'])
  const videoUrl = pickString(root, ['video_url', 'videoUrl'])
  const seconds = pickFiniteNumber(root, ['seconds'])
  const size = pickString(root, ['size'])
  const createdAt = pickFiniteNumber(root, ['created_at'])
  const completedAt = pickFiniteNumber(root, ['completed_at'])
  const expiresAt = pickFiniteNumber(root, ['expires_at'])
  const errObj = record(root?.error)
  const errCode = safeTaskErrorCode(errObj?.code)
  const rawErrMsg = pickString(errObj, ['message'])
  const errMsg = rawErrMsg === undefined ? undefined : sanitizeUpstreamErrorText(rawErrMsg, 256)
  const error: QoderVideoTaskError | undefined = errCode !== undefined || errMsg !== undefined
    ? { code: errCode ?? 'unknown', message: errMsg ?? 'Unknown error' }
    : undefined
  return {
    taskId,
    status: parseTaskStatus(pickString(root, ['status'])),
    ...model !== undefined ? { model } : {},
    ...prompt !== undefined ? { prompt } : {},
    ...videoUrl !== undefined ? { videoUrl } : {},
    ...seconds !== undefined ? { seconds } : {},
    ...size !== undefined ? { size } : {},
    ...error !== undefined ? { error } : {},
    ...createdAt !== undefined ? { createdAt } : {},
    ...completedAt !== undefined ? { completedAt } : {},
    ...expiresAt !== undefined ? { expiresAt } : {},
  }
}

function safeVideoDiagnosticUrl(raw: string): { protocol?: string; hostname?: string; hasQuery: boolean; rejection?: string } {
  try {
    const url = validatePublicUrl(raw, false, 'video')
    return { protocol: url.protocol, hostname: url.hostname, hasQuery: url.search.length > 0 }
  } catch (error) {
    return { hasQuery: false, rejection: videoFailureDetails(error).reason }
  }
}

export async function submitVideo(
  request: QoderVideoSubmitRequest,
  deps: VideoToolDependencies,
  signal?: AbortSignal,
): Promise<QoderVideoSubmitResult> {
  validateVideoGeneration(request)
  signal?.throwIfAborted()
  const requestId = randomUUID()
  const seconds = request.durationSeconds ?? 5
  const timeout = AbortSignal.timeout(deps.submitTimeoutMs ?? defaultVideoSubmitTimeoutMs)
  const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const route = deps.endpointRoute
  const endpoint = route?.endpoint
  const url = getQoderVideoSubmitUrl(deps.region, endpoint?.origin)
  const started = Date.now()

  deps.logger?.debug?.('[Qoder Video] Submitting task', {
    requestId,
    region: deps.region,
    mode: request.mode,
    seconds,
    ...request.size === undefined ? {} : { size: request.size },
    hasInputReference: request.inputReference !== undefined,
  })

  try {
    let credentials = await deps.resolveCredentials(activeSignal)
    const sessionId = qoderSessionId(credentials.userID, request.sessionId, deps.region)
    const identity = qoderTurnTracker.resolveTurnIdentity(
      request.sessionId === undefined ? undefined : JSON.stringify([deps.region, credentials.userID, request.sessionId]),
      [],
      request.hostRun ? 'conversation' : 'auxiliary',
      requestId,
      undefined,
      request.hostRun,
      { sessionId, fallbackBusinessName: request.prompt },
    )

    let imageUrl: string | undefined
    if (request.inputReference) {
      if (request.inputReference.kind === 'url') {
        imageUrl = request.inputReference.url
      } else {
        const mediaType = detectRasterImageMediaType(request.inputReference.data) ?? request.inputReference.mediaType
        if (deps.publishInputImage) {
          imageUrl = await deps.publishInputImage(request.inputReference.data, mediaType, credentials, activeSignal)
        } else {
          imageUrl = `data:${mediaType};base64,${Buffer.from(request.inputReference.data).toString('base64')}`
        }
      }
    }

    const business = {
      product: 'cli',
      version: qoderIdeVersion,
      type: 'text2video',
      stage: identity.businessStage,
      id: identity.businessId,
      model_key: qoderDefaultVideoModel,
      begin_at: identity.beginAt,
      name: identity.businessName,
    }
    const inner: Obj = {
      model: qoderDefaultVideoModel,
      prompt: request.prompt,
      seconds: String(seconds),
      ...request.size === undefined ? {} : { size: request.size },
      ...request.inputReference && imageUrl ? {
        input_reference: {
          type: request.inputReference.role,
          image_url: imageUrl,
        },
      } : {},
      metadata: { business },
    }
    const body = qoderEncodeBody(JSON.stringify({
      payload: JSON.stringify(inner),
      encodeVersion: '1',
      sessionId: identity.sessionId,
      requestId,
    }))

    for (let attempt = 0; attempt < 2; attempt++) {
      activeSignal.throwIfAborted()
      deps.assertDispatchAllowed?.()
      let dispatched = false
      let gotHttpStatus = false
      let response: Response
      try {
        const headers: Record<string, string> = {
          ...buildAuthHeaders(body, url, credentials),
          ...endpoint === undefined ? {} : { 'X-Qoder-Region': endpoint.regionHeader },
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          'X-Request-ID': requestId,
          'X-Session-ID': identity.sessionId,
          'X-RequestSet-ID': identity.requestSetId,
        }
        dispatched = true
        const pending = deps.fetch(url, {
          method: 'POST',
          body,
          redirect: 'error',
          signal: activeSignal,
          headers,
        })
        deps.onBusinessRequest?.({ business, sessionId: identity.sessionId, modelKey: qoderDefaultVideoModel, credentials })
        response = await pending
        gotHttpStatus = true
      } catch (error) {
        if (dispatched && !gotHttpStatus && !signal?.aborted) {
          route?.onNetworkFailure?.()
        }
        throw error
      }

      deps.logger?.debug?.('[Qoder Video] Submit response headers', {
        requestId,
        region: deps.region,
        status: response.status,
        attempt: attempt + 1,
        durationMs: Date.now() - started,
      })

      if (!response.ok) {
        // Only an explicit HTTP 401 before resubmitting may refresh credentials.
        // Never replay uncertain network, timeout, or 5xx outcomes.
        if (response.status === 401 && attempt === 0 && deps.refreshCredentials) {
          try {
            credentials = await deps.refreshCredentials(credentials, activeSignal)
            await response.body?.cancel().catch(() => undefined)
            continue
          } catch {
            // Fall through to report the explicit 401.
          }
        }
        const bodyText = await readLimitedText(response, defaultMaxErrorBytes, 'Qoder video submit error response').catch(() => '')
        signal?.throwIfAborted()
        const error = new QoderLlmError(`Qoder VideoGen failed (HTTP ${response.status}); request ${requestId}.`, 'PROVIDER_ERROR')
        error.httpStatus = response.status
        error.source = 'http'
        error.upstreamCode = safeUpstreamCode(bodyText)
        throw error
      }

      const text = await readLimitedText(response, defaultMaxJsonBytes, 'Qoder video submit response')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (cause) {
        throw new QoderLlmError(`Qoder VideoGen returned invalid JSON (request ${requestId}); do not automatically resubmit.`, 'MALFORMED_RESPONSE', { cause })
      }
      const taskId = pickString(record(parsed), ['id', 'taskId', 'task_id'])
      if (!taskId) {
        throw new QoderLlmError(`Qoder VideoGen returned no task ID (request ${requestId}); do not automatically resubmit.`, 'PROVIDER_ERROR')
      }
      identity.markStepCompleted()
      deps.logger?.debug?.('[Qoder Video] Task submitted', {
        requestId,
        taskId,
        region: deps.region,
        durationMs: Date.now() - started,
      })
      return {
        taskId,
        requestId,
        model: qoderDefaultVideoModel,
        seconds,
        ...request.size === undefined ? {} : { size: request.size as QoderVideoSize },
      }
    }
    throw new QoderLlmError(`Qoder VideoGen did not confirm an outcome (request ${requestId}); do not automatically resubmit.`, 'PROVIDER_ERROR')
  } catch (error) {
    if (signal?.aborted || (error instanceof QoderLlmError && error.code === 'ABORTED') || isAbortError(error)) {
      if (error instanceof QoderLlmError && error.code === 'ABORTED') throw error
      throw new QoderLlmError(`Qoder VideoGen was cancelled (request ${requestId}).`, 'ABORTED', { cause: error })
    }
    if (error instanceof QoderLlmError && error.source === 'http') throw error
    if (error instanceof QoderLlmError && error.code === 'MALFORMED_RESPONSE') throw error
    if (error instanceof QoderLlmError && error.code === 'PROVIDER_ERROR') throw error
    if (error instanceof QoderLlmError && error.code === 'INVALID_REQUEST') throw error
    throw new QoderLlmError(`Qoder VideoGen did not confirm an outcome (request ${requestId}); do not automatically resubmit.`, 'PROVIDER_ERROR', { cause: error })
  }
}

export async function getVideoTask(
  taskId: string,
  deps: VideoToolDependencies,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<QoderVideoTaskInfo> {
  const validTaskId = validateVideoTaskId(taskId)
  signal?.throwIfAborted()
  const requestId = randomUUID()
  const timeout = AbortSignal.timeout(deps.statusTimeoutMs ?? defaultVideoStatusTimeoutMs)
  const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const route = deps.endpointRoute
  const endpoint = route?.endpoint
  const url = getQoderVideoStatusUrl(deps.region, validTaskId, endpoint?.origin)

  let credentials = await deps.resolveCredentials(activeSignal)
  const wireSessionId = sessionId === undefined ? undefined : qoderSessionId(credentials.userID, sessionId, deps.region)
  for (let attempt = 0; attempt < 2; attempt++) {
    activeSignal.throwIfAborted()
    let dispatched = false
    let gotHttpStatus = false
    let response: Response
    try {
      const headers: Record<string, string> = {
        ...buildAuthHeaders(null, url, credentials),
        ...endpoint === undefined ? {} : { 'X-Qoder-Region': endpoint.regionHeader },
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'X-Request-ID': requestId,
        ...wireSessionId === undefined ? {} : { 'X-Session-ID': wireSessionId },
      }
      dispatched = true
      response = await deps.fetch(url, {
        method: 'GET',
        redirect: 'error',
        signal: activeSignal,
        headers,
      })
      gotHttpStatus = true
    } catch (error) {
      if (dispatched && !gotHttpStatus && !signal?.aborted) {
        route?.onNetworkFailure?.()
      }
      if (signal?.aborted || isAbortError(error)) {
        throw new QoderLlmError(`Qoder video status check was cancelled (video_id=${validTaskId}).`, 'ABORTED', { cause: error })
      }
      if (timeout.aborted) {
        throw new QoderLlmError(`Qoder video status check timed out (video_id=${validTaskId}).`, 'TIMEOUT', { cause: error })
      }
      throw new QoderLlmError(`Qoder video status request failed (video_id=${validTaskId}).`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      if (response.status === 401 && attempt === 0 && deps.refreshCredentials) {
        try {
          credentials = await deps.refreshCredentials(credentials, activeSignal)
          await response.body?.cancel().catch(() => undefined)
          continue
        } catch {
          // Fall through to report the explicit 401.
        }
      }
      const bodyText = await readLimitedText(response, defaultMaxErrorBytes, 'Qoder video status error response').catch(() => '')
      signal?.throwIfAborted()
      const error = new QoderLlmError(`Qoder video status check failed (HTTP ${response.status}; video_id=${validTaskId}).`, 'PROVIDER_ERROR')
      error.httpStatus = response.status
      error.source = 'http'
      error.upstreamCode = safeUpstreamCode(bodyText)
      throw error
    }

    const text = await readLimitedText(response, defaultMaxJsonBytes, 'Qoder video status response')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (cause) {
      throw new QoderLlmError(`Qoder video status response was invalid JSON (video_id=${validTaskId}).`, 'MALFORMED_RESPONSE', { cause })
    }
    const info = parseTaskInfo(parsed)
    deps.logger?.debug?.('[Qoder Video] Status fetched', {
      requestId,
      taskId: info.taskId,
      status: info.status,
      region: deps.region,
      hasVideoUrl: info.videoUrl !== undefined,
    })
    return info
  }
  throw new QoderLlmError(`Qoder video status check failed (video_id=${validTaskId}).`, 'PROVIDER_ERROR')
}

async function resolveDownloadTarget(
  rawUrl: string,
  deps: VideoToolDependencies,
  signal: AbortSignal,
): Promise<{ url: string; addresses: readonly string[] }> {
  const url = validatePublicUrl(rawUrl, false, 'video')
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if (isIP(hostname)) {
    if (!isPublicIpAddress(hostname)) throw new Error('Unsafe video address')
    return { url: url.href, addresses: [hostname] }
  }
  const lookupAddresses = deps.resolveDownloadAddresses ?? (
    async (host: string) => (await lookup(host, { all: true, verbatim: true })).map(entry => entry.address)
  )
  const addresses = await abortableOperation(lookupAddresses(url.hostname), signal)
  if (!addresses.length || addresses.some(address => !isPublicIpAddress(address))) {
    throw new Error('Unsafe video address')
  }
  return { url: url.href, addresses }
}

function validateVideoContentType(raw: string | null): void {
  if (!raw) return
  const type = raw.slice(0, raw.indexOf(';') < 0 ? raw.length : raw.indexOf(';')).trim().toLowerCase()
  if (!type.startsWith('video/') && !['application/octet-stream', 'binary/octet-stream'].includes(type)) {
    throw new Error('Unsupported video content type')
  }
}

export async function downloadVideo(
  videoUrl: string,
  deps: VideoToolDependencies,
  signal?: AbortSignal,
): Promise<QoderVideoDownloadResult> {
  let nextUrl = videoUrl
  for (let redirects = 0; redirects <= maxVideoRedirects; redirects++) {
    const hopTimeout = AbortSignal.timeout(deps.downloadTimeoutMs ?? defaultVideoDownloadTimeoutMs)
    const activeSignal = signal ? AbortSignal.any([signal, hopTimeout]) : hopTimeout
    activeSignal.throwIfAborted()

    deps.logger?.debug?.('[Qoder Video] Validating download target', {
      redirects,
      target: safeVideoDiagnosticUrl(nextUrl),
    })
    const target = await resolveDownloadTarget(nextUrl, deps, activeSignal)
    const response = await abortableOperation(
      (deps.download ?? pinnedDownload)(
        target.url,
        {
          signal: activeSignal,
          redirect: 'manual',
          credentials: 'omit',
          headers: { Accept: 'video/*, application/octet-stream', 'Accept-Encoding': 'identity' },
        },
        target.addresses,
      ),
      activeSignal,
    )
    const status = response.status
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (!location) throw new Error('Video redirect is missing Location')
      if (redirects === maxVideoRedirects) throw new Error('Generated video exceeded 5 redirects')
      try {
        nextUrl = new URL(location, target.url).href
      } catch {
        throw new Error('Invalid video redirect URL')
      }
      const diag = safeVideoDiagnosticUrl(nextUrl)
      if (diag.rejection) throw new Error('Unsafe video redirect URL')
      continue
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('Video download rejected')
    }
    try {
      validateVideoContentType(response.headers.get('content-type'))
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }
    const rawLength = response.headers.get('content-length')
    const contentLength = rawLength !== null && /^\d{1,15}$/u.test(rawLength) ? Number(rawLength) : undefined
    if (contentLength !== undefined && contentLength > maxVideoBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('Generated video exceeds 256 MiB limit')
    }
    if (!response.body) throw new Error('Generated video is empty')

    const reader = response.body.getReader()
    const prefixChunks: Uint8Array[] = []
    let prefixLength = 0
    try {
      while (prefixLength < 16) {
        activeSignal.throwIfAborted()
        const { done, value } = await abortableOperation(reader.read(), activeSignal)
        if (done) break
        if (value.byteLength === 0) continue
        prefixLength += value.byteLength
        if (prefixLength > maxVideoBytes) throw new Error('Generated video exceeds 256 MiB limit')
        prefixChunks.push(value)
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
      await response.body.cancel().catch(() => undefined)
      throw error
    }

    if (prefixLength === 0) {
      reader.releaseLock()
      await response.body.cancel().catch(() => undefined)
      throw new Error('Generated video is empty')
    }
    const prefix = Buffer.concat(prefixChunks, prefixLength)
    const mediaType = detectVideoMediaType(prefix)
    if (!mediaType) {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
      await response.body.cancel().catch(() => undefined)
      throw new Error('Generated result is not a supported video format')
    }

    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      await reader.cancel().catch(() => undefined)
      try { reader.releaseLock() } catch { /* Already released. */ }
      await response.body?.cancel().catch(() => undefined)
    }

    const stream = (async function* (): AsyncGenerator<Uint8Array> {
      let total = prefix.byteLength
      try {
        if (closed) return
        yield new Uint8Array(prefix.buffer, prefix.byteOffset, prefix.byteLength)
        while (!closed) {
          activeSignal.throwIfAborted()
          const { done, value } = await abortableOperation(reader.read(), activeSignal)
          if (done || closed) break
          if (value.byteLength === 0) continue
          total += value.byteLength
          if (total > maxVideoBytes) throw new Error('Generated video exceeds 256 MiB limit')
          yield value
        }
      } finally {
        await close()
      }
    })()

    return {
      mediaType,
      ...contentLength === undefined ? {} : { contentLength },
      stream,
      close,
    }
  }
  throw new Error('Generated video exceeded 5 redirects')
}
