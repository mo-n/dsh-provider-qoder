/** Qoder transport endpoints for Global and China service regions. */

import type { QoderRegion } from '../region.ts'

export type { QoderRegion } from '../region.ts'

export interface QoderRegionEndpoints {
  baseUrl: string
  openApiUrl: string
  /** Center service that owns durable image objects for multimodal input. */
  centerUrl: string
}

export const qoderRegionEndpoints: Record<QoderRegion, QoderRegionEndpoints> = {
  global: {
    baseUrl: 'https://api3.qoder.sh/',
    openApiUrl: 'https://openapi.qoder.sh',
    centerUrl: 'https://center.qoder.sh',
  },
  china: {
    baseUrl: 'https://gateway.qoder.com.cn/',
    openApiUrl: 'https://openapi.qoder.com.cn',
    centerUrl: 'https://gateway.qoder.com.cn',
  },
}

/** Signed path of the center image upload route; it never carries an `/algo` prefix. */
export const qoderImageUploadPath = '/api/v2/image/upload'

export function resolveQoderEndpoints(region: QoderRegion = 'global'): QoderRegionEndpoints {
  return qoderRegionEndpoints[region] ?? qoderRegionEndpoints.global
}

function originRoot(fallback: string, origin?: string): string {
  return (origin ?? fallback).replace(/\/+$/u, '')
}

export function getQoderChatUrl(region: QoderRegion = 'global', origin?: string): string {
  const { baseUrl } = resolveQoderEndpoints(region)
  return new URL('/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1',
    origin ?? baseUrl).href
}

export function getQoderPublicEndpointsUrl(region: QoderRegion = 'global'): string {
  const { centerUrl } = resolveQoderEndpoints(region)
  return new URL('/jarv/api/v1/endpoints/public/encoded', centerUrl).href
}

export function getQoderInferencePingUrl(origin: string): string {
  return new URL('/algo/api/v1/ping', origin).href
}

export function getQoderQueueStatusUrl(
  region: QoderRegion,
  params: {
    requestSetId: string
    modelKey: string
    queueType?: string
  },
  origin?: string,
): string {
  const query = new URLSearchParams({ requestSetId: params.requestSetId, modelKey: params.modelKey })
  if (params.queueType) query.set('queueType', params.queueType)
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/ask/queue/status?${query}`
}

export function getQoderQueueFinishUrl(region: QoderRegion, origin?: string): string {
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/ask/finish?Encode=1`
}

export function getQoderBusinessFinishUrl(region: QoderRegion, origin?: string): string {
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/business/finish?Encode=1`
}

/**  model-server HTTP endpoint. */
export function getQoderModelServerUrl(region: QoderRegion = 'global'): string {
  const host = region === 'china' ? 'gateway.qoder.com.cn' : 'api2-v2.qoder.sh'
  return `https://${host}/model/v1/chat/completions`
}

export function getQoderModelListUrl(
  region: QoderRegion = 'global',
  options?: { outerProviders?: readonly string[]; origin?: string },
): string {
  const { baseUrl } = resolveQoderEndpoints(region)
  const providers = (options?.outerProviders ?? [])
    .map(provider => provider.trim())
    .filter(provider => provider.length > 0)
  const base = `${originRoot(baseUrl, options?.origin)}/algo/api/v2/model/list?Encode=1`
  return providers.length > 0 ? `${base}&outerProviders=${encodeURIComponent(providers.join(','))}` : base
}

export function getQoderImageUploadUrl(region: QoderRegion = 'global', requestId?: string, origin?: string): string {
  const { centerUrl } = resolveQoderEndpoints(region)
  // qodercli's WASM prepareRequest adds /algo to the HTTP URL, but not the signature path.
  const base = `${originRoot(centerUrl, origin)}/algo${qoderImageUploadPath}`
  return requestId === undefined ? base : `${base}?request_id=${encodeURIComponent(requestId)}`
}

export function getQoderImageToolUrl(
  region: QoderRegion,
  kind: 'imageSearch' | 'generateImage',
  origin?: string,
): string {
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/pro/${kind}?Encode=1`
}

export function getQoderVideoSubmitUrl(
  region: QoderRegion = 'global',
  origin?: string,
): string {
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/pro/videos?Encode=1`
}

export function getQoderVideoStatusUrl(
  region: QoderRegion,
  taskId: string,
  origin?: string,
): string {
  return `${originRoot(resolveQoderEndpoints(region).baseUrl, origin)}/algo/api/v2/service/pro/videos/${encodeURIComponent(taskId)}`
}

export function getQoderExchangeUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v1/jobToken/exchange`
}

export function getQoderUserInfoUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v1/userinfo`
}

export function getQoderOrganizationTagsUrl(region: QoderRegion, organizationId: string, origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v1/organizations/${encodeURIComponent(organizationId)}/tags`
}

export function getQoderDevicePollUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v1/deviceToken/poll`
}

export function getQoderDeviceRefreshUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v1/deviceToken/refresh`
}

export function getQoderUsageUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v2/quota/usage`
}

export function getQoderUserPlanUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v2/user/plan`
}

export function getQoderUserStatusUrl(region: QoderRegion = 'global', origin?: string): string {
  const { openApiUrl } = resolveQoderEndpoints(region)
  return `${originRoot(openApiUrl, origin)}/api/v3/user/status`
}

/** Path of the center web search route. */
export const qoderWebSearchPath = '/api/v1/webSearch/oneSearch'

export function getQoderWebSearchUrl(region: QoderRegion = 'global', origin?: string): string {
  const { centerUrl } = resolveQoderEndpoints(region)
  return `${originRoot(centerUrl, origin)}/algo${qoderWebSearchPath}?Encode=1`
}

