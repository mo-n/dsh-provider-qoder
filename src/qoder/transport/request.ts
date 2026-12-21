/** Internal request lifecycle primitives for the Qoder transport. */

import { createHash } from 'node:crypto'
import { QoderLlmError, qoderHttpError, qoderRequestId } from '../errors.ts'
import type { QoderEndpointRoute } from './endpoint-discovery.ts'
import { logParsedResponse, redactLogPayload, redactLogUrl, type QoderLogger } from './logging.ts'
import { qoderMachineOs } from './wire/cosy.ts'
import { defaultUserAgent, qoderClientType, qoderIdeVersion } from './wire/client-identity.ts'
import { qoderDecodeBody } from './wire/encoding.ts'

export const defaultMetadataTimeoutMs = 15_000
export const defaultResponseHeaderTimeoutMs = 60_000
export const defaultMaxJsonBytes = 2 * 1024 * 1024
export const defaultMaxErrorBytes = 16 * 1024
const metadataRetryBaseDelayMs = 200
const maxProviderRetryDelayMs = 10_000
const modelAuthErrorBodyTimeoutMs = 1_000

export function opaqueCredentialKey(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function safeUpstreamCode(raw: string): string | undefined {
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

/** Race an asynchronous operation against an optional `AbortSignal`. */
export async function awaitWithAbort<T>(
  operation: Promise<T> | T,
  signal: AbortSignal | undefined,
  onAbort: () => Error,
): Promise<T> {
  const promise = Promise.resolve(operation)
  if (signal === undefined) return promise
  if (signal.aborted) {
    void promise.catch(() => undefined)
    throw onAbort()
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onSignalAbort = (): void => {
      if (settled) return
      settled = true
      void promise.catch(() => undefined)
      reject(onAbort())
    }
    signal.addEventListener('abort', onSignalAbort, { once: true })
    promise.then(
      value => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onSignalAbort)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onSignalAbort)
        reject(error)
      },
    )
  })
}

function retryableMetadataError(error: unknown): error is QoderLlmError {
  return error instanceof QoderLlmError
    && ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'].includes(error.code)
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function retryMetadataRead<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (!retryableMetadataError(error) || signal.aborted) throw error
    const providerDelay = error.failure.providerRetryAfterMs
    const delayMs = providerDelay === undefined
      ? metadataRetryBaseDelayMs + Math.floor(Math.random() * 41)
      : Math.min(providerDelay, maxProviderRetryDelayMs)
    await abortableDelay(delayMs, signal)
    return operation()
  }
}

export function withDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timeoutSignal: AbortSignal } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return {
    timeoutSignal,
    signal: signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]),
  }
}

export async function readLimitedText(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const cancelled = response.body?.cancel().catch(() => undefined)
    if (!signal) await cancelled
    throw new QoderLlmError(`${label} exceeded its response size limit.`, 'MALFORMED_RESPONSE')
  }
  if (!response.body) return ''

  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    signal?.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        throw new QoderLlmError(`${label} exceeded its response size limit.`, 'MALFORMED_RESPONSE')
      }
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (signal) cancel()
    else await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function readModelErrorBody(
  response: Response,
  signal: AbortSignal,
  retryUnauthorized: boolean,
): Promise<string> {
  if (response.status === 401 && retryUnauthorized) {
    // Release the rejected response without delaying credential recovery.
    void response.body?.cancel().catch(() => undefined)
    signal.throwIfAborted()
    return ''
  }
  const diagnosticSignal = response.status === 401 || response.status === 403
    ? withDeadline(signal, modelAuthErrorBodyTimeoutMs).signal
    : signal
  try {
    return (await readLimitedText(response, defaultMaxErrorBytes, 'Qoder model error response', diagnosticSignal)).trim()
  } catch {
    signal.throwIfAborted()
    return ''
  }
}

interface Flight<T> {
  controller: AbortController
  promise: Promise<T>
  settled: boolean
  waiters: number
}

export class SingleFlight<T> {
  private readonly flights = new Map<string, Flight<T>>()

  run(
    key: string,
    signal: AbortSignal | undefined,
    start: (signal: AbortSignal) => Promise<T>,
    abortedError: () => Error,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortedError())

    let flight = this.flights.get(key)
    if (flight === undefined || flight.controller.signal.aborted) {
      const controller = new AbortController()
      const created = {} as Flight<T>
      created.controller = controller
      created.settled = false
      created.waiters = 0
      created.promise = start(controller.signal).finally(() => {
        created.settled = true
        if (this.flights.get(key) === created) this.flights.delete(key)
      })
      flight = created
      this.flights.set(key, created)
    }

    flight.waiters++
    return new Promise<T>((resolve, reject) => {
      let finished = false
      const finish = (callback: () => void): void => {
        if (finished) return
        finished = true
        signal?.removeEventListener('abort', onAbort)
        flight.waiters--
        if (flight.waiters === 0 && !flight.settled) {
          if (this.flights.get(key) === flight) this.flights.delete(key)
          flight.controller.abort('all callers aborted')
        }
        callback()
      }
      const onAbort = (): void => finish(() => reject(abortedError()))
      signal?.addEventListener('abort', onAbort, { once: true })
      // Starting the shared operation can synchronously cancel this waiter.
      if (signal?.aborted) onAbort()
      flight.promise.then(
        value => finish(() => resolve(value)),
        error => finish(() => reject(error)),
      )
    })
  }
}

export interface OpenApiJsonRequestOptions {
  url: string
  method?: 'GET' | 'POST'
  token?: string
  body?: unknown
  headers?: Record<string, string>
  endpointRoute?: QoderEndpointRoute
  signal?: AbortSignal
  timeoutMs?: number
  logger?: QoderLogger
  operation: string
  logCategory?: string
  userAgent?: string
}

function parseJsonOrQoderBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return JSON.parse(qoderDecodeBody(text))
  }
}

export async function openApiJsonRequest<T>(
  fetchImpl: typeof fetch,
  options: OpenApiJsonRequestOptions,
): Promise<T> {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET')
  const timeoutMs = options.timeoutMs ?? defaultMetadataTimeoutMs
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const requestSignal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal])
  const startedAt = performance.now()
  const endpoint = options.endpointRoute?.endpoint
  let dispatched = false
  let gotHttpStatus = false

  options.logger?.debug?.(`[Qoder ${options.operation}] Requesting`, { url: redactLogUrl(options.url), method })

  try {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': options.userAgent ?? defaultUserAgent,
      'cosy-version': qoderIdeVersion,
      'cosy-machineos': qoderMachineOs(),
      'cosy-clienttype': qoderClientType,
      ...endpoint === undefined ? {} : { 'X-Qoder-Region': endpoint.regionHeader },
      ...options.headers,
    }
    if (options.token) {
      headers.authorization = `Bearer ${options.token}`
    }
    let bodyText: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      bodyText = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    }

    dispatched = true
    const response = await fetchImpl(options.url, {
      method,
      headers,
      body: bodyText,
      signal: requestSignal,
      ...endpoint !== undefined || options.endpointRoute?.rejectRedirects ? { redirect: 'error' } : {},
    })
    gotHttpStatus = true

    options.logger?.debug?.(`[Qoder ${options.operation}] Request completed`, {
      status: response.status,
      statusText: response.statusText,
      durationMs: Math.round(performance.now() - startedAt),
      ...qoderRequestId(response.headers) === undefined ? {} : { requestId: qoderRequestId(response.headers) },
    })

    const text = await readLimitedText(
      response,
      response.ok ? defaultMaxJsonBytes : defaultMaxErrorBytes,
      `Qoder ${options.operation} response`,
    )

    if (!response.ok) {
      options.logger?.error?.(`[Qoder ${options.operation}] Request failed`, redactLogPayload(text))
      throw qoderHttpError(
        `Failed to execute Qoder ${options.operation} with status ${response.status}.`,
        response,
      )
    }

    let data: unknown
    try {
      data = parseJsonOrQoderBody(text)
    } catch {
      options.logger?.error?.(`[Qoder ${options.operation}] Invalid JSON response`, redactLogPayload(text))
      throw new QoderLlmError(`Failed to parse Qoder ${options.operation} JSON response`, 'MALFORMED_RESPONSE')
    }

    if (options.logCategory) {
      logParsedResponse(options.logger, options.logCategory, data)
    }

    return data as T
  } catch (error: unknown) {
    if (dispatched && !gotHttpStatus && !options.signal?.aborted) {
      options.endpointRoute?.onNetworkFailure?.()
    }
    if (error instanceof QoderLlmError) throw error
    if (options.signal?.aborted) {
      throw new QoderLlmError(`Qoder ${options.operation} request was aborted.`, 'ABORTED')
    }
    if (timeoutSignal.aborted) {
      throw new QoderLlmError(`Qoder ${options.operation} request timed out.`, 'TIMEOUT')
    }
    throw new QoderLlmError(`Qoder ${options.operation} network request failed.`, 'TRANSPORT', { cause: error })
  }
}
