/** Qoder chat request encoding, queue recovery, timeout lifecycle, and SSE streaming. */

import type { QoderHostRun } from '../turn.ts'
import type { QoderBusinessRequest } from './business-finish.ts'

import { randomUUID } from 'node:crypto'

import {
  attributionHeaders,
  type GenerateOptions,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { QoderRequestCompression } from './request-compression.ts'
import type { QoderCatalogModel } from '../catalog.ts'
import { ModelQueue, queueFailure, type QueueClock } from './queue.ts'
import type { QoderQueueLease, QoderQueueUpdate } from '../queue.ts'
import { queuedError } from './wire/queue.ts'
import { QoderLlmError, QoderModelQueuedError, qoderModelError, canRefreshModelCredentials, qoderRequestId } from '../errors.ts'
import type { QoderRegion } from '../region.ts'
import { getQoderChatUrl } from './endpoints.ts'
import type { QoderDiscoveredEndpoint, QoderEndpointRoute } from './endpoint-discovery.ts'
import { readModelErrorBody } from './request.ts'
import { redactLogValue, type QoderLogger } from './logging.ts'
import { buildAuthHeaders, type CosyCredentials } from './wire/cosy.ts'
import { qoderReselectModelPoolHeader, type QoderModelPoolReselectReason } from './wire/client-identity.ts'
import { qoderEncodeBodyBytes } from './wire/encoding.ts'
import { prepareQoderRequest } from './wire/prepare.ts'
import { encodeQoderRequest } from './wire/serialize.ts'
import { parseQoderSse } from './wire/sse.ts'
import type { QoderWireMessage, QoderWireRequest } from './wire/wire-types.ts'

export type QoderInferenceRoute = QoderEndpointRoute
export type { QoderDiscoveredEndpoint }

export interface QoderChatDependencies {
  fetch: typeof fetch
  logger?: QoderLogger
  region: QoderRegion
  inferenceRoute?: QoderInferenceRoute
  reselectModelPool?: QoderModelPoolReselectReason | (() => QoderModelPoolReselectReason | undefined)
  requestCompression?: boolean
  requestCompressionMinChars?: number
  requestCompressionLevel?: number
  responseHeaderTimeoutMs: number
  streamIdleTimeoutMs: number
  modelQueueMaxWaitMs?: number
  /** Immutable boundary captured before I/O, independent of message-history inference. */
  hostRun?: QoderHostRun
  /** Reject dispatch after provider unload starts, independent of any captured host turn. */
  assertDispatchAllowed?: () => void
  onBusinessRequest?: (request: QoderBusinessRequest) => void
  onQueueUpdate?: (update: QoderQueueUpdate) => void
  onRefusal?: () => void
  onQueueLease?: (lease: QoderQueueLease) => boolean
  queueClock?: QueueClock
  resolveCredentials?: (refresh: boolean, signal: AbortSignal) => Promise<CosyCredentials>
  refreshCredentials?: (rejected: CosyCredentials, signal?: AbortSignal) => Promise<CosyCredentials>
}

function aborted(message: string): QoderLlmError {
  return new QoderLlmError(message, 'ABORTED')
}

export async function* streamQoderChat(
  options: GenerateOptions,
  model: QoderCatalogModel | undefined,
  credentials: CosyCredentials,
  messages: QoderWireMessage[],
  dependencies: QoderChatDependencies,
): AsyncGenerator<StreamChunk> {
  dependencies.assertDispatchAllowed?.()
  // The host boundary prevents a compacted, identical next turn from reusing a
  // queue key that an older asynchronous finish can still release.
  const prepared = await prepareQoderRequest(options, credentials.userID, messages, model, undefined, undefined, dependencies.region, dependencies.hostRun)
  const request = encodeQoderRequest(prepared)
  request.session_type = dependencies.region === 'china' ? 'qoderclicn' : 'qodercli'
  const startedAt = performance.now()
  let activeCredentials = credentials
  const resolveCredentials = async (refresh: boolean, signal: AbortSignal): Promise<CosyCredentials> => {
    const next = dependencies.resolveCredentials
      ? await dependencies.resolveCredentials(refresh, signal)
      : refresh && dependencies.refreshCredentials
        ? await dependencies.refreshCredentials(activeCredentials, signal) : activeCredentials
    if (next.userID !== credentials.userID) throw queueFailure('Qoder subscriber changed during queue recovery.', 'QODER_QUEUE_IDENTITY')
    activeCredentials = next
    return next
  }
  const queue = new ModelQueue({
    region: dependencies.region, fetch: dependencies.fetch,
    subscriberId: credentials.userID,
    requestSetId: request.request_set_id, sessionId: request.session_id,
    dshSessionId: options.purpose === undefined && options.sessionId !== undefined ? String(options.sessionId) : undefined,
    runStartedAt: request.business.begin_at,
    model: request.model_config.key, modelName: model?.name, signal: options.signal,
    maxWaitMs: dependencies.modelQueueMaxWaitMs, inferenceRoute: dependencies.inferenceRoute, credentials: resolveCredentials,
    onUpdate: dependencies.onQueueUpdate, onLease: dependencies.onQueueLease,
    logger: dependencies.logger, clock: dependencies.queueClock,
  })
  let dispatched = false
  const clear = (): void => queue.clear()
  options.signal?.addEventListener('abort', clear, { once: true })
  try {
    await queue.ready()
    for (;;) {
      if (options.signal?.aborted) throw aborted('Request was aborted.')
      try {
        dispatched = true
        for await (const chunk of streamAttempt(options, model, activeCredentials, request, dependencies)) {
          if (chunk.type === 'finish' && chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted') {
            prepared.markStepCompleted()
          }
          yield chunk
        }
        return
      } catch (error) {
        if (!(error instanceof QoderModelQueuedError)) throw error
        queue.entered(error.queue)
        if (error.outputStarted) throw queueFailure('Qoder queued a request after output began; replay was stopped.', 'QODER_QUEUE_AFTER_OUTPUT')
        await queue.wait(error.queue, request.request_id)
        await resolveCredentials(false, options.signal ?? new AbortController().signal)
        request.request_id = randomUUID()
        request.chat_record_id = request.request_id
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', clear)
    const cleanup = queue.finish(performance.now() - startedAt)
    if (dispatched || !options.signal?.aborted) await cleanup
    else void cleanup.catch(() => undefined)
  }
}

async function* streamAttempt(
  options: GenerateOptions,
  model: QoderCatalogModel | undefined,
  credentials: CosyCredentials,
  request: QoderWireRequest,
  dependencies: QoderChatDependencies,
): AsyncGenerator<StreamChunk> {
  const encodedBytes = qoderEncodeBodyBytes(JSON.stringify(request))
  const route = dependencies.inferenceRoute
  const endpoint = route?.endpoint
  const chatUrl = getQoderChatUrl(dependencies.region, endpoint?.origin)
  const requestController = new AbortController()
  let headerTimedOut = false
  let idleTimedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let chunkCount = 0
  let outputStarted = false
  let dispatched = false
  let gotHttpStatus = false
  let reqId: ReturnType<typeof qoderRequestId> | undefined
  const startedAt = performance.now()
  let lastActivityAt = startedAt
  const onCallerAbort = (): void => requestController.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })
  let headerTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdleTimer = (): void => {
    lastActivityAt = performance.now()
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleTimedOut = true
      requestController.abort('stream idle timeout')
    }, dependencies.streamIdleTimeoutMs)
  }

  try {
    const markedTiers = Object.entries(request.model_config.context_config ?? {})
      .filter(([, tier]) => tier.is_default === true)
    dependencies.logger?.debug?.('[Qoder Stream] Request context', redactLogValue({
      sessionId: options.sessionId ?? null,
      requestId: request.request_id,
      model: request.model_config.key,
      region: dependencies.region,
      ...endpoint === undefined ? {} : { inferenceOrigin: endpoint.origin, inferenceRegionHeader: endpoint.regionHeader },
      purpose: options.purpose ?? 'chat',
      contextTier: markedTiers.length === 1 ? markedTiers[0]?.[0] ?? null : null,
      context_length: request.parameters.context_length ?? null,
    }))
    const compression = new QoderRequestCompression()
    let response: Response | undefined
    let activeCredentials = credentials
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal?.aborted) throw aborted('Request was aborted.')
      response = await compression.send({
        url: chatUrl, body: encodedBytes.toString('latin1'),
        enabled: dependencies.requestCompression,
        minChars: dependencies.requestCompressionMinChars, level: dependencies.requestCompressionLevel, signal: requestController.signal,
        logger: dependencies.logger, requestId: request.request_id,
        dispatch: async (wireBody, headers) => {
          headerTimer = setTimeout(() => {
            headerTimedOut = true
            requestController.abort('response header timeout')
          }, dependencies.responseHeaderTimeoutMs)
          try {
            dependencies.assertDispatchAllowed?.()
            dependencies.hostRun?.assertDispatchAllowed?.()
            requestController.signal.throwIfAborted()
            const reselect = typeof dependencies.reselectModelPool === 'function'
              ? dependencies.reselectModelPool()
              : dependencies.reselectModelPool
            const dispatchHeaders = reselect === undefined
              ? headers
              : { ...headers, [qoderReselectModelPoolHeader]: reselect }
            dispatched = true
            gotHttpStatus = false
            const pending = dependencies.fetch(chatUrl, {
              method: 'POST', headers: dispatchHeaders, body: wireBody, signal: requestController.signal,
              ...endpoint !== undefined || route?.rejectRedirects ? { redirect: 'error' } : {},
            })
            dependencies.onBusinessRequest?.({ business: request.business, sessionId: request.session_id, modelKey: request.model_config.key, credentials: activeCredentials })
            return await pending
          } finally { clearTimeout(headerTimer) }
        },
        headers: {
          'content-type': 'application/json',
          'accept': 'text/event-stream',
          'cache-control': 'no-cache',
          'connection': 'keep-alive',
          'accept-encoding': 'identity',
          'x-model-key': options.model || 'cmodel',
          'x-model-source': model?.source || 'system',
          ...attributionHeaders(),
          ...buildAuthHeaders(encodedBytes, chatUrl, activeCredentials),
          ...endpoint === undefined ? {} : { 'X-Qoder-Region': endpoint.regionHeader },
          'X-Request-Id': request.request_id,
          'X-Session-ID': request.session_id,
        },
      })
      clearTimeout(headerTimer)
      gotHttpStatus = true
      reqId = qoderRequestId(response.headers)
      dependencies.logger?.debug?.('[Qoder Stream] Response headers received', {
        region: dependencies.region,
        status: response.status,
        attempt: attempt + 1,
        durationMs: Math.round(performance.now() - startedAt),
        ...reqId === undefined ? {} : { requestId: reqId },
      })
      if (response.status !== 401 && response.status !== 403) resetIdleTimer()
      if (response.ok) break

      const bodyText = await readModelErrorBody(response, requestController.signal,
        attempt === 0 && dependencies.refreshCredentials !== undefined)
      const queued = queuedError(bodyText)
      if (queued) throw queued
      const failure = qoderModelError(`Qoder upstream service returned HTTP ${response.status}`, {
        status: response.status,
        headers: response.headers,
        cause: bodyText || undefined,
        source: 'http',
      })
      // Only an HTTP authentication rejection before SSE starts can be retried.
      // Reuse the prepared envelope and turn identity; never replay a partial stream.
      if (attempt === 0 && dependencies.refreshCredentials && canRefreshModelCredentials(failure)) {
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        activeCredentials = await dependencies.refreshCredentials(activeCredentials, options.signal)
        if (activeCredentials.userID !== credentials.userID) {
          throw new QoderLlmError('Qoder subscriber identity changed during authentication recovery.', 'AUTH')
        }
        continue
      }
      throw failure
    }
    if (!response) throw new QoderLlmError('Qoder response is missing.', 'EMPTY_RESPONSE')
    if (!response.body) {
      throw new QoderLlmError('Qoder response contains no readable body stream.', 'EMPTY_RESPONSE')
    }

    let firstChunkDurationMs: number | undefined
    let tokenUsage: TokenUsage | undefined
    let finishReason: string | undefined
    const streamStartedAt = performance.now()

    try {
      for await (const chunk of parseQoderSse(response.body, {
        queueRecovery: true,
        onActivity: resetIdleTimer,
        onRefusal: dependencies.onRefusal,
        onToolCall: () => {
          // A buffered tool call still means upstream has started producing output.
          outputStarted = true
        },
        headers: response.headers,
        httpStatus: response.status,
        onControlFrame: kind => {
          if (kind !== 'done') dependencies.logger?.warn?.('[Qoder Stream] Control frame skipped', {
            kind,
            ...reqId === undefined ? {} : { requestId: reqId },
          })
        },
      })) {
        compression.confirm()
        chunkCount++
        if (chunk.type !== 'usage' && chunk.type !== 'finish') outputStarted = true
        if (firstChunkDurationMs === undefined) {
          firstChunkDurationMs = Math.round(performance.now() - startedAt)
          dependencies.logger?.debug?.('[Qoder Stream] First chunk received', {
            durationMs: firstChunkDurationMs,
            ...reqId === undefined ? {} : { requestId: reqId },
          })
        }
        if (chunk.type === 'usage') {
          tokenUsage = chunk.usage
        }
        if (chunk.type === 'finish') {
          finishReason = chunk.reason.kind
        }
        yield chunk
      }
    } catch (error) {
      if (chunkCount === 0 && !outputStarted) compression.rejectStreamError(error)
      throw error
    }

    dependencies.logger?.debug?.('[Qoder Stream] Stream completed', {
      durationMs: Math.round(performance.now() - startedAt),
      streamDurationMs: Math.round(performance.now() - streamStartedAt),
      chunkCount,
      ...finishReason === undefined ? {} : { finishReason },
      ...tokenUsage === undefined ? {} : { usage: tokenUsage },
      ...reqId === undefined ? {} : { requestId: reqId },
    })
  } catch (error: unknown) {
    if (options.signal?.aborted) throw aborted('Request was aborted.')
    const elapsedMs = Math.round(performance.now() - startedAt)
    if (headerTimedOut) {
      if (dispatched && !gotHttpStatus) route?.onNetworkFailure?.()
      const failure = new QoderLlmError('Qoder model request exceeded its response header timeout.', 'TIMEOUT')
      dependencies.logger?.error?.('[Qoder Stream] Request failed', redactLogValue(failure), {
        phase: 'header',
        elapsedMs,
        timeoutMs: dependencies.responseHeaderTimeoutMs,
      })
      throw failure
    }
    if (idleTimedOut) {
      const failure = new QoderLlmError('Qoder model stream exceeded its idle timeout.', 'TIMEOUT')
      dependencies.logger?.error?.('[Qoder Stream] Request failed', redactLogValue(failure), {
        phase: 'stream-idle',
        chunkCount,
        idleDurationMs: Math.round(performance.now() - lastActivityAt),
        elapsedMs,
        ...reqId === undefined ? {} : { requestId: reqId },
      })
      throw failure
    }
    if (error instanceof QoderModelQueuedError) {
      error.outputStarted = outputStarted
      throw error
    }
    if (error instanceof QoderLlmError) {
      dependencies.logger?.error?.('[Qoder Stream] Request failed', redactLogValue(error), {
        chunkCount,
        elapsedMs,
        ...reqId === undefined ? {} : { requestId: reqId },
      })
      throw error
    }
    if (dispatched && !gotHttpStatus) route?.onNetworkFailure?.()
    const failure = new QoderLlmError('Qoder transport request failed.', 'TRANSPORT', { cause: error })
    dependencies.logger?.error?.('[Qoder Stream] Request failed', redactLogValue(failure), {
      chunkCount,
      elapsedMs,
      ...reqId === undefined ? {} : { requestId: reqId },
      cause: redactLogValue(error),
    })
    throw failure
  } finally {
    clearTimeout(headerTimer)
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    options.signal?.removeEventListener('abort', onCallerAbort)
    requestController.abort('request complete')
  }
}
