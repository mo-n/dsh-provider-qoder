/** Own the active region-bound transport and the configuration that created it. */
import type { Config } from './config.ts'
import { QODER_SETTING_DEFAULTS } from './settings-contract.ts'
import { defaultModelQueueMaxWaitMs } from '../qoder/queue.ts'
import { defaultRequestCompression, defaultRequestCompressionMinChars, defaultRequestCompressionLevel, defaultResponseHeaderTimeoutMs, defaultStreamIdleTimeoutMs, type QoderRunInferenceEndpointPins, type QoderTransport } from '../qoder/transport/index.ts'

export function transportConfig(value: Config) {
  return {
    region: value.region ?? QODER_SETTING_DEFAULTS.region,
    streamIdleTimeoutMs: value.streamIdleTimeoutMs ?? defaultStreamIdleTimeoutMs,
    responseHeaderTimeoutMs: value.responseHeaderTimeoutMs ?? defaultResponseHeaderTimeoutMs,
    modelQueueMaxWaitMs: value.modelQueueMaxWaitMs ?? defaultModelQueueMaxWaitMs,
    preserveThinking: value.preserveThinking ?? true,
    replaceSystemPrompt: value.replaceSystemPrompt ?? true,
    requestCompression: value.requestCompression ?? defaultRequestCompression,
    requestCompressionMinChars: value.requestCompressionMinChars ?? defaultRequestCompressionMinChars,
    requestCompressionLevel: value.requestCompressionLevel ?? defaultRequestCompressionLevel,
    modelTransport: value.modelTransport ?? 'legacy',
    endpointDiscovery: value.endpointDiscovery ?? true,
    includeEnterpriseByok: value.includeEnterpriseByok ?? false,
  }
}
export type QoderRuntimeConfig = ReturnType<typeof transportConfig>

export interface QoderTransportRuntimeContext {
  readonly runInferenceEndpoints: QoderRunInferenceEndpointPins
}

export class QoderTransportRuntime {
  private snapshot: { config: QoderRuntimeConfig; transport: QoderTransport }
  private runInferenceEndpoints: QoderRunInferenceEndpointPins = new WeakMap()
  constructor(value: Config, factory: (config: QoderRuntimeConfig, context: QoderTransportRuntimeContext) => QoderTransport) {
    this.create = factory
    const config = Object.freeze(transportConfig(value))
    const transport = this.create(config, { runInferenceEndpoints: this.runInferenceEndpoints })
    this.snapshot = { config, transport }
    void transport.warmupEndpoints?.()
  }
  private readonly create: (config: QoderRuntimeConfig, context: QoderTransportRuntimeContext) => QoderTransport
  get config(): Readonly<QoderRuntimeConfig> { return this.snapshot.config }
  get transport(): QoderTransport { return this.snapshot.transport }
  update(value: Config, force = false): boolean {
    const config = Object.freeze(transportConfig(value))
    if (!force && (Object.keys(config) as Array<keyof QoderRuntimeConfig>).every(key => config[key] === this.config[key])) return false
    if (config.region !== this.config.region || config.endpointDiscovery !== this.config.endpointDiscovery) {
      this.runInferenceEndpoints = new WeakMap()
    }
    const transport = this.create(config, { runInferenceEndpoints: this.runInferenceEndpoints })
    this.snapshot = { config, transport }
    void transport.warmupEndpoints?.()
    return true
  }
}
