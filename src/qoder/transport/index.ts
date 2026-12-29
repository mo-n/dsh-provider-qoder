/** The only external seam for communication with Qoder. */

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { QoderImageSearchRequest, QoderImageSearchResult, QoderImageGenerationRequest, QoderImageGenerationResult } from '../images.ts'
import type { QoderVideoDownloadResult, QoderVideoSubmitRequest, QoderVideoSubmitResult, QoderVideoTaskInfo } from '../videos.ts'
import type { QoderAccountInfo } from '../account.ts'
import type { QoderCatalogModel } from '../catalog.ts'
import type { QoderRegion } from '../region.ts'
import { DefaultQoderTransport, defaultStreamIdleTimeoutMs } from './default-transport.ts'
import { defaultResponseHeaderTimeoutMs } from './request.ts'
import type { QoderQueueOwner, QoderQueueUpdate } from '../queue.ts'
import type { QoderHostRun } from '../turn.ts'
import type { QoderDiscoveredEndpoint } from './endpoint-discovery.ts'
import type { QoderFallbackIpFetch } from './fallback-ip-fetch.ts'
import type { QoderMachineIdentityResolvers } from './wire/credentials.ts'
import type { QoderLogger } from './logging.ts'
import type { QoderAuthorizationTransport, QoderCredentialLease } from '../authorization.ts'

import type { WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web'

export { defaultResponseHeaderTimeoutMs, defaultStreamIdleTimeoutMs }
export { defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel } from './request-compression.ts'
export { readQoderUmidCache, type QoderMachineIdentity } from './umid-cache.ts'
export type QoderRunInferenceEndpointPins = WeakMap<QoderHostRun, QoderDiscoveredEndpoint | null>

export interface QoderTransport {
  /** Optional on third-party test transports; always present on the default transport. */
  authorization?: QoderAuthorizationTransport
  warmupEndpoints?(): Promise<void>
  stream(options: GenerateOptions, model?: QoderCatalogModel): AsyncIterable<StreamChunk>
  discoverModels(signal?: AbortSignal): Promise<readonly QoderCatalogModel[]>
  readAccount(options?: { force?: boolean; signal?: AbortSignal }): Promise<QoderAccountInfo>
  searchImages?(request: QoderImageSearchRequest, signal?: AbortSignal): Promise<QoderImageSearchResult>
  generateImage?(request: QoderImageGenerationRequest, signal?: AbortSignal): Promise<QoderImageGenerationResult>
  submitVideo?(request: QoderVideoSubmitRequest, signal?: AbortSignal): Promise<QoderVideoSubmitResult>
  getVideoTask?(taskId: string, signal?: AbortSignal, sessionId?: string): Promise<QoderVideoTaskInfo>
  downloadVideo?(videoUrl: string, signal?: AbortSignal): Promise<QoderVideoDownloadResult>
  searchWeb(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

export interface QoderTransportOptions extends QoderMachineIdentityResolvers {
  region: QoderRegion
  modelQueueMaxWaitMs?: number
  onQueueUpdate?: (update: QoderQueueUpdate) => void
  onModelRefusal?: (sessionId: string, run?: QoderHostRun) => void
  /** Capture the current host run before I/O; reject late leases after its boundary closes. */
  captureQueueLeaseOwner?: (sessionId: string) => QoderQueueOwner | undefined
  /** Reject dispatch after provider unload starts, independent of any captured host turn. */
  assertDispatchAllowed?: () => void
  /** Consume a one-shot post-compaction marker so the next main inference reselects a model pool. */
  consumePostCompact?: (sessionId: string) => boolean

  requestCompression?: boolean
  requestCompressionMinChars?: number
  requestCompressionLevel?: number
  /** Enable public endpoint topology discovery (Global & China). */
  endpointDiscovery?: boolean
  /** Legacy validation alias retained for compatibility. */
  enableGlobalLegacyEndpointDiscovery?: boolean
  /** Shared run-scoped inference endpoint pin table preserved across non-routing transport swaps. */
  runInferenceEndpoints?: QoderRunInferenceEndpointPins
  resolvePat: () => Promise<string>
  /** Resolve an instance-managed browser authorization; undefined retains legacy PAT behavior. */
  resolveCredential?: (signal?: AbortSignal) => Promise<QoderCredentialLease | undefined>
  fetch?: typeof fetch
  fetchViaFallbackIp?: QoderFallbackIpFetch
  logger?: QoderLogger
  streamIdleTimeoutMs?: number
  responseHeaderTimeoutMs?: number
  metadataTimeoutMs?: number
  resolveMachineId?: () => string | Promise<string>
  outerProviders?: readonly string[]
  includeEnterpriseByok?: boolean
  attachments?: Pick<AttachmentStore, 'imageLimits' | 'readImageRequest'>
  /** Deadline for one center image publication attempt. */
  imageUploadTimeoutMs?: number
  /** Lifetime of a remembered center image URL. */
  imageUrlCacheTtlMs?: number
  /** Whether prior assistant reasoning content is preserved across turns. */
  preserveThinking?: boolean
  replaceSystemPrompt?: boolean
}

export function createQoderTransport(options: QoderTransportOptions): QoderTransport {
  return new DefaultQoderTransport(options)
}

export { QoderSearchClient } from './search.ts'
export type { QoderSearchClientOptions } from './search.ts'

