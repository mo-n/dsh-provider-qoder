import { request as httpsRequest } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { pipeline, Readable, type Transform } from 'node:stream'
import { createBrotliDecompress, createUnzip, createZstdDecompress } from 'node:zlib'
import { isPublicIpAddress } from './public-ip.ts'

export type QoderFallbackIpFetch = (url: string | URL, init: RequestInit, ip: string) => Promise<Response>

export function isQoderFallbackIp(ip: unknown): ip is string {
  return typeof ip === 'string' && !ip.includes('%') && isPublicIpAddress(ip)
}

function responseDecoder(encoding: string | undefined): Transform | undefined {
  switch (encoding?.toLowerCase()) {
    case 'gzip':
    case 'deflate': return createUnzip()
    case 'br': return createBrotliDecompress()
    case 'zstd': return createZstdDecompress()
  }
}

function responseBody(response: IncomingMessage): ReadableStream<Uint8Array> {
  const decoder = responseDecoder(response.headers['content-encoding'])
  const source = decoder === undefined ? response : pipeline(response, decoder, () => {})
  return Readable.toWeb(source, {
    strategy: { highWaterMark: source.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>
}

/** Use the Qoder CLI's HTTPS behavior for an advertised fallback IP. */
export async function fetchQoderViaFallbackIp(
  url: string | URL, init: RequestInit, ip: string, requestImpl: typeof httpsRequest = httpsRequest,
): Promise<Response> {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password || target.port
    || target.hostname.startsWith('[') || isIP(target.hostname) || !isQoderFallbackIp(ip)) {
    throw new TypeError('Invalid Qoder fallback IP target')
  }

  const signal = init.signal ?? undefined
  signal?.throwIfAborted()
  const prepared = new Request(target, init)
  const { method, headers } = prepared
  const payload = prepared.body === null ? undefined : Buffer.from(await prepared.arrayBuffer())
  signal?.throwIfAborted()
  const ipTarget = new URL(target)
  ipTarget.hostname = isIP(ip) === 6 ? `[${ip}]` : ip
  headers.delete('host') // Let HTTPS build Host from the IP URL.
  headers.set('accept-encoding', 'identity')
  if (payload !== undefined && !headers.has('content-length')) headers.set('content-length', String(payload.byteLength))

  return new Promise((resolve, reject) => {
    const request = requestImpl(ipTarget, {
      method,
      headers: Object.fromEntries(headers),
      agent: false,
      signal,
      rejectUnauthorized: false,
    }, response => {
      try {
        const status = response.statusCode ?? 502
        const responseHeaders = new Headers()
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item)
          else if (value !== undefined) responseHeaders.set(name, value)
        }
        if ([301, 302, 303, 307, 308].includes(status) && responseHeaders.has('location')) {
          throw new TypeError('Unexpected Qoder fallback IP redirect')
        }
        const nullBody = method === 'HEAD' || [204, 205, 304].includes(status)
        if (nullBody) response.resume()
        resolve(new Response(nullBody ? null : responseBody(response), {
          status, statusText: response.statusMessage, headers: responseHeaders,
        }))
      } catch (error) {
        response.destroy()
        reject(error)
      }
    })
    request.on('error', error => reject(signal?.aborted ? signal.reason : error))
    request.end(payload)
  })
}
