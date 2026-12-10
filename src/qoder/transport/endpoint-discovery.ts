import { QoderLlmError } from '../errors.ts'
import type { QoderRegion } from '../region.ts'
import { getQoderInferencePingUrl, getQoderPublicEndpointsUrl } from './endpoints.ts'
import { fetchQoderViaFallbackIp, isQoderFallbackIp, type QoderFallbackIpFetch } from './fallback-ip-fetch.ts'
import { redactLogValue, type QoderLogger } from './logging.ts'
import { awaitWithAbort, readLimitedText, SingleFlight, withDeadline } from './request.ts'
import { qoderDecodeBody } from './wire/encoding.ts'

const discoveryTimeoutMs = 5_000
const probeTimeoutMs = 2_000
const endpointTtlMs = 5 * 60_000
const failedDiscoveryTtlMs = 15_000
const failureReprobeCooldownMs = 15_000
const maxDiscoveryBytes = 256 * 1024
const maxProbedCandidates = 8
const maxFallbackIpsPerHostname = 4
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
  readonly probeTimeoutMs?: number
  readonly fetchViaFallbackIp?: QoderFallbackIpFetch
}

const discoveryPayloadFields: Record<QoderEndpointCategory, string> = {
  center: 'centerNodes',
  inference: 'inferNodes',
  fastInference: 'fastMode',
  securityInference: 'security',
  openapi: 'openapiNodes',
}

function isDiscoveryOptions(value: QoderEndpointDiscoveryOptions | QoderLogger): value is QoderEndpointDiscoveryOptions {
  return 'region' in value || 'logger' in value || 'probeTimeoutMs' in value || 'fetchViaFallbackIp' in value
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
  readonly candidatesByCategory: Record<QoderEndpointCategory, readonly unknown[]>
  readonly fallbackIpMap?: Record<string, unknown>
  readonly fallbackExpiresAt: number
}

interface VerifiedFallbackIp {
  readonly ip: string
  readonly expiresAt: number
}

interface AdvertisedFallbackIps {
  readonly eligibleByCategory: QoderEndpointTopology
  readonly byHostname: ReadonlyMap<string, readonly string[]>
  readonly expiresAt: number
}

interface DiscoveredTopology {
  readonly topology: QoderEndpointTopology
  readonly fallbackIps: ReadonlyMap<string, VerifiedFallbackIp>
  readonly advertisedFallbackIps?: AdvertisedFallbackIps
}

function preferredEndpoint(
  result: DiscoveredTopology,
  category: QoderEndpointCategory,
  now: number,
  allowFallback = true,
): QoderDiscoveredEndpoint | undefined {
  return result.topology[category].find(endpoint => {
    const fallback = result.fallbackIps.get(endpointKey(endpoint))
    return fallback === undefined || (allowFallback && fallback.expiresAt > now)
  })
}

function arrayField(record: Record<string, unknown> | undefined, field: string): readonly unknown[] {
  const value = record?.[field]
  return Array.isArray(value) ? value : []
}

function parseDiscoveryPayload(text: string): ParsedDiscoveryPayload {
  let encoding: 'json' | 'qoder-encoded' = 'json'
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    encoding = 'qoder-encoded'
    try {
      payload = JSON.parse(qoderDecodeBody(text))
    } catch {
      // JSON parsing errors can quote the original response text.
      throw new QoderLlmError('Invalid Qoder endpoint discovery response.', 'MALFORMED_RESPONSE')
    }
  }
  const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : undefined
  const candidatesByCategory = {
    center: arrayField(record, discoveryPayloadFields.center),
    inference: arrayField(record, discoveryPayloadFields.inference),
    fastInference: arrayField(record, discoveryPayloadFields.fastInference),
    securityInference: arrayField(record, discoveryPayloadFields.securityInference),
    openapi: arrayField(record, discoveryPayloadFields.openapi),
  } satisfies Record<QoderEndpointCategory, readonly unknown[]>
  const map = record?.fallbackIpMap
  const fallbackIpMap = map !== null && typeof map === 'object' && !Array.isArray(map)
    ? map as Record<string, unknown>
    : undefined
  const expiry = record?.fallbackExpiresAt
  const fallbackExpiresAt = expiry === undefined ? Infinity
    : typeof expiry === 'number' && Number.isSafeInteger(expiry * 1_000) ? expiry * 1_000
    : 0
  return { encoding, candidatesByCategory, fallbackIpMap, fallbackExpiresAt }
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

function collectAdvertisedFallbackIps(
  eligibleByCategory: QoderEndpointTopology,
  map: Record<string, unknown> | undefined,
  upstreamExpiresAt: number,
): AdvertisedFallbackIps | undefined {
  const now = Date.now()
  if (map === undefined || upstreamExpiresAt <= now) return undefined
  const byHostname = new Map<string, readonly string[]>()
  const hostnames = new Set(Object.values(eligibleByCategory).flat().map(endpoint => new URL(endpoint.origin).hostname))
  for (const hostname of hostnames) {
    const addresses = [...new Set(arrayField(map, hostname).filter(isQoderFallbackIp))].slice(0, maxFallbackIpsPerHostname)
    if (addresses.length > 0) byHostname.set(hostname, addresses)
  }
  if (byHostname.size === 0) return undefined
  return { eligibleByCategory, byHostname, expiresAt: Math.min(now + endpointTtlMs, upstreamExpiresAt) }
}

function discoveryAborted(): QoderLlmError {
  return new QoderLlmError('Qoder inference endpoint discovery was aborted.', 'ABORTED')
}

/** Look up, probe, and maintain the public Qoder endpoint topology without blocking requests. */
export class QoderInferenceEndpointDiscovery {
  private readonly refresh = new SingleFlight<DiscoveredTopology | undefined>()
  private readonly fetchImpl: typeof fetch
  private readonly fetchViaFallbackIp: QoderFallbackIpFetch
  private readonly region: QoderRegion
  private readonly discoveryUrl: string
  private readonly logger?: QoderLogger
  private readonly probeTimeoutMs: number
  private cached?: DiscoveredTopology & { expiresAt: number }
  private nextRetryAllowedAt = 0
  private nextFailureReprobeAt = 0

  constructor(fetchImpl: typeof fetch, options?: QoderEndpointDiscoveryOptions | QoderLogger) {
    this.fetchImpl = fetchImpl
    if (options && isDiscoveryOptions(options)) {
      this.region = options.region ?? 'global'
      this.logger = options.logger
      this.probeTimeoutMs = options.probeTimeoutMs ?? probeTimeoutMs
      this.fetchViaFallbackIp = options.fetchViaFallbackIp ?? fetchQoderViaFallbackIp
    } else {
      this.region = 'global'
      this.logger = options
      this.probeTimeoutMs = probeTimeoutMs
      this.fetchViaFallbackIp = fetchQoderViaFallbackIp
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

  /** Return an unexpired address verified for this exact logical endpoint. */
  fallbackIpFor(origin: string, regionHeader: string): string | undefined {
    const cached = this.cached
    const now = Date.now()
    if (cached === undefined || cached.expiresAt <= now) return undefined
    const fallback = cached.fallbackIps.get(endpointKey({ origin, regionHeader }))
    return fallback !== undefined && fallback.expiresAt > now ? fallback.ip : undefined
  }

  /**
   * Return the current healthy endpoint for `category` synchronously without blocking.
   * Triggers background warmup/SWR refresh when uninitialized or expired.
   */
  peek(category: QoderEndpointCategory): QoderDiscoveredEndpoint | undefined {
    const now = Date.now()
    const cached = this.cached
    if (cached === undefined) {
      if (now >= this.nextRetryAllowedAt) void this.warmup()
      return undefined
    }
    if (cached.expiresAt <= now) {
      if (now >= this.nextRetryAllowedAt) void this.warmup()
      return preferredEndpoint(cached, category, now, false)
    }
    const endpoint = preferredEndpoint(cached, category, now)
    if (endpoint !== undefined) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Using cached result', {
        region: this.region,
        category,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        fallback: false,
        remainingTtlMs: cached.expiresAt - now,
      })
    }
    return endpoint
  }

  /** Build a route descriptor with redirect protection and throttled failure reprobing wired in. */
  resolveRoute(category: QoderEndpointCategory): QoderEndpointRoute {
    const endpoint = this.peek(category)
    return {
      endpoint,
      rejectRedirects: true,
      ...endpoint === undefined ? {} : { onNetworkFailure: () => this.reportFailure(category, endpoint) },
    }
  }

  /** Trigger a cooldown-throttled background reprobe when a cached endpoint fails at the transport layer. */
  reportFailure(category: QoderEndpointCategory, endpoint: QoderDiscoveredEndpoint): void {
    if (!this.cached) return
    const targetKey = endpointKey(endpoint)
    if (!this.cached.topology[category].some(candidate => endpointKey(candidate) === targetKey)) return
    const now = Date.now()
    if (now < this.nextFailureReprobeAt || now < this.nextRetryAllowedAt) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Skipping network-failure reprobe during cooldown', {
        region: this.region,
        category,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        remainingCooldownMs: Math.max(this.nextFailureReprobeAt - now, this.nextRetryAllowedAt - now),
      })
      return
    }
    this.nextFailureReprobeAt = now + failureReprobeCooldownMs
    this.logger?.debug?.('[Qoder Endpoint Discovery] Triggering background reprobe after network failure', {
      region: this.region,
      category,
      origin: endpoint.origin,
      regionHeader: endpoint.regionHeader,
      cooldownMs: failureReprobeCooldownMs,
    })
    void this.runDiscoveryFlight(undefined).catch(() => undefined)
  }

  /** Await discovery on demand and return the preferred healthy endpoint for `category`. */
  async resolve(
    signal?: AbortSignal,
    category: QoderEndpointCategory = 'inference',
  ): Promise<QoderDiscoveredEndpoint | undefined> {
    if (signal?.aborted) throw discoveryAborted()
    const now = Date.now()
    if (this.cached && this.cached.expiresAt > now) {
      const endpoint = preferredEndpoint(this.cached, category, now)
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
    const result = await this.runDiscoveryFlight(signal)
    return result && preferredEndpoint(result, category, Date.now())
  }

  private runDiscoveryFlight(signal?: AbortSignal): Promise<DiscoveredTopology | undefined> {
    return this.refresh.run(this.region, signal, async sharedSignal => {
      const deadline = withDeadline(sharedSignal, discoveryTimeoutMs)
      const result = await this.discover(deadline.signal, deadline.timeoutSignal, sharedSignal)
      if (!sharedSignal.aborted) {
        const now = Date.now()
        if (result === undefined) {
          this.cached = undefined
          this.nextRetryAllowedAt = now + failedDiscoveryTtlMs
        } else {
          this.cached = { ...result, expiresAt: now + endpointTtlMs }
          this.nextRetryAllowedAt = 0
        }
      }
      return result
    }, discoveryAborted)
  }

  private async get(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    redirect: RequestRedirect = 'error',
    ip?: string,
  ): Promise<Response> {
    signal.throwIfAborted()
    const init = { method: 'GET', headers, signal, redirect, credentials: 'omit' } satisfies RequestInit
    const request = (ip === undefined ? this.fetchImpl(url, init) : this.fetchViaFallbackIp(url, init, ip))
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
  ): Promise<DiscoveredTopology | undefined> {
    const startedAt = performance.now()
    try {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Fetching public endpoints', {
        region: this.region,
        url: this.discoveryUrl,
      })
      const previous = this.cached?.advertisedFallbackIps
      const canReuseAdvertisement = previous !== undefined && previous.expiresAt > Date.now()
      const bootstrapBudget = Math.max(1, discoveryTimeoutMs - this.probeTimeoutMs - this.fallbackProbeBudgetMs())
      const bootstrapSignal = canReuseAdvertisement ? withDeadline(signal, bootstrapBudget).signal : signal
      let response: Response
      try {
        response = await this.get(this.discoveryUrl, { accept: 'application/json' }, bootstrapSignal)
      } catch (error) {
        if (!canReuseAdvertisement || signal.aborted || previous.expiresAt <= Date.now()) throw error
        this.logger?.debug?.('[Qoder Endpoint Discovery] Reprobing cached candidates after a discovery connection failure', {
          region: this.region,
        })
        return await this.probeTopology(previous.eligibleByCategory, previous, signal)
      }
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
        candidateCounts: Object.fromEntries(
          qoderEndpointCategories.map(category => [category, parsed.candidatesByCategory[category].length]),
        ),
        eligibleEndpoints: eligibleByCategory,
        durationMs: Math.round(performance.now() - startedAt),
      })

      const advertisedFallbackIps = collectAdvertisedFallbackIps(eligibleByCategory, parsed.fallbackIpMap, parsed.fallbackExpiresAt)
      const result = await this.probeTopology(eligibleByCategory, advertisedFallbackIps, signal)
      if (result !== undefined) {
        const { topology } = result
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
        return result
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
    advertisedFallbackIps: AdvertisedFallbackIps | undefined,
    signal: AbortSignal,
  ): Promise<DiscoveredTopology | undefined> {
    const uniqueTargets = new Map<string, QoderDiscoveredEndpoint>()
    for (const category of qoderEndpointCategories) {
      for (const endpoint of eligibleByCategory[category]) {
        const key = endpointKey(endpoint)
        if (!uniqueTargets.has(key)) uniqueTargets.set(key, endpoint)
      }
    }
    if (uniqueTargets.size === 0) return undefined
    signal.throwIfAborted()

    const probeController = new AbortController()
    const probeSignal = AbortSignal.any([signal, probeController.signal])
    const domainSignal = withDeadline(probeSignal, this.probeTimeoutMs).signal
    const ranks = new Map<string, number>()
    const fallbackIps = new Map<string, VerifiedFallbackIp>()
    let nextRank = 0
    try {
      await Promise.all([...uniqueTargets.entries()].map(async ([key, endpoint]) => {
        const hostname = new URL(endpoint.origin).hostname
        const fallbackExpiresAt = advertisedFallbackIps?.expiresAt ?? 0
        const addresses = (fallbackExpiresAt > Date.now() && advertisedFallbackIps?.byHostname.get(hostname)) || []
        const result = await this.probeEndpoint(endpoint, addresses, fallbackExpiresAt, domainSignal, probeSignal)
        if (result === undefined) return
        ranks.set(key, nextRank++)
        if (result.fallback !== undefined) fallbackIps.set(key, result.fallback)
      }))
    } finally {
      if (!probeController.signal.aborted) probeController.abort('probe finished')
    }
    signal.throwIfAborted()
    for (const [key, fallback] of fallbackIps) {
      if (fallback.expiresAt <= Date.now()) {
        fallbackIps.delete(key)
        ranks.delete(key)
      }
    }
    if (ranks.size === 0) return undefined

    const sortHealthy = (endpoints: readonly QoderDiscoveredEndpoint[]): QoderDiscoveredEndpoint[] =>
      endpoints
        .filter(endpoint => ranks.has(endpointKey(endpoint)))
        .sort((left, right) => ranks.get(endpointKey(left))! - ranks.get(endpointKey(right))!)

    return {
      topology: {
        center: sortHealthy(eligibleByCategory.center),
        inference: sortHealthy(eligibleByCategory.inference),
        fastInference: sortHealthy(eligibleByCategory.fastInference),
        securityInference: sortHealthy(eligibleByCategory.securityInference),
        openapi: sortHealthy(eligibleByCategory.openapi),
      },
      fallbackIps,
      advertisedFallbackIps,
    }
  }

  private fallbackProbeBudgetMs(): number {
    return Math.max(1, Math.floor(this.probeTimeoutMs / 2))
  }

  private async probeEndpoint(
    endpoint: QoderDiscoveredEndpoint,
    addresses: readonly string[],
    expiresAt: number,
    domainSignal: AbortSignal,
    signal: AbortSignal,
  ): Promise<{ fallback?: VerifiedFallbackIp } | undefined> {
    const domain = await this.probe(endpoint, domainSignal)
    if (domain === 'healthy') return {}
    if (domain !== 'unreachable' || addresses.length === 0) return undefined

    const fallbackBudget = this.fallbackProbeBudgetMs()
    const fallbackSignal = withDeadline(signal, fallbackBudget).signal
    const addressBudget = Math.max(1, Math.floor(fallbackBudget / addresses.length))
    for (const ip of addresses) {
      if (fallbackSignal.aborted || expiresAt <= Date.now()) break
      const probeSignal = addresses.length === 1 ? fallbackSignal : withDeadline(fallbackSignal, addressBudget).signal
      if (await this.probe(endpoint, probeSignal, ip) === 'healthy' && expiresAt > Date.now()) {
        return { fallback: { ip, expiresAt } }
      }
    }
    return undefined
  }

  private async probe(
    endpoint: QoderDiscoveredEndpoint,
    signal: AbortSignal,
    ip?: string,
  ): Promise<'healthy' | 'unhealthy' | 'unreachable'> {
    const startedAt = performance.now()
    const pingUrl = getQoderInferencePingUrl(endpoint.origin)
    try {
      // Observe HTTP redirects as failed health checks without classifying them as connection failures.
      const response = await this.get(pingUrl, { 'X-Qoder-Region': endpoint.regionHeader }, signal, ip === undefined ? 'manual' : 'error', ip)
      cancelResponseBody(response)
      const ok = response.ok && !signal.aborted
      this.logger?.debug?.('[Qoder Endpoint Discovery] Probe completed', {
        region: this.region,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        status: response.status,
        ok,
        viaFallbackIp: ip !== undefined,
        durationMs: Math.round(performance.now() - startedAt),
      })
      return ok ? 'healthy' : 'unhealthy'
    } catch (error) {
      this.logger?.debug?.('[Qoder Endpoint Discovery] Probe failed', redactLogValue({
        region: this.region,
        origin: endpoint.origin,
        regionHeader: endpoint.regionHeader,
        aborted: signal.aborted,
        viaFallbackIp: ip !== undefined,
        durationMs: Math.round(performance.now() - startedAt),
        error,
      }))
      return 'unreachable'
    }
  }
}

export { QoderInferenceEndpointDiscovery as QoderEndpointDiscovery }
