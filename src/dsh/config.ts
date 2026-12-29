/** DSH configuration schema and region-scoped model catalog selection. */

import { defaultModelQueueMaxWaitMs } from '../qoder/queue.ts'
import z from '@deepseek-ai/schemastery'
import { defaultModels, type QoderCatalogModel } from '../qoder/catalog.ts'
import type { QoderRegion } from '../qoder/region.ts'
import { defaultResponseHeaderTimeoutMs, defaultStreamIdleTimeoutMs, defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel, type QoderModelTransport } from '../qoder/transport/index.ts'
import { QODER_SETTING_DEFAULTS, type QoderClientSettings, type QoderWebSearchMode } from './settings-contract.ts'

export interface QoderModelsByRegion {
  global?: QoderCatalogModel[]
  china?: QoderCatalogModel[]
}

export type { QoderModelTransport, QoderWebSearchMode }

export interface Config extends QoderClientSettings {
  modelQueueMaxWaitMs?: number
  modelsByRegion?: QoderModelsByRegion
  streamIdleTimeoutMs?: number
  responseHeaderTimeoutMs?: number
  preserveThinking?: boolean
  replaceSystemPrompt?: boolean
  requestCompression?: boolean
  requestCompressionMinChars?: number
  requestCompressionLevel?: number
  modelTransport?: QoderModelTransport
  endpointDiscovery?: boolean
  includeEnterpriseByok?: boolean
}

const catalogModel = z.object({
  id: z.string().required(),
  name: z.string().required(),
  description: z.string(),
  enabled: z.boolean(),
  missingFromCatalog: z.boolean(),
  contextWindow: z.number().step(1).min(1),
  maxContextWindow: z.number().step(1).min(1),
  contextTier: z.string(),
  maxTokens: z.number().step(1).min(1),
  source: z.string(),
  isReasoning: z.boolean(),
  supportsEffort: z.boolean(),
  reasoningEfforts: z.array(z.object({
    id: z.string().required(),
    name: z.string().required(),
    description: z.string(),
  })),
  defaultReasoningEffort: z.string(),
  priceFactor: z.number().min(0),
  originalPriceFactor: z.number().min(0),
  isFree: z.boolean(),
  supportsImages: z.boolean(),
  contextOptions: z.dict(z.object({
    tokenCount: z.number().step(1).min(1),
    isDefault: z.boolean(),
  })),
}) as z<QoderCatalogModel>

const modelsByRegionSchema = z.dict(z.array(catalogModel)) as z<QoderModelsByRegion>

export const Config: z<Config> = z.object({
  modelQueueMaxWaitMs: z.number().step(1).min(1).max(2_147_483_647).default(defaultModelQueueMaxWaitMs)
    .description('Maximum cumulative model queue wait in milliseconds; changes apply to new calls'),
  region: z.union(['global', 'china'] as const).default(QODER_SETTING_DEFAULTS.region),
  modelsByRegion: modelsByRegionSchema.default({}),
  streamIdleTimeoutMs: z.number().step(1).min(1).default(defaultStreamIdleTimeoutMs),
  responseHeaderTimeoutMs: z.number().step(1).min(1).default(defaultResponseHeaderTimeoutMs),
  preserveThinking: z.boolean().default(true),
  replaceSystemPrompt: z.boolean().default(true),
  webSearchMode: z.union(['auto', 'always', 'disabled'] as const).default(QODER_SETTING_DEFAULTS.webSearchMode),
  imageSearchEnabled: z.boolean().default(QODER_SETTING_DEFAULTS.imageSearchEnabled),
  imageGenEnabled: z.boolean().default(QODER_SETTING_DEFAULTS.imageGenEnabled),
  videoGenEnabled: z.boolean().default(QODER_SETTING_DEFAULTS.videoGenEnabled),
  showModelRates: z.boolean().default(QODER_SETTING_DEFAULTS.showModelRates)
    .description('Display billing rates and promotion tags in model options; false hides them'),
  showContextSelect: z.boolean().default(QODER_SETTING_DEFAULTS.showContextSelect)
    .description('Display the context tier selector next to the chat input; false hides it'),
  requestCompression: z.boolean().default(defaultRequestCompression),
  requestCompressionMinChars: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(defaultRequestCompressionMinChars),
  requestCompressionLevel: z.number().step(1).min(1).max(22).default(defaultRequestCompressionLevel),
  modelTransport: z.union(['http', 'legacy'] as const).default('legacy'),
  endpointDiscovery: z.boolean().default(true)
    .description('Discover and health-probe Qoder public service endpoints without blocking requests'),
  includeEnterpriseByok: z.boolean().default(false)
    .description('Include enterprise BYOK (byok_enterprise) models from the Qoder model catalog'),
})

// DSH profile configuration is live; direct apply calls can also pass plain config.
export type PluginConfig = Config
export const PluginConfig = typeof Config.volatile === 'function' ? Config.volatile() : Config
export type LiveConfig = ReturnType<typeof PluginConfig>

export function readConfig(value: Config | LiveConfig): Config {
  return 'get' in value ? Config(structuredClone(value.get()) as Config | undefined) : value
}

export function resolveModels(models: readonly QoderCatalogModel[] | undefined): QoderCatalogModel[] {
  const resolved = models ?? defaultModels
  const seen = new Set<string>()
  return resolved.map((model) => {
    if (!model.id || !model.name) throw new Error('provider-qoder: model id and name must be non-empty')
    if (seen.has(model.id)) throw new Error(`provider-qoder: duplicate model id "${model.id}"`)
    seen.add(model.id)
    return { ...model }
  })
}

export function modelsFor(config: Config, region: QoderRegion): QoderCatalogModel[] {
  return resolveModels(config.modelsByRegion?.[region])
}
