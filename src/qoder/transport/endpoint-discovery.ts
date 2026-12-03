import { QoderLlmError } from '../errors.ts'
import type { QoderRegion } from '../region.ts'
import { getQoderInferencePingUrl, getQoderPublicEndpointsUrl } from './endpoints.ts'
import { redactLogValue, type QoderLogger } from './logging.ts'
import { awaitWithAbort, readLimitedText, SingleFlight, withDeadline } from './request.ts'
import { qoderDecodeBody } from './wire/encoding.ts'

const discoveryTimeoutMs = 5_000
const probeTimeoutMs = 2_000
const endpointTtlMs = 5 * 60_000
const failedDiscoveryTtlMs = 15_000
const maxDiscoveryBytes = 256 * 1024
const maxProbedCandidates = 8
const maxRegionHeaderLength = 64

const qoderRegionHostnames: Record<QoderRegion, RegExp> = {
  global: /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*qoder\.sh$/u,
  china: /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*qoder\.com\.cn$/u,
}

export const qoderEndpointCategories = [
  'center',
  'inference',
  'fastInference',
  'securityInference',
  'openapi',
] as const

export type QoderEndpointCategory = (typeof qoderEndpointCategories)[number]

export interface QoderInferenceEndpoint {
  readonly origin: string
  /** Upstream `X-Qoder-Region` routing header value. */
  readonly regionHeader: string
}

export type QoderDiscoveredEndpoint = QoderInferenceEndpoint

export interface QoderEndpointRoute {
  readonly endpoint?: QoderDiscoveredEndpoint
  readonly rejectRedirects?: boolean
  readonly onNetworkFailure?: () => void
}

export type QoderEndpointTopology = Record<QoderEndpointCategory, readonly QoderDiscoveredEndpoint[]>

export interface QoderEndpointDiscoveryOptions {
  readonly region?: QoderRegion
  readonly logger?: QoderLogger
}

const discoveryPayloadFields: Record<QoderEndpointCategory, string> = {
  center: 'centerNodes',
  inference: 'inferNodes',
  fastInference: 'fastMode',
  securityInference: 'security',
  openapi: 'openapiNodes',
}

function isDiscoveryOptions(value: QoderEndpointDiscoveryOptions | QoderLogger): value is QoderEndpointDiscoveryOptions {
  return 'region' in value || 'logger' in value
}

function endpointKey(endpoint: QoderDiscoveredEndpoint): string {
  return `${endpoint.origin}/${endpoint.regionHeader}`
}

function parseEndpoint(value: unknown, region: QoderRegion): QoderDiscoveredEndpoint | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { url, region: rawRegion, type } = value as Record<string, unknown>
  if (type !== 'public' || typeof url !== 'string') return undefined
  if (typeof rawRegion !== 'string' && !(typeof rawRegion === 'number' && Number.isFinite(rawRegion))) return undefined
  const regionHeader = String(rawRegion)
  if (!regionHeader || regionHeader.length > maxRegionHeaderLength || /[^\x21-\x7e]/u.test(regionHeader)) return undefined

  const parsed = URL.parse(url)
  const hostnamePattern = qoderRegionHostnames[region] ?? qoderRegionHostnames.global
  if (parsed === null || parsed.protocol !== 'https:' || !hostnamePattern.test(parsed.hostname)
    || parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return undefined
  }
  return { origin: parsed.origin, regionHeader }
}

function cancelResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

interface ParsedDiscoveryPayload {
  readonly encoding: 'json' | 'qoder-encoded'
  readonly decodedBody: string
  readonly payload: unknown
  readonly candidatesByCategory: Record<QoderEndpointCategory, readonly unknown[]>
}

function arrayField(record: Record<string, unknown> | undefined, field: string): readonly unknown[] {
  const value = record?.[field]
  return Array.isArray(value) ? value : []
}

function parseDiscoveryPayload(text: string): ParsedDiscoveryPayload {
  let encoding: 'json' | 'qoder-encoded' = 'json'
  let decodedBody = text
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    encoding = 'qoder-encoded'
    decodedBody = qoderDecodeBody(text)
    payload = JSON.parse(decodedBody)
  }
  const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : undefined
  const candidatesByCategory = {
    center: arrayField(record, discoveryPayloadFields.center),
    inference: arrayField(record, discoveryPayloadFields.inference),
    fastInference: arrayField(record, discoveryPayloadFields.fastInference),
    securityInference: arrayField(record, discoveryPayloadFields.securityInference),
    openapi: arrayField(record, discoveryPayloadFields.openapi),
  } satisfies Record<QoderEndpointCategory, readonly unknown[]>
  return { encoding, decodedBody, payload, candidatesByCategory }
}

function collectEligibleEndpoints(candidates: readonly unknown[], region: QoderRegion): QoderDiscoveredEndpoint[] {
  const seen = new Set<string>()
  const endpoints: QoderDiscoveredEndpoint[] = []
  for (const raw of candidates) {
    const endpoint = parseEndpoint(raw, region)
    if (!endpoint) continue
    const key = endpointKey(endpoint)
    if (seen.has(key)) continue
    seen.add(key)
    endpoints.push(endpoint)
    if (endpoints.length >= maxProbedCandidates) break
  }
  return endpoints
}

function discoveryAborted(): QoderLlmError {
  return new QoderLlmError('Qoder inference endpoint discovery was aborted.', 'ABORTED')
}

/** Look up, probe, and maintain the public Qoder endpoint topology without blocking requests. */
export class QoderInferenceEndpointDiscovery {
  private readonly refresh = new SingleFlight<QoderEndpointTopology | undefined>()
  private readonly fetchImpl: typeof fetch
  private readonly region: QoderRegion
  private readonly discoveryUrl: string
  private readonly logger?: QoderLogger
  private cached?: { topology: QoderEndpointTopology; expiresAt: number }
  private nextRetryAllowedAt = 0

  constructor(fetchImpl: typeof fetch, options?: QoderEndpointDiscoveryOptions | QoderLogger) {
    this.fetchImpl = fetchImpl
    if (options && isDiscoveryOptions(options)) {
      this.region = options.region ?? 'global'
      this.logger = options.logger
    } else {
      this.region = 'global'
      this.logger = options
    }
    this.discoveryUrl = getQoderPublicEndpointsUrl(this.region)
  }

  /** Trigger a non-blocking background discovery refresh when cache is absent or expired. */
  async warmup(): Promise<void> {
    if (this.cached && this.cached.expiresAt > Date.now()) return
    if (Date.now() < this.nextRetryAllowedAt) return
    try {
      await this.runDiscoveryFlight(undefined)
    } catch {
      // Background warmup must never surface unhandled rejections.
    }
  }

  /**
   * Return the current healthy endpoint for `category` synchronously without blocking.
   * Triggers background warmup/SWR refresh when uninitialized or expired.
   */
  peek(category: QoderEndpointCategory): QoderDiscoveredEndpoint | undefined {
    const now = Date.now()
    if (this.cached === undefined) {
      if (now >= this.nextRetryAllowedAt) void this.warmup()
      return undefined
    }
    const endpoint = this.cached.topology[category][0]
    if (this.cached.expiresAt <= now) {
      if (now >= this.nextRetryAllowedAt) void this.warmup()
      return endpoint
    }
    if (endpoint !== undefined) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Using cached result', {
        region: this.region,
        category,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        fallback: false,
        remainingTtlMs: Math.max(0, this.cached.expiresAt - now),
      })
    }
    return endpoint
  }

  /** Build a route descriptor with redirect protection and failure eviction wired in. */
  resolveRoute(category: QoderEndpointCategory): QoderEndpointRoute {
    const endpoint = this.peek(category)
    return {
      endpoint,
      rejectRedirects: true,
      ...endpoint === undefined ? {} : { onNetworkFailure: () => this.reportFailure(category, endpoint) },
    }
  }

  /** Evict an endpoint that failed at the transport layer and re-warm if the role becomes empty. */
  reportFailure(category: QoderEndpointCategory, endpoint: QoderDiscoveredEndpoint): void {
    if (!this.cached) return
    const current = this.cached.topology[category]
    const targetKey = endpointKey(endpoint)
    const remaining = current.filter(candidate => endpointKey(candidate) !== targetKey)
    if (remaining.length === current.length) return
    this.cached = {
      ...this.cached,
      topology: { ...this.cached.topology, [category]: remaining },
    }
    this.logger?.debug?.('[Qoder Endpoint Discovery] Evicted unhealthy endpoint', {
      region: this.region,
      category,
      origin: endpoint.origin,
      regionHeader: endpoint.regionHeader,
      remainingCount: remaining.length,
    })
    if (remaining.length === 0 && Date.now() >= this.nextRetryAllowedAt) {
      void this.runDiscoveryFlight(undefined).catch(() => undefined)
    }
  }

  /** Await discovery on demand and return the preferred healthy endpoint for `category`. */
  async resolve(
    signal?: AbortSignal,
    category: QoderEndpointCategory = 'inference',
  ): Promise<QoderDiscoveredEndpoint | undefined> {
    if (signal?.aborted) throw discoveryAborted()
    const now = Date.now()
    if (this.cached && this.cached.expiresAt > now) {
      const endpoint = this.cached.topology[category][0]
      this.logger?.debug?.('[Qoder Endpoint Discovery] Using cached result', {
        region: this.region,
        category,
        origin: endpoint?.origin ?? null,
        regionHeader: endpoint?.regionHeader ?? null,
        fallback: endpoint === undefined,
        remainingTtlMs: Math.max(0, this.cached.expiresAt - now),
      })
      return endpoint
    }
    if (this.cached === undefined && now < this.nextRetryAllowedAt) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Using cached result', {
        region: this.region,
        category,
        origin: null,
        regionHeader: null,
        fallback: true,
        remainingTtlMs: Math.max(0, this.nextRetryAllowedAt - now),
      })
      return undefined
    }
    const topology = await this.runDiscoveryFlight(signal)
    return topology?.[category][0]
  }

  private runDiscoveryFlight(signal?: AbortSignal): Promise<QoderEndpointTopology | undefined> {
    return this.refresh.run(this.region, signal, async sharedSignal => {
      const deadline = withDeadline(sharedSignal, discoveryTimeoutMs)
      const topology = await this.discover(deadline.signal, deadline.timeoutSignal, sharedSignal)
      if (!sharedSignal.aborted) {
        const now = Date.now()
        if (topology === undefined) {
          this.cached = undefined
          this.nextRetryAllowedAt = now + failedDiscoveryTtlMs
        } else {
          this.cached = { topology, expiresAt: now + endpointTtlMs }
          this.nextRetryAllowedAt = 0
        }
      }
      return topology
    }, discoveryAborted)
  }

  private async get(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    signal.throwIfAborted()
    const request = this.fetchImpl(url, { method: 'GET', headers, signal, redirect: 'error', credentials: 'omit' })
      .then(response => {
        if (signal.aborted) cancelResponseBody(response)
        return response
      })
    return awaitWithAbort(request, signal, discoveryAborted)
  }

  private async discover(
    signal: AbortSignal,
    timeoutSignal: AbortSignal,
    outerSignal: AbortSignal,
  ): Promise<QoderEndpointTopology | undefined> {
    const startedAt = performance.now()
    try {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Fetching public endpoints', {
        region: this.region,
        url: this.discoveryUrl,
      })
      const response = await this.get(this.discoveryUrl, { accept: 'application/json' }, signal)
      if (!response.ok) {
        cancelResponseBody(response)
        this.logger?.debug?.('[Qoder Endpoint Discovery] Public endpoints request failed', {
          region: this.region,
          url: this.discoveryUrl,
          status: response.status,
          durationMs: Math.round(performance.now() - startedAt),
        })
        return undefined
      }
      const text = await readLimitedText(response, maxDiscoveryBytes, 'Qoder endpoint discovery', signal)
      this.logger?.debug?.('[Qoder Endpoint Discovery] Public endpoints response received', {
        region: this.region,
        url: this.discoveryUrl,
        status: response.status,
        contentType: response.headers.get('content-type'),
        rawBody: text,
        durationMs: Math.round(performance.now() - startedAt),
      })
      const parsed = parseDiscoveryPayload(text)
      const eligibleByCategory = {
        center: collectEligibleEndpoints(parsed.candidatesByCategory.center, this.region),
        inference: collectEligibleEndpoints(parsed.candidatesByCategory.inference, this.region),
        fastInference: collectEligibleEndpoints(parsed.candidatesByCategory.fastInference, this.region),
        securityInference: collectEligibleEndpoints(parsed.candidatesByCategory.securityInference, this.region),
        openapi: collectEligibleEndpoints(parsed.candidatesByCategory.openapi, this.region),
      } satisfies QoderEndpointTopology

      this.logger?.debug?.('[Qoder Endpoint Discovery] Parsed endpoint candidates', {
        region: this.region,
        encoding: parsed.encoding,
        decodedBody: parsed.decodedBody,
        payload: parsed.payload,
        candidateCounts: Object.fromEntries(
          qoderEndpointCategories.map(category => [category, parsed.candidatesByCategory[category].length]),
        ),
        eligibleEndpoints: eligibleByCategory,
        durationMs: Math.round(performance.now() - startedAt),
      })

      const topology = await this.probeTopology(eligibleByCategory, signal)
      if (topology !== undefined) {
        const selected = Object.fromEntries(
          qoderEndpointCategories.map(category => [category, topology[category][0] ?? null]),
        )
        this.logger?.debug?.('[Qoder Endpoint Discovery] Selected inference endpoint', {
          region: this.region,
          origin: topology.inference[0]?.origin ?? null,
          regionHeader: topology.inference[0]?.regionHeader ?? null,
          selected,
          topology,
          durationMs: Math.round(performance.now() - startedAt),
          ttlMs: endpointTtlMs,
        })
        return topology
      }
      this.logger?.debug?.('[Qoder Endpoint Discovery] Falling back to static endpoint', {
        region: this.region,
        reason: 'no_reachable_candidate',
        candidateCount: parsed.candidatesByCategory.inference.length,
        durationMs: Math.round(performance.now() - startedAt),
      })
    } catch (error) {
      const timedOut = timeoutSignal.aborted && !outerSignal.aborted
      this.logger?.debug?.('[Qoder Endpoint Discovery] Discovery failed; falling back to static endpoint', redactLogValue({
        region: this.region,
        aborted: outerSignal.aborted,
        timedOut,
        durationMs: Math.round(performance.now() - startedAt),
        error,
      }))
      return undefined
    }
    return undefined
  }

  private async probeTopology(
    eligibleByCategory: QoderEndpointTopology,
    signal: AbortSignal,
  ): Promise<QoderEndpointTopology | undefined> {
    const uniqueTargets = new Map<string, QoderDiscoveredEndpoint>()
    const keyCategories = new Map<string, QoderEndpointCategory[]>()
    const uncoveredCategories = new Set<QoderEndpointCategory>()
    for (const category of qoderEndpointCategories) {
      if (eligibleByCategory[category].length > 0) uncoveredCategories.add(category)
      for (const endpoint of eligibleByCategory[category]) {
        const key = endpointKey(endpoint)
        if (!uniqueTargets.has(key)) uniqueTargets.set(key, endpoint)
        const categories = keyCategories.get(key)
        if (categories) categories.push(category)
        else keyCategories.set(key, [category])
      }
    }
    if (uniqueTargets.size === 0) return undefined
    signal.throwIfAborted()

    const probeController = new AbortController()
    const probeSignal = withDeadline(AbortSignal.any([signal, probeController.signal]), probeTimeoutMs).signal
    const ranks = new Map<string, number>()
    let nextRank = 0
    try {
      await Promise.all([...uniqueTargets.entries()].map(async ([key, endpoint]) => {
        const ok = await this.probe(endpoint, probeSignal)
        if (!ok) return
        ranks.set(key, nextRank++)
        for (const category of keyCategories.get(key) ?? []) uncoveredCategories.delete(category)
        if (uncoveredCategories.size === 0 && !probeController.signal.aborted) {
          probeController.abort('all categories covered')
        }
      }))
    } finally {
      if (!probeController.signal.aborted) probeController.abort('probe finished')
    }
    signal.throwIfAborted()
    if (ranks.size === 0) return undefined

    const sortHealthy = (endpoints: readonly QoderDiscoveredEndpoint[]): QoderDiscoveredEndpoint[] =>
      endpoints
        .filter(endpoint => ranks.has(endpointKey(endpoint)))
        .sort((left, right) => ranks.get(endpointKey(left))! - ranks.get(endpointKey(right))!)

    return {
      center: sortHealthy(eligibleByCategory.center),
      inference: sortHealthy(eligibleByCategory.inference),
      fastInference: sortHealthy(eligibleByCategory.fastInference),
      securityInference: sortHealthy(eligibleByCategory.securityInference),
      openapi: sortHealthy(eligibleByCategory.openapi),
    }
  }

  private async probe(endpoint: QoderDiscoveredEndpoint, signal: AbortSignal): Promise<boolean> {
    const startedAt = performance.now()
    const pingUrl = getQoderInferencePingUrl(endpoint.origin)
    try {
      const response = await this.get(pingUrl, { 'X-Qoder-Region': endpoint.regionHeader }, signal)
      cancelResponseBody(response)
      const ok = response.ok && !signal.aborted
      this.logger?.debug?.('[Qoder Endpoint Discovery] Probe completed', {
        region: this.region,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        status: response.status,
        ok,
        durationMs: Math.round(performance.now() - startedAt),
      })
      return ok
    } catch (error) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Probe failed', redactLogValue({
        region: this.region,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        aborted: signal.aborted,
        durationMs: Math.round(performance.now() - startedAt),
        error,
      }))
      return false
    }
  }
}

export { QoderInferenceEndpointDiscovery as QoderEndpointDiscovery }
