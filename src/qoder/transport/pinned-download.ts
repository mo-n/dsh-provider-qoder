/** Shared public-address validation and DNS-pinned download primitives for media tools. */
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { isPublicIpAddress } from './public-ip.ts'

export type MediaDownloadLabel = 'image' | 'video'

/** Abort even when an injected DNS, download, or stream implementation is stalled. */
export function abortableOperation<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}

export function checkPublicWebHostname(rawHostname: string): 'UNQUALIFIED_HOST' | 'LOCAL_HOST' | undefined {
  const normalized = rawHostname.replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  if (!normalized) return 'UNQUALIFIED_HOST'
  if (isIP(normalized)) return undefined
  if (/(?:^|\.)(?:localhost|local|internal|test|invalid)$/iu.test(normalized)) return 'LOCAL_HOST'
  if (!normalized.includes('.')) return 'UNQUALIFIED_HOST'
  return undefined
}

export function validatePublicUrl(raw: string, requireHttps: boolean, label: MediaDownloadLabel): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Unsafe ${label} URL`)
  }
  const allowedProtocol = requireHttps ? url.protocol === 'https:' : (url.protocol === 'https:' || url.protocol === 'http:')
  if (!allowedProtocol) throw new Error(`Unsafe ${label} URL`)
  if (url.username || url.password) throw new Error(`Unsafe ${label} URL`)
  const normalized = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  if (!normalized) throw new Error(`Unsafe ${label} URL`)
  if (isIP(normalized)) {
    if (!isPublicIpAddress(normalized)) throw new Error(`Unsafe ${label} address`)
    return url
  }
  if (checkPublicWebHostname(url.hostname) !== undefined) throw new Error(`Unsafe ${label} URL`)
  return url
}

export interface ResolvePinnedDownloadTargetOptions {
  label: MediaDownloadLabel
  requireHttps?: boolean
  resolveAddresses?: (hostname: string) => Promise<readonly string[]>
  onValidated?: (hostname: string) => void
}

export async function resolvePinnedDownloadTarget(
  rawUrl: string,
  options: ResolvePinnedDownloadTargetOptions,
  signal: AbortSignal,
): Promise<{ url: string; addresses: readonly string[] }> {
  const url = validatePublicUrl(rawUrl, options.requireHttps ?? false, options.label)
  options.onValidated?.(url.hostname)
  const ipHost = url.hostname.replace(/^\[|\]$/gu, '')
  if (isIP(ipHost)) {
    if (!isPublicIpAddress(ipHost)) throw new Error(`Unsafe ${options.label} address`)
    return { url: url.href, addresses: [ipHost] }
  }
  const lookupAddresses = options.resolveAddresses ?? (
    async (hostname: string) => (await lookup(hostname, { all: true, verbatim: true })).map(entry => entry.address)
  )
  const addresses = await abortableOperation(lookupAddresses(url.hostname), signal)
  if (!addresses.length || addresses.some(address => !isPublicIpAddress(address))) {
    throw new Error(`Unsafe ${options.label} address`)
  }
  return { url: url.href, addresses }
}

/** Connect to a checked address while preserving the original hostname/TLS SNI.
 * Native HTTP(S) never follows redirects and never performs another DNS lookup.
 */
export function pinnedDownload(
  url: string,
  init: RequestInit,
  addresses: readonly string[],
  requestImpl: typeof httpsRequest = new URL(url).protocol === 'http:' ? httpRequest : httpsRequest,
  label: MediaDownloadLabel = 'image',
): Promise<Response> {
  const signal = init.signal
  const candidates = [...new Set(addresses)]
  if (!candidates.length || candidates.some(address => !isPublicIpAddress(address))) return Promise.reject(new Error(`Unsafe ${label} address`))
  const attempt = (address: string): Promise<Response> => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    let responded = false
    const accept = new Headers(init.headers).get('accept') ?? 'image/*'
    const request = requestImpl(url, {
      method: 'GET',
      // Do not reuse a socket opened under another caller's DNS policy.
      agent: false,
      signal: signal ?? undefined,
      headers: { Accept: accept, 'Accept-Encoding': 'identity' },
      lookup: (_hostname, options, callback) => {
        // Node may ask for all addresses for automatic family selection.
        if (options.all) callback(null, [{ address, family: isIP(address) }])
        else callback(null, address, isIP(address))
      },
    }, response => {
      responded = true
      const headers = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(name, item)
        else if (value !== undefined) headers.set(name, value)
      }
      const status = response.statusCode ?? 502
      if ([204, 205, 304].includes(status)) {
        response.resume()
        resolve(new Response(null, { status, headers }))
      } else {
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers }))
      }
    })
    request.once('error', error => {
      // Retry only failures that happen before receiving an HTTP response.
      if (!responded) reject(error)
    })
    request.end()
  })
  return (async () => {
    let lastError: unknown
    for (const address of candidates) {
      try { return await attempt(address) } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        lastError = error
      }
    }
    throw lastError ?? new Error(`${label === 'video' ? 'Video' : 'Image'} download failed`)
  })()
}
