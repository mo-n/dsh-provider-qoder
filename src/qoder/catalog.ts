/** Browser-safe Qoder model catalog types and built-in fallback entries. */

export interface QoderCatalogModel {
  id: string
  name: string
  description?: string
  /** Absent means enabled, including for catalogs saved before enablement was persisted. */
  enabled?: boolean
  missingFromCatalog?: boolean
  /** Effective DSH input budget, which may be smaller than the provider default tier. */
  contextWindow?: number
  /** Largest known capacity, independent of the effective input budget. */
  maxContextWindow?: number
  /**
   * Provider-owned key of the context tier the subscriber selected. Absent means
   * the provider default tier decides the effective input budget.
   */
  contextTier?: string
  maxTokens?: number
  source?: string
  isReasoning?: boolean
  supportsEffort?: boolean
  reasoningEfforts?: Array<{
    id: string
    name: string
    description?: string
  }>
  defaultReasoningEffort?: string
  priceFactor?: number
  originalPriceFactor?: number
  isFree?: boolean
  contextOptions?: Record<string, { tokenCount?: number; isDefault?: boolean }>
  supportsImages?: boolean
}

export interface QoderCatalogChange {
  id: string
  enabled?: boolean
  tierKey?: string
  remove?: true
}

/** Apply the final choices for a model. Undefined means the change is no longer valid. */
export function applyQoderCatalogChange(
  model: QoderCatalogModel,
  change: QoderCatalogChange,
): QoderCatalogModel | null | undefined {
  const enabled = change.enabled ?? (model.enabled !== false)
  if (change.remove) return model.missingFromCatalog && !enabled ? null : undefined
  let updated = enabled === (model.enabled !== false) ? model : { ...model, enabled }
  if (change.tierKey !== undefined) {
    const tokenCount = model.contextOptions?.[change.tierKey]?.tokenCount
    if (typeof tokenCount !== 'number' || !Number.isFinite(tokenCount) || tokenCount <= 0) return undefined
    updated = { ...updated, contextTier: change.tierKey, contextWindow: tokenCount }
  }
  return updated
}

interface QoderModelEntry {
  key?: unknown
  enable?: unknown
  display_name?: unknown
  max_input_tokens?: unknown
  max_output_tokens?: unknown
  context_config?: unknown
  is_reasoning?: unknown
  thinking_config?: unknown
  source?: unknown
  price_factor?: unknown
  priceFactor?: unknown
  original_price_factor?: unknown
  originPriceFactor?: unknown
  is_free?: unknown
  isFree?: unknown
  tags?: unknown
  promotion?: unknown
  is_vl?: unknown
}

const discoveredMetadataKeys = [
  'description',
  'source',
  'isReasoning',
  'supportsEffort',
  'reasoningEfforts',
  'defaultReasoningEffort',
  'priceFactor',
  'originalPriceFactor',
  'isFree',
  'contextOptions',
  'maxContextWindow',
  'supportsImages',
] as const satisfies readonly (keyof QoderCatalogModel)[]

const reasoningEffortOrder = new Map([
  ['low', 0],
  ['medium', 1],
  ['high', 2],
  ['xhigh', 3],
  ['max', 4],
])

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function contextOptionsOf(value: unknown): QoderCatalogModel['contextOptions'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const options: NonNullable<QoderCatalogModel['contextOptions']> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as { token_count?: unknown; is_default?: unknown }
    const tokenCount = positiveNumber(entry.token_count)
    const isDefault = typeof entry.is_default === 'boolean' ? entry.is_default : undefined
    if (tokenCount === undefined) continue
    options[key] = {
      tokenCount,
      ...isDefault !== undefined ? { isDefault } : {},
    }
  }
  if (Object.keys(options).length === 0) return undefined
  return options
}

function reasoningEffortsOf(value: unknown): {
  efforts?: NonNullable<QoderCatalogModel['reasoningEfforts']>
  defaultEffort?: string
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const enabled = (value as { enabled?: unknown }).enabled
  if (typeof enabled !== 'object' || enabled === null || Array.isArray(enabled)) return {}
  const rawEfforts = (enabled as { efforts?: unknown }).efforts
  if (typeof rawEfforts !== 'object' || rawEfforts === null || Array.isArray(rawEfforts)) return {}
  const efforts: NonNullable<QoderCatalogModel['reasoningEfforts']> = []
  let defaultEffort: string | undefined
  for (const [id, raw] of Object.entries(rawEfforts)) {
    if (!id.trim() || typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as { description?: unknown; is_default?: unknown }
    efforts.push({
      id,
      name: id,
      ...typeof entry.description === 'string' && entry.description.trim()
        ? { description: entry.description.trim() }
        : {},
    })
    if (entry.is_default === true) defaultEffort = id
  }
  return {
    ...efforts.length === 0
      ? {}
      : {
          efforts: efforts.sort((left, right) =>
            (reasoningEffortOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER)
            - (reasoningEffortOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER)),
        },
    ...defaultEffort === undefined ? {} : { defaultEffort },
  }
}

type CatalogConflict = 'context-defaults' | 'thinking-defaults'

function thinkingDefault(value: unknown, fallback: boolean, onConflict?: (conflict: CatalogConflict) => void): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fallback
  const config = value as Record<string, unknown>
  const isDefault = (entry: unknown): boolean => typeof entry === 'object' && entry !== null
    && !Array.isArray(entry) && (entry as { is_default?: unknown }).is_default === true
  const enabled = isDefault(config.enabled)
  const disabled = isDefault(config.disabled)
  if (enabled && disabled) onConflict?.('thinking-defaults')
  return enabled === disabled ? fallback : enabled
}

export function normalizeQoderModels(
  payload: unknown,
  onConflict?: (conflict: CatalogConflict) => void,
  options?: { includeEnterpriseByok?: boolean },
): QoderCatalogModel[] {
  if (typeof payload !== 'object' || payload === null) return []
  const record = payload as { assistant?: unknown; byok_enterprise?: unknown }
  const assistant = Array.isArray(record.assistant) ? record.assistant as QoderModelEntry[] : undefined
  const byokEnterprise = options?.includeEnterpriseByok === true && Array.isArray(record.byok_enterprise)
    ? record.byok_enterprise as QoderModelEntry[]
    : undefined
  if (!assistant && !byokEnterprise) return []

  const models: QoderCatalogModel[] = []
  const seen = new Set<string>()
  const appendEntries = (entries: readonly QoderModelEntry[] | undefined): void => {
    if (!entries) return
    for (const raw of entries) {
      if (typeof raw !== 'object' || raw === null || raw.enable !== true) continue
      const id = typeof raw.key === 'string' ? raw.key.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      const contextOptions = contextOptionsOf(raw.context_config)
      const defaultOptions = Object.values(contextOptions ?? {}).filter(option => option.isDefault && option.tokenCount !== undefined)
      if (defaultOptions.length > 1) onConflict?.('context-defaults')
      const contextWindow = (defaultOptions.length === 1 ? defaultOptions[0]?.tokenCount : undefined)
        ?? positiveNumber(raw.max_input_tokens) ?? 180_000
      const maxContextWindow = Math.max(
        positiveNumber(raw.max_input_tokens) ?? 0,
        contextWindow,
        ...Object.values(contextOptions ?? {}).map(option => option.tokenCount ?? 0),
      )
      const isReasoning = thinkingDefault(raw.thinking_config, raw.is_reasoning === true, onConflict)
      const priceFactor = nonNegativeNumber(raw.price_factor) ?? nonNegativeNumber(raw.priceFactor)
      const rawOriginalPrice = nonNegativeNumber(raw.original_price_factor) ?? nonNegativeNumber(raw.originPriceFactor)
      const promotionPrice = typeof raw.promotion === 'object' && raw.promotion !== null
        && (raw.promotion as { active?: unknown }).active === true
        ? nonNegativeNumber((raw.promotion as { before_promotion_price_factor?: unknown }).before_promotion_price_factor)
        : undefined
      const originalPriceFactor = rawOriginalPrice ?? promotionPrice
      const isFree = priceFactor === undefined
        ? raw.is_free === true || raw.isFree === true
          || (Array.isArray(raw.tags) && raw.tags.includes('limited_time_free'))
        : priceFactor === 0
      const reasoning = reasoningEffortsOf(raw.thinking_config)
      models.push({
        id,
        name: typeof raw.display_name === 'string' && raw.display_name.trim() ? raw.display_name.trim() : id,
        contextWindow,
        maxContextWindow,
        maxTokens: positiveNumber(raw.max_output_tokens) ?? defaultMaxTokens,
        source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'system',
        isReasoning,
        supportsEffort: reasoning.efforts !== undefined,
        supportsImages: raw.is_vl === true,
        ...reasoning.efforts === undefined ? {} : { reasoningEfforts: reasoning.efforts },
        ...reasoning.defaultEffort === undefined ? {} : { defaultReasoningEffort: reasoning.defaultEffort },
        ...priceFactor === undefined ? {} : { priceFactor },
        ...originalPriceFactor === undefined ? {} : { originalPriceFactor },
        ...isFree ? { isFree: true } : {},
        ...contextOptions === undefined ? {} : { contextOptions },
      })
    }
  }
  appendEntries(assistant)
  appendEntries(byokEnterprise)
  return models
}

export interface ContextTierOption {
  key: string
  tokenCount: number
  isDefault: boolean
}

/**
 * Provider-advertised context tiers of one model, smallest first. A tier without
 * a usable capacity cannot be selected and is dropped.
 */
export function contextTiersOf(model: Pick<QoderCatalogModel, 'contextOptions'>): ContextTierOption[] {
  const options = model.contextOptions
  if (options === undefined) return []
  return Object.entries(options).flatMap(([key, value]) => {
    const tokenCount = value.tokenCount
    return typeof tokenCount === 'number' && Number.isFinite(tokenCount) && tokenCount > 0
      ? [{ key, tokenCount, isDefault: value.isDefault === true }]
      : []
  }).sort((left, right) => left.tokenCount - right.tokenCount)
}

/** Resolve a usable selection consistently for the composer and adapter. */
export function resolveContextTier(model: QoderCatalogModel, manualTier?: string, historicalWindow?: number): ContextTierOption | undefined {
  const tiers = contextTiersOf(model)
  return tiers.find(tier => tier.key === manualTier)
    ?? tiers.find(tier => tier.tokenCount === historicalWindow)
    ?? tiers.find(tier => tier.key === model.contextTier)
    ?? tiers.find(tier => tier.tokenCount === model.contextWindow)
    ?? (model.contextWindow === undefined ? tiers.find(tier => tier.isDefault) : undefined)
}

/** Compact capacity label, e.g. `200K` or `1M`. */
export function formatContextTokens(tokenCount: number): string {
  if (tokenCount >= 1_000_000) {
    const millions = tokenCount / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (tokenCount >= 1_000) {
    const thousands = tokenCount / 1_000
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`
  }
  return String(tokenCount)
}

/** Format a price factor number to string (e.g. 1 -> '1', 1.6 -> '1.6', 0.5 -> '0.5', 1.25 -> '1.25'). */
export function formatRateFactor(value: number): string {
  const rounded = Number(value.toFixed(2))
  return String(rounded)
}

/**
 * The provider-advertised context tier the subscriber selected, when the
 * provider still advertises that tier with a usable capacity.
 */
export function selectedContextTier(
  model: Pick<QoderCatalogModel, 'contextTier' | 'contextOptions'>,
): { key: string; tokenCount: number } | undefined {
  const key = model.contextTier
  if (typeof key !== 'string' || key.length === 0) return undefined
  const tokenCount = positiveNumber(model.contextOptions?.[key]?.tokenCount)
  return tokenCount === undefined ? undefined : { key, tokenCount }
}

/**
 * Effective input budget carried to DSH for one catalog entry.
 *
 * A selected tier is an explicit subscriber decision, so it outranks the
 * provider default tier and may widen the budget beyond it; without a selection
 * the entry keeps its stored budget.
 */
export function effectiveContextWindow(
  model: Pick<QoderCatalogModel, 'contextWindow' | 'contextTier' | 'contextOptions'>,
): number | undefined {
  return selectedContextTier(model)?.tokenCount ?? model.contextWindow
}

/** Clone a model catalog entry, detaching any contextOptions object. */
export function cloneCatalogModel(model: QoderCatalogModel): QoderCatalogModel {
  return {
    ...model,
    ...model.contextOptions !== undefined ? { contextOptions: { ...model.contextOptions } } : {},
  }
}

/** Carry subscriber context choices only while the refreshed catalog supports them. */
export function mergeAdvertisedContext(
  remembered: QoderCatalogModel,
  advertised: QoderCatalogModel,
  updated: QoderCatalogModel,
): QoderCatalogModel {
  const merged = { ...updated }
  delete merged.contextOptions
  delete merged.contextTier
  if (advertised.contextOptions !== undefined) merged.contextOptions = { ...advertised.contextOptions }

  const tier = selectedContextTier({ contextTier: remembered.contextTier, contextOptions: merged.contextOptions })
  if (tier !== undefined) {
    merged.contextTier = tier.key
    merged.contextWindow = tier.tokenCount
  } else if (advertised.contextWindow !== undefined) {
    merged.contextWindow = remembered.contextTier !== undefined
      ? advertised.contextWindow
      : Math.min(remembered.contextWindow ?? advertised.contextWindow, advertised.contextWindow)
  }
  return merged
}

export function mergeQoderDiscoveryMetadata(
  configured: readonly QoderCatalogModel[],
  discovered: readonly QoderCatalogModel[],
): QoderCatalogModel[] {
  const catalog = new Map(discovered.map(model => [model.id, model]))
  return configured.map((model) => {
    const advertised = catalog.get(model.id)
    if (advertised === undefined) return cloneCatalogModel(model)

    const merged: QoderCatalogModel = { ...model }
    for (const key of discoveredMetadataKeys) {
      if (key !== 'contextOptions') {
        delete merged[key]
        if (advertised[key] !== undefined) {
          Object.assign(merged, { [key]: advertised[key] })
        }
      }
    }
    return mergeAdvertisedContext(model, advertised, merged)
  })
}

/** A model is auto-disabled only on the transition into a continuous absence. */
export function reconcileQoderCatalog(
  configured: readonly QoderCatalogModel[],
  discovered: readonly QoderCatalogModel[],
  includeNew = true,
): QoderCatalogModel[] {
  const advertised = new Set(discovered.map(model => model.id))
  const reconciled = mergeQoderDiscoveryMetadata(configured, discovered).map(model => {
    if (advertised.has(model.id)) {
      delete model.missingFromCatalog
    } else if (!model.missingFromCatalog) {
      model.missingFromCatalog = true
      model.enabled = false
    }
    return model
  })
  if (includeNew) {
    const known = new Set(configured.map(model => model.id))
    for (const model of discovered) {
      if (!known.has(model.id)) reconciled.push(cloneCatalogModel(model))
    }
  }
  return reconciled
}

export function hasSameQoderDiscoveryMetadata(
  left: readonly QoderCatalogModel[] | undefined,
  right: readonly QoderCatalogModel[],
): boolean {
  return left?.length === right.length && left.every((model, index) => {
    const candidate = right[index]
    return candidate?.id === model.id && candidate.contextWindow === model.contextWindow
      && candidate.contextTier === model.contextTier && candidate.enabled === model.enabled
      && candidate.missingFromCatalog === model.missingFromCatalog && discoveredMetadataKeys.every(key => (
      JSON.stringify(model[key]) === JSON.stringify(candidate[key])
    ))
  })
}

export const defaultMaxTokens = 64_000

export const defaultModels: QoderCatalogModel[] = [
  {
    id: 'cmodel',
    name: 'Cantus (Qoder)',
    description: 'Default Global Qoder subscription model for quick validation',
    contextWindow: 1_000_000,
    maxTokens: defaultMaxTokens,
    supportsImages: true,
  },
  {
    id: 'auto',
    name: 'Qoder Auto',
    description: 'Server-routed Global Qoder model pool',
    contextWindow: 180_000,
    maxTokens: defaultMaxTokens,
    supportsImages: true,
  },
  {
    id: 'ultimate',
    name: 'Qoder Ultimate',
    description: 'Highest-capability Global Qoder model pool',
    contextWindow: 1_000_000,
    maxTokens: defaultMaxTokens,
    supportsImages: true,
  },
  {
    id: 'performance',
    name: 'Qoder Performance',
    description: 'Performance-oriented Global Qoder model pool',
    contextWindow: 1_000_000,
    maxTokens: defaultMaxTokens,
    supportsImages: true,
  },
  {
    id: 'efficient',
    name: 'Qoder Efficient',
    description: 'Efficiency-oriented Global Qoder model pool',
    contextWindow: 180_000,
    maxTokens: defaultMaxTokens,
    supportsImages: true,
  },
  {
    id: 'lite',
    name: 'Qoder Lite',
    description: 'Basic Global Qoder model pool',
    contextWindow: 180_000,
    maxTokens: defaultMaxTokens,
  },
]
