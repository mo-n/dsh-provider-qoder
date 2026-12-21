import { QoderLlmError } from './errors.ts'
import type { QoderHostRun } from './turn.ts'

export const maxVideoInputImageBytes = 10 * 1024 * 1024
export const maxVideoBytes = 256 * 1024 * 1024
export const qoderVideoSizes = ['1280x720', '1920x1080', '720x1280', '1080x1920', '720P', '1080P'] as const
export type QoderVideoSize = (typeof qoderVideoSizes)[number]
export type QoderVideoMode = 'text_to_video' | 'first_frame_to_video' | 'reference_to_video'
export type QoderVideoTaskStatus = 'queued' | 'in_progress' | 'completed' | 'failed'
export type QoderVideoReferenceRole = 'first_frame' | 'reference'

export type QoderVideoInputReference =
  | { role: QoderVideoReferenceRole; kind: 'url'; url: string }
  | { role: QoderVideoReferenceRole; kind: 'bytes'; data: Uint8Array; mediaType: string }

export interface QoderVideoSubmitRequest {
  mode: QoderVideoMode
  prompt: string
  size?: QoderVideoSize
  durationSeconds?: number
  inputReference?: QoderVideoInputReference
  sessionId?: string
  hostRun?: QoderHostRun
}

export interface QoderVideoSubmitResult {
  taskId: string
  requestId: string
  model: string
  seconds: number
  size?: QoderVideoSize
}

export interface QoderVideoTaskError {
  code: string
  message: string
}

export interface QoderVideoTaskInfo {
  taskId: string
  status: QoderVideoTaskStatus
  model?: string
  prompt?: string
  videoUrl?: string
  seconds?: number
  size?: string
  error?: QoderVideoTaskError
  createdAt?: number
  completedAt?: number
  expiresAt?: number
}

export interface QoderVideoDownloadResult {
  mediaType: string
  stream: AsyncIterable<Uint8Array>
  contentLength?: number
  /** Release the underlying reader and connection, including when `stream` was never iterated. */
  close?: () => Promise<void>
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

export function validateVideoTaskId(taskId: string): string {
  const trimmed = typeof taskId === 'string' && taskId.trim().length > 0 ? taskId.trim() : undefined
  if (!trimmed || trimmed.length > 256 || /[\s/?#\\\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new QoderLlmError('VideoGenRetrieve requires a valid video_id.', 'INVALID_REQUEST')
  }
  return trimmed
}

/** Only known codes and local reasons are safe; arbitrary messages may contain signed URLs. */
export function videoFailureDetails(error: unknown): {
  reason: string
  errorCode?: string
  httpStatus?: number
  upstreamCode?: string
} {
  const reasons = new Set([
    'Unsafe video URL',
    'Unsafe video address',
    'Video download rejected',
    'Video download failed',
    'Generated video exceeds 256 MiB limit',
    'Generated video is empty',
    'Generated result is not a supported video format',
    'Unsupported video content type',
    'Video redirect is missing Location',
    'Invalid video redirect URL',
    'Unsafe video redirect URL',
    'Generated video exceeded 5 redirects',
  ])
  const codes = new Set([
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
    'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'EPROTO', 'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'ABORT_ERR', 'ENOSPC', 'EACCES', 'EPERM',
  ])
  let current = error
  let errorCode: string | undefined
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    const code = 'code' in current ? current.code : undefined
    if (typeof code === 'string' && codes.has(code)) { errorCode = code; break }
    current = current.cause
  }
  const qoderError = error instanceof QoderLlmError ? error : undefined
  const httpStatus = qoderError !== undefined && typeof qoderError.httpStatus === 'number' && Number.isInteger(qoderError.httpStatus)
    ? qoderError.httpStatus
    : undefined
  const upstreamCode = qoderError !== undefined && typeof qoderError.upstreamCode === 'string' && /^-?\d{1,16}$/u.test(qoderError.upstreamCode)
    ? qoderError.upstreamCode
    : undefined
  let reason = 'Operation failed'
  if (error instanceof Error && error.name === 'TimeoutError') {
    reason = 'Video delivery timed out'
  } else if (error instanceof Error && error.name === 'AbortError') {
    reason = 'Video delivery cancelled'
  } else if (error instanceof Error && reasons.has(error.message)) {
    reason = error.message
  } else if (qoderError !== undefined) {
    if (qoderError.code === 'TIMEOUT') reason = 'Video request timed out'
    else if (qoderError.code === 'ABORTED') reason = 'Video operation cancelled'
    else if (httpStatus !== undefined) reason = `Video request failed (HTTP ${httpStatus})`
    else if (qoderError.code === 'TRANSPORT') reason = 'Video request transport failed'
    else if (qoderError.code === 'MALFORMED_RESPONSE') reason = 'Video response was invalid'
    else if (qoderError.code === 'AUTH' || qoderError.code === 'MISSING_CREDENTIAL') reason = 'Video authentication failed'
  }
  return {
    reason,
    ...errorCode ? { errorCode } : {},
    ...httpStatus !== undefined ? { httpStatus } : {},
    ...upstreamCode ? { upstreamCode } : {},
  }
}
