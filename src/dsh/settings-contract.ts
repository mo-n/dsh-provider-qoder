/**
 * Shared DSH host/browser settings contract and default values.
 * Keep this module free of server runtime dependencies so browser bundles stay isolated.
 */

import type { QoderRegion } from '../qoder/region.ts'

export type QoderWebSearchMode = 'auto' | 'always' | 'disabled'

export interface QoderClientSettings {
  region?: QoderRegion
  webSearchMode?: QoderWebSearchMode
  imageSearchEnabled?: boolean
  imageGenEnabled?: boolean
  videoGenEnabled?: boolean
  showModelRates?: boolean
  showContextSelect?: boolean
}

export const QODER_SETTING_DEFAULTS: Readonly<Required<QoderClientSettings>> = {
  region: 'global',
  webSearchMode: 'auto',
  imageSearchEnabled: true,
  imageGenEnabled: true,
  videoGenEnabled: true,
  showModelRates: true,
  showContextSelect: true,
}
