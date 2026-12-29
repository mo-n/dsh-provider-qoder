/** qodercli-compatible request compression and endpoint capability recovery. */
import * as zlib from 'node:zlib'
import { promisify } from 'node:util'
import { QoderLlmError } from '../errors.ts'
import type { QoderLogger } from './logging.ts'

type Rejection = 'unsupported_encoding' | 'invalid_json_at_origin' | 'signature_invalid'
// Process-local, origin + path; never persist subscriber information.
// A transient gateway/WAF response must not disable probing for the lifetime of
// the process. Keep the endpoint disabled long enough to avoid retry storms,
// then allow a later request to re-probe the capability.
export const requestCompressionDisableTtlMs = 30 * 60 * 1000
const disabledEndpoints = new Map<string, number>()

function endpointDisabled(key: string, now = Date.now()): boolean {
  const expiresAt = disabledEndpoints.get(key)
  if (expiresAt === undefined) return false
  if (now >= expiresAt) {
    disabledEndpoints.delete(key)
    return false
  }
  return true
}

function disableEndpoint(key: string, now = Date.now()): void {
  disabledEndpoints.set(key, now + requestCompressionDisableTtlMs)
}

function endpointKey(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

function vpcEndpoint(url: string): boolean {
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/u, '')
  return host === 'vpc.qoder.com.cn' || host.endsWith('.vpc.qoder.com.cn')
}

export const defaultRequestCompression = true
export const defaultRequestCompressionMinChars = 4096
export const defaultRequestCompressionLevel = 1

export function compressionRejection(status: number, text: string): Rejection | undefined {
  if (status === 415 && /zstd|content[- ]encoding|compressed (?:request|body)/iu.test(text)) return 'unsupported_encoding'
  if (status === 400 && /invalid.*json|invalid character|parse.*json|unexpected token|not valid json/iu.test(text)
    && /\\x28|\\u0028|0x28|(?:character|token)\s*['"]\(['"]/iu.test(text)) return 'invalid_json_at_origin'
  if (status === 403) {
    let payload: unknown
    try { payload = JSON.parse(text) } catch { return undefined }
    if (payload && typeof payload === 'object') {
      const root = payload as Record<string, unknown>
      const error = root.error && typeof root.error === 'object' ? root.error as Record<string, unknown> : root
      if (String(error.code) === '101' && /signature (?:is )?invalid/iu.test(text)) return 'signature_invalid'
    }
  }
  return undefined
}

/** Probe only rejection responses, without consuming the transport's response. */
async function probe(response: Response, signal: AbortSignal): Promise<Rejection | undefined> {
  if (![400, 403, 415].includes(response.status)) return undefined
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1000)])
  const decoder = new TextDecoder()
  let remaining = 8192
  let text = ''
  const interrupted = (): void => { void reader.cancel().catch(() => undefined) }
  deadline.addEventListener('abort', interrupted, { once: true })
  try {
    if (deadline.aborted) return undefined
    while (remaining > 0 && !deadline.aborted) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value.subarray(0, remaining), { stream: true })
      remaining -= Math.min(value.byteLength, remaining)
      try { JSON.parse(text); break } catch { /* Continue a bounded diagnostic. */ }
    }
    text += decoder.decode()
    return deadline.aborted ? undefined : compressionRejection(response.status, text)
  } catch { return undefined }
  finally {
    deadline.removeEventListener('abort', interrupted)
    // A tee branch's cancellation can wait for the original response consumer.
    void reader.cancel().catch(() => undefined)
  }
}

/** One instance per prepared model request; endpoint decisions survive requests. */
export class QoderRequestCompression {
  private compressedEndpoint?: string
  diagnostics?: { encoding: string; originalBytes: number; sentBytes: number; reason?: string }

  async send(options: {
    url: string; body: string; headers: Record<string, string>
    minChars?: number; level?: number
    enabled?: boolean; signal: AbortSignal; logger?: QoderLogger; requestId: string
    dispatch: (body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string>) => Promise<Response>
  }): Promise<Response> {
    const { url, body, headers, signal, logger, requestId } = options
    let identityReason: string | undefined
    const dispatch = (wireBody: string | Uint8Array<ArrayBuffer>, wireHeaders: Record<string, string>): Promise<Response> => {
      this.diagnostics = {
        encoding: new Headers(wireHeaders).get('content-encoding') ?? 'identity',
        originalBytes: Buffer.byteLength(body),
        sentBytes: typeof wireBody === 'string' ? Buffer.byteLength(wireBody) : wireBody.byteLength,
        ...identityReason === undefined ? {} : { reason: identityReason },
      }
      logger?.debug?.('[Qoder Request] Dispatch', { requestId, ...this.diagnostics })
      return options.dispatch(wireBody, wireHeaders)
    }
    signal.throwIfAborted()
    this.compressedEndpoint = undefined
    const enabled = options.enabled ?? false
    const key = endpointKey(url)
    const minChars = options.minChars ?? defaultRequestCompressionMinChars
    const level = options.level ?? defaultRequestCompressionLevel
    const existingEncoding = new Headers(headers).get('content-encoding')
    identityReason = !enabled ? 'disabled'
      : vpcEndpoint(url) ? 'vpc_endpoint'
        : endpointDisabled(key) ? 'endpoint_disabled'
          : body.length < minChars ? 'below_threshold'
            : typeof zlib.zstdCompress !== 'function' || zlib.constants.ZSTD_c_compressionLevel === undefined ? 'native_unavailable'
              : existingEncoding && existingEncoding !== 'identity' ? 'existing_encoding' : undefined
    if (identityReason) return dispatch(body, headers)
    let compressed: Buffer
    const original = Buffer.from(body, 'utf8')
    try {
      compressed = await promisify(zlib.zstdCompress)(original, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
      })
    } catch {
      signal.throwIfAborted()
      identityReason = 'compression_error'
      logger?.warn?.('[Qoder Request] Zstd compression failed; sending identity', { requestId })
      return dispatch(body, headers)
    }
    signal.throwIfAborted()
    if (compressed.byteLength >= original.byteLength) {
      identityReason = 'not_smaller'
      return dispatch(body, headers)
    }
    const identityHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) =>
      !['content-length', 'content-encoding'].includes(key.toLowerCase())))
    logger?.debug?.('[Qoder Request] Sending zstd', {
      requestId, originalBytes: original.byteLength, compressedBytes: compressed.byteLength, level,
    })
    this.compressedEndpoint = key
    const response = await dispatch(new Uint8Array(compressed), { ...identityHeaders, 'Content-Encoding': 'zstd' })
    const rejection = await probe(response, signal)
    signal.throwIfAborted()
    if (!rejection) return response
    void response.body?.cancel().catch(() => undefined)
    this.rejectCompression(response.status, rejection)
  }

  confirm(): void {
    this.compressedEndpoint = undefined
  }

  /** Qoder may reject the encoding in its SSE envelope before model output. */
  rejectStreamError(error: unknown): void {
    if (!(error instanceof QoderLlmError) || !this.compressedEndpoint) return
    const status = error.failure.status
    const cause = error.cause
    if (typeof status !== 'number') return
    const text = typeof cause === 'string' ? cause : JSON.stringify(cause) ?? ''
    const rejection = compressionRejection(status, text)
    if (rejection) this.rejectCompression(status, rejection)
  }

  private rejectCompression(status: number, reason: Rejection): never {
    if (this.compressedEndpoint) disableEndpoint(this.compressedEndpoint)
    // DSH retries with a new request identity. Never replay a model stream here.
    throw new QoderLlmError(`Qoder rejected Zstd (${reason}); retry without compression.`, 'TRANSPORT', { status })
  }
}
