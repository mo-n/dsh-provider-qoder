import type { QoderHostRun } from './turn.ts'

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

/** Task completed upstream; delivery failed.
 * videoUrl may contain a signed credential; never log it.
 */
export class QoderVideoDeliveryError extends Error {
  readonly code = 'VIDEO_DELIVERY_FAILED'
  readonly taskId: string
  declare readonly videoUrl: string

  constructor(taskId: string, videoUrl: string, cause?: unknown) {
    super(`Qoder video task completed, but delivery failed: ${videoFailureDetails(cause).reason}. Do not call VideoGen again; retry delivery with VideoGenRetrieve using video_id=${taskId}.`)
    this.name = 'QoderVideoDeliveryError'
    this.taskId = taskId
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false })
    Object.defineProperty(this, 'videoUrl', { value: videoUrl, enumerable: false })
  }
}

/** Only known codes and local reasons are safe; arbitrary messages may contain signed URLs. */
export function videoFailureDetails(error: unknown): { reason: string; errorCode?: string } {
  const reasons = new Set([
    'Unsafe video URL',
    'Unsafe video address',
    'Video DNS resolution interrupted',
    'Video download rejected',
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
  const reason = error instanceof Error && error.name === 'TimeoutError' ? 'Video delivery timed out'
    : error instanceof Error && error.name === 'AbortError' ? 'Video delivery cancelled'
      : error instanceof Error && reasons.has(error.message) ? error.message : 'Operation failed'
  return { reason, ...errorCode ? { errorCode } : {} }
}
