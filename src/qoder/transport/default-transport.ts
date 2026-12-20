/** Deep module owning all communication with Qoder. */

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { QoderAuthManager } from './auth.ts'
import type { QoderCatalogModel } from '../catalog.ts'
import type { QoderRegion } from './endpoints.ts'
import { QoderInferenceEndpointDiscovery, type QoderDiscoveredEndpoint, type QoderEndpointRoute } from './endpoint-discovery.ts'
import { fetchQoderViaFallbackIp } from './fallback-ip-fetch.ts'
import { QoderLlmError } from '../errors.ts'
import type { QoderLogger } from './logging.ts'
import { fetchQoderModels } from './catalog-reader.ts'
import {
  defaultResponseHeaderTimeoutMs,
  opaqueCredentialKey,
  retryMetadataRead,
  SingleFlight,
} from './request.ts'
import { translateQoderMessages, validateQoderRequestShape } from './wire/prepare.ts'
import { QoderImageUploader } from './image-upload.ts'
import { QoderUsageReader } from './account-reader.ts'
import { searchImages, generateImage, validateImageSearch, validateImageGeneration, type ImageToolDependencies } from './image-tools.ts'
import type { QoderImageSearchRequest, QoderImageSearchResult, QoderImageGenerationRequest, QoderImageGenerationResult } from '../images.ts'
import { submitVideo, getVideoTask, downloadVideo, validateVideoGeneration, validateVideoTaskId, type VideoToolDependencies } from './video-tools.ts'
import type { QoderVideoDownloadResult, QoderVideoSubmitRequest, QoderVideoSubmitResult, QoderVideoTaskInfo } from '../videos.ts'
import { QoderSearchClient } from './search.ts'
import type { WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web'
import type { QoderAccountInfo } from '../account.ts'
import type { QoderModelTransport, QoderRunInferenceEndpointPins, QoderTransport, QoderTransportOptions } from './index.ts'
import { streamQoderChat } from './chat.ts'
import { QoderBrowserAuthorization } from './browser-authorization.ts'
import type { QoderCredentialLease } from '../authorization.ts'
import type { CosyCredentials } from './wire/cosy.ts'
import { streamModelServerChat } from './model-server.ts'
import { defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel } from './request-compression.ts'
import { retainQoderBusiness } from './business-finish.ts'
import { getMachineId, qoderMachineIdPaths } from './machine-id.ts'
import type { QoderHostRun } from '../turn.ts'

export const defaultStreamIdleTimeoutMs = 5 * 60 * 1000

function aborted(message: string): QoderLlmError {
  return new QoderLlmError(message, 'ABORTED')
}

export class DefaultQoderTransport implements QoderTransport {
  readonly authorization: QoderBrowserAuthorization
  private readonly resolveCredential: QoderTransportOptions['resolveCredential']
  private readonly resolveMachineId: NonNullable<QoderTransportOptions['resolveMachineId']>
  private readonly outerProviders?: readonly string[]
  private readonly includeEnterpriseByok?: boolean
  private readonly region: QoderRegion
  private readonly requestCompression: boolean
  private readonly requestCompressionMinChars: number
  private readonly requestCompressionLevel: number
  private readonly modelTransport: QoderModelTransport
  private readonly endpointDiscovery?: QoderInferenceEndpointDiscovery
  private readonly runInferenceEndpoints: QoderRunInferenceEndpointPins
  private readonly resolvePat: () => Promise<string>
  private readonly fetchImpl: typeof fetch
  private readonly logger?: QoderLogger
  private readonly streamIdleTimeoutMs: number
  private readonly responseHeaderTimeoutMs: number
  private readonly metadataTimeoutMs?: number
  private readonly auth: QoderAuthManager
  private readonly usage: QoderUsageReader
  private readonly modelFlights = new SingleFlight<readonly QoderCatalogModel[]>()
  private readonly attachments?: Pick<AttachmentStore, 'imageLimits' | 'readImageRequest'>
  private readonly imageUploader: QoderImageUploader
  private readonly credentialLeases = new WeakMap<CosyCredentials, QoderCredentialLease>()
  private readonly preserveThinking?: boolean
  private readonly replaceSystemPrompt?: boolean
  private readonly modelQueueMaxWaitMs?: number
  private readonly onQueueUpdate: QoderTransportOptions['onQueueUpdate']
  private readonly onModelRefusal: QoderTransportOptions['onModelRefusal']
  private readonly captureQueueLeaseOwner: QoderTransportOptions['captureQueueLeaseOwner']
  private readonly consumePostCompact: QoderTransportOptions['consumePostCompact']

  constructor(options: QoderTransportOptions) {
    this.modelQueueMaxWaitMs = options.modelQueueMaxWaitMs
    this.onQueueUpdate = options.onQueueUpdate
    this.onModelRefusal = options.onModelRefusal
    this.captureQueueLeaseOwner = options.captureQueueLeaseOwner
    this.consumePostCompact = options.consumePostCompact
    this.region = options.region
    this.requestCompression = options.requestCompression ?? defaultRequestCompression
    this.requestCompressionMinChars = options.requestCompressionMinChars ?? defaultRequestCompressionMinChars
    this.requestCompressionLevel = options.requestCompressionLevel ?? defaultRequestCompressionLevel
    this.modelTransport = options.modelTransport ?? 'legacy'
    this.resolvePat = options.resolvePat
    this.resolveCredential = options.resolveCredential
    this.resolveMachineId = options.resolveMachineId ?? (() => getMachineId(qoderMachineIdPaths(this.region)))
    this.outerProviders = options.outerProviders?.slice()
    this.includeEnterpriseByok = options.includeEnterpriseByok
    const fetchImpl = options.fetch ?? globalThis.fetch
    const fetchViaFallbackIp = options.fetchViaFallbackIp ?? fetchQoderViaFallbackIp
    this.logger = options.logger
    this.runInferenceEndpoints = options.runInferenceEndpoints ?? new WeakMap<QoderHostRun, QoderDiscoveredEndpoint | null>()
    const discoveryEnabled = options.endpointDiscovery === true
      || (options.endpointDiscovery !== false && options.enableGlobalLegacyEndpointDiscovery === true)
    if (discoveryEnabled) {
      this.endpointDiscovery = new QoderInferenceEndpointDiscovery(fetchImpl, {
        region: this.region,
        logger: this.logger,
        fetchViaFallbackIp,
      })
    }
    const discovery = this.endpointDiscovery
    this.fetchImpl = discovery ? (input, init) => {
      // Only topology-routed requests carry both the advertised region and redirect guard.
      if (init?.redirect === 'error' && (typeof input === 'string' || input instanceof URL)) {
        const regionHeader = new Headers(init.headers).get('X-Qoder-Region')
        if (regionHeader) {
          const url = new URL(input)
          const ip = discovery.fallbackIpFor(url.origin, regionHeader)
          if (ip) return fetchViaFallbackIp(url, init, ip)
        }
      }
      return fetchImpl(input, init)
    } : fetchImpl
    const resolveOpenApiRoute = (): QoderEndpointRoute | undefined => this.endpointDiscovery?.resolveRoute('openapi')
    const resolveCenterRoute = (): QoderEndpointRoute | undefined => this.endpointDiscovery?.resolveRoute('center')
    this.authorization = new QoderBrowserAuthorization({ ...options, fetch: this.fetchImpl, resolveOpenApiRoute })
    this.logger?.debug?.('[Qoder Transport] Request compression configuration', {
      implementation: 'zstd-v1', node: process.version,
      requestCompression: this.requestCompression,
      requestCompressionMinChars: this.requestCompressionMinChars,
      requestCompressionLevel: this.requestCompressionLevel,
    })
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? defaultStreamIdleTimeoutMs
    this.responseHeaderTimeoutMs = options.responseHeaderTimeoutMs ?? defaultResponseHeaderTimeoutMs
    this.metadataTimeoutMs = options.metadataTimeoutMs
    this.attachments = options.attachments
    this.preserveThinking = options.preserveThinking
    this.replaceSystemPrompt = options.replaceSystemPrompt
    this.auth = new QoderAuthManager({
      fetch: this.fetchImpl,
      logger: this.logger,
      region: this.region,
      resolveMachineId: this.resolveMachineId,
      resolveMachineIdentity: options.resolveMachineIdentity,
      resolveMachineToken: options.resolveMachineToken,
      resolveOpenApiRoute,
    })
    this.usage = new QoderUsageReader({
      authService: this.auth,
      fetch: this.fetchImpl,
      logger: this.logger,
      region: this.region,
      timeoutMs: this.metadataTimeoutMs,
      resolveOpenApiRoute,
    })
    this.imageUploader = new QoderImageUploader({
      fetch: this.fetchImpl,
      logger: this.logger,
      region: this.region,
      resolveCenterRoute,
      ...options.imageUploadTimeoutMs === undefined ? {} : { timeoutMs: options.imageUploadTimeoutMs },
      ...options.imageUrlCacheTtlMs === undefined ? {} : { cacheTtlMs: options.imageUrlCacheTtlMs },
      refreshCredentials: async (rejected, signal) => {
        const lease = rejected && this.credentialLeases.get(rejected)
        if (!lease) throw aborted('Qoder image credentials are no longer available.')
        return lease.resolve(signal, rejected.authToken)
      },
    })
  }

  warmupEndpoints(): Promise<void> {
    return this.endpointDiscovery?.warmup() ?? Promise.resolve()
  }

  private resolveInferenceRoute(hostRun?: QoderHostRun): QoderEndpointRoute | undefined {
    const discovery = this.endpointDiscovery
    if (!discovery) return undefined
    let endpoint: QoderDiscoveredEndpoint | undefined
    if (hostRun !== undefined && this.runInferenceEndpoints.has(hostRun)) {
      endpoint = this.runInferenceEndpoints.get(hostRun) ?? undefined
    } else {
      endpoint = discovery.peek('inference')
      if (hostRun !== undefined) {
        this.runInferenceEndpoints.set(hostRun, endpoint ?? null)
      }
    }
    return {
      endpoint,
      rejectRedirects: true,
      ...endpoint === undefined ? {} : {
        onNetworkFailure: () => {
          discovery.reportFailure('inference', endpoint)
        },
      },
    }
  }

  stream(options: GenerateOptions, model?: QoderCatalogModel): AsyncIterable<StreamChunk> {
    return this.generate(options, model)
  }

  async discoverModels(signal?: AbortSignal): Promise<readonly QoderCatalogModel[]> {
    const lease = await this.lease(signal)
    const key = lease.key
    return this.modelFlights.run(
      key,
      signal,
      async (sharedSignal) => {
        const credentials = await lease.resolve(sharedSignal)
        const read = (resolved: CosyCredentials) => retryMetadataRead(sharedSignal, () => fetchQoderModels(resolved, {
          fetch: this.fetchImpl,
          signal: sharedSignal,
          logger: this.logger,
          region: this.region,
          timeoutMs: this.metadataTimeoutMs,
          outerProviders: this.outerProviders,
          includeEnterpriseByok: this.includeEnterpriseByok,
          endpointRoute: this.resolveInferenceRoute(),
        }))
        try { return await read(credentials) } catch (error) {
          if (!(error instanceof QoderLlmError) || error.code !== 'AUTH') throw error
          return read(await lease.resolve(sharedSignal, credentials.authToken))
        }
      },
      () => aborted('Qoder model discovery was aborted.'),
    )
  }

  async readAccount(options?: { force?: boolean; signal?: AbortSignal }): Promise<QoderAccountInfo> {
    const lease = await this.lease(options?.signal)
    return this.usage.readWithCredentials(lease.key, signal => lease.resolve(signal), {
      ...options,
      refresh: (rejected, signal) => lease.resolve(signal, rejected.authToken),
    })
  }

  async searchWeb(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const lease = await this.lease(signal)
    const client = new QoderSearchClient({ fetch: this.fetchImpl, logger: this.logger, region: this.region,
      resolveCenterRoute: () => this.endpointDiscovery?.resolveRoute('center'),
      resolveCredentials: async nextSignal => {
        return lease.resolve(nextSignal)
      },
      refreshCredentials: (rejected, nextSignal) => lease.resolve(nextSignal, rejected.authToken),
    })
    return client.search(request, signal)
  }

  async searchImages(request: QoderImageSearchRequest, signal?: AbortSignal): Promise<QoderImageSearchResult> {
    validateImageSearch(request)
    let lease: QoderCredentialLease | undefined
    return searchImages(request, { fetch: this.fetchImpl, region: this.region, logger: this.logger,
      endpointRoute: this.resolveInferenceRoute(),
      resolveCredentials: async nextSignal => { lease = await this.lease(nextSignal); return lease.resolve(nextSignal) },
      refreshCredentials: (rejected, nextSignal) => lease!.resolve(nextSignal, rejected.authToken),
    }, signal)
  }

  async generateImage(request: QoderImageGenerationRequest, signal?: AbortSignal): Promise<QoderImageGenerationResult> {
    validateImageGeneration(request)
    const hostRun = request.hostRun ?? (request.sessionId === undefined ? undefined : this.captureQueueLeaseOwner?.(request.sessionId)?.run)
    return generateImage({ ...request, hostRun }, await this.imageToolDependencies(signal, hostRun), signal)
  }

  async submitVideo(request: QoderVideoSubmitRequest, signal?: AbortSignal): Promise<QoderVideoSubmitResult> {
    validateVideoGeneration(request)
    const hostRun = request.hostRun ?? (request.sessionId === undefined ? undefined : this.captureQueueLeaseOwner?.(request.sessionId)?.run)
    return submitVideo({ ...request, hostRun }, await this.videoToolDependencies(signal, hostRun), signal)
  }

  async getVideoTask(taskId: string, signal?: AbortSignal, sessionId?: string): Promise<QoderVideoTaskInfo> {
    const validTaskId = validateVideoTaskId(taskId)
    return getVideoTask(validTaskId, await this.videoToolDependencies(signal), signal, sessionId)
  }

  async downloadVideo(videoUrl: string, signal?: AbortSignal): Promise<QoderVideoDownloadResult> {
    return downloadVideo(videoUrl, {
      fetch: this.fetchImpl,
      region: this.region,
      logger: this.logger,
      resolveCredentials: async () => { throw aborted('Video downloads do not use Qoder credentials.') },
    }, signal)
  }

  private async videoToolDependencies(signal?: AbortSignal, hostRun?: QoderHostRun): Promise<VideoToolDependencies> {
    const lease = await this.lease(signal)
    const endpointRoute = this.resolveInferenceRoute(hostRun)
    const rememberLease = async (nextSignal?: AbortSignal, rejectedToken?: string) => {
      const credentials = await lease.resolve(nextSignal, rejectedToken)
      this.credentialLeases.set(credentials, lease)
      return credentials
    }
    return {
      fetch: this.fetchImpl,
      region: this.region,
      logger: this.logger,
      endpointRoute,
      resolveCredentials: nextSignal => rememberLease(nextSignal),
      refreshCredentials: (rejected, nextSignal) => rememberLease(nextSignal, rejected.authToken),
      publishInputImage: (data, mediaType, credentials, nextSignal) => this.imageUploader.resolveImageUrl({
        attachment: { attachmentId: 'video-ref' as never, mediaType: mediaType as never, bytes: data.byteLength, width: 0, height: 0 },
        variantId: '' as never,
        data,
        mediaType: mediaType as RequestImageAttachment['mediaType'],
        bytes: data.byteLength,
        width: 0,
        height: 0,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: mediaType === 'image/png' || mediaType === 'image/webp' || mediaType === 'image/gif',
      }, credentials, nextSignal),
      assertDispatchAllowed: hostRun?.assertDispatchAllowed,
      onBusinessRequest: request => retainQoderBusiness(hostRun, request, {
        fetch: this.fetchImpl, region: this.region, logger: this.logger, inferenceRoute: endpointRoute,
        resolveCredentials: (nextSignal, rejectedToken) => lease.resolve(nextSignal, rejectedToken),
      }),
    }
  }

  private async imageToolDependencies(signal?: AbortSignal, hostRun?: QoderHostRun): Promise<ImageToolDependencies> {
    const lease = await this.lease(signal)
    const endpointRoute = this.resolveInferenceRoute(hostRun)
    return { fetch: this.fetchImpl, region: this.region, logger: this.logger, endpointRoute,
      resolveCredentials: nextSignal => lease.resolve(nextSignal),
      refreshCredentials: (rejected, nextSignal) => lease.resolve(nextSignal, rejected.authToken),
      assertDispatchAllowed: hostRun?.assertDispatchAllowed,
      onBusinessRequest: request => retainQoderBusiness(hostRun, request, {
        fetch: this.fetchImpl, region: this.region, logger: this.logger, inferenceRoute: endpointRoute,
        resolveCredentials: (nextSignal, rejectedToken) => lease.resolve(nextSignal, rejectedToken),
      }),
    }
  }

  private async requirePat(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw aborted('Qoder request was aborted.')
    const pat = (await this.resolvePat()).trim()
    if (!pat) {
      throw new QoderLlmError(
        'Qoder Personal Access Token is missing. Configure Qoder in the Qoder settings page.',
        'MISSING_CREDENTIAL',
      )
    }
    if (signal?.aborted) throw aborted('Qoder request was aborted.')
    return pat
  }

  private async lease(signal?: AbortSignal): Promise<QoderCredentialLease> {
    if (signal?.aborted) throw aborted('Qoder request was aborted.')
    const managed = await this.resolveCredential?.(signal)
    if (managed) return { key: managed.key, resolve: async (nextSignal, rejectedToken) => {
      const credentials = await managed.resolve(nextSignal, rejectedToken)
      if (credentials.machineID) return credentials
      const machineID = await this.resolveMachineId() || await getMachineId(qoderMachineIdPaths(this.region))
      if (nextSignal?.aborted) throw aborted('Qoder request was aborted.')
      return { ...credentials, machineID }
    } }
    const pat = await this.requirePat(signal)
    return { key: opaqueCredentialKey(pat), resolve: async (nextSignal, rejectedToken) => {
      const current = await this.auth.getCredentials(pat, nextSignal)
      const credentials = rejectedToken !== undefined && current.authToken === rejectedToken
        ? await this.auth.refreshCredentials(pat, current, nextSignal)
        : current
      if (credentials.machineID) return credentials
      const machineID = await getMachineId(qoderMachineIdPaths(this.region))
      if (nextSignal?.aborted) throw aborted('Qoder request was aborted.')
      return { ...credentials, machineID }
    } }
  }

  private async * generate(
    options: GenerateOptions,
    model?: QoderCatalogModel,
  ): AsyncGenerator<StreamChunk> {
    if (options.signal?.aborted) throw aborted('Request was aborted prior to generation.')
    const queueOwner = options.sessionId === undefined ? undefined : this.captureQueueLeaseOwner?.(String(options.sessionId))

    // Phase 1: static validation finishes before credential resolution or any
    // provider I/O, so an unusable request never consumes a subscription.
    validateQoderRequestShape(options, model, this.attachments)
    // Phase 2: credentials, which the center image exchange must be able to sign with.
    const lease = await this.lease(options.signal)
    const credentials = await lease.resolve(options.signal)
    this.credentialLeases.set(credentials, lease)
    // Phase 3: read attachments, publish images, and assemble wire messages.
    const messages = await translateQoderMessages(options, this.attachments, {
      uploader: this.imageUploader,
      credentials,
      preserveThinking: this.preserveThinking,
      replaceSystemPrompt: this.replaceSystemPrompt,
      onImagesTrimmed: counts => this.logger?.debug?.('[Qoder Stream] Trimmed request history images', counts),
    })
    // Image publication may have refreshed a rejected job token.
    const chatCredentials = await lease.resolve(options.signal)
    if (options.signal?.aborted) throw aborted('Request was aborted prior to generation.')
    const sessionId = options.purpose === undefined && options.sessionId !== undefined
      ? String(options.sessionId)
      : undefined
    const consumePostCompact = this.consumePostCompact
    let reselectResolved = false
    let reselectValue: 'post_compact' | undefined
    const reselectModelPool = sessionId !== undefined && consumePostCompact !== undefined
      ? (): 'post_compact' | undefined => {
          if (!reselectResolved) {
            reselectResolved = true
            reselectValue = consumePostCompact(sessionId) ? 'post_compact' : undefined
          }
          return reselectValue
        }
      : undefined
    const inferenceRoute = this.resolveInferenceRoute(queueOwner?.run)
    const stream = this.modelTransport === 'legacy' ? streamQoderChat : streamModelServerChat
    yield* stream(options, model, chatCredentials, messages, {
      fetch: this.fetchImpl,
      logger: this.logger,
      region: this.region,
      inferenceRoute,
      reselectModelPool,
      requestCompression: this.requestCompression,
      requestCompressionMinChars: this.requestCompressionMinChars,
      requestCompressionLevel: this.requestCompressionLevel,
      responseHeaderTimeoutMs: this.responseHeaderTimeoutMs,
      streamIdleTimeoutMs: this.streamIdleTimeoutMs,
      modelQueueMaxWaitMs: this.modelQueueMaxWaitMs,
      onQueueUpdate: this.onQueueUpdate,
      onRefusal: () => {
        if (options.purpose !== undefined || options.sessionId === undefined || options.signal?.aborted) return
        try { this.onModelRefusal?.(String(options.sessionId), queueOwner?.run) }
        catch { this.logger?.warn?.('[Qoder Stream] Could not publish model refusal') }
      },
      hostRun: queueOwner?.run,
      onBusinessRequest: options.purpose === undefined ? request => retainQoderBusiness(queueOwner?.run, request, {
        fetch: this.fetchImpl, region: this.region, logger: this.logger, inferenceRoute,
        resolveCredentials: (signal, rejectedToken) => lease.resolve(signal, rejectedToken),
      }) : undefined,
      onQueueLease: queueOwner?.retain,
      resolveCredentials: async (refresh, signal) => {
        const current = await lease.resolve(signal)
        return refresh ? lease.resolve(signal, current.authToken) : current
      },
      refreshCredentials: async (rejected, signal) => {
        return lease.resolve(signal, rejected.authToken)
      },
    })
  }
}
