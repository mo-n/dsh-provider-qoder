/** Register the Qoder subscription provider with DSH. */

import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { QoderQueueLeases, bindQoderQueueLeases } from './queue-leases.ts'
import { QoderPostCompactState, bindQoderPostCompact } from './post-compact.ts'
import { QoderQueueStatusStore } from './queue-status.ts'
import { QoderModelRefusals } from './model-refusals.ts'
import { bindQoderImageTools } from './image-tools.ts'
import { bindQoderVideoTools } from './video-tools.ts'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-web'
import { QoderTransportRuntime, transportConfig, type QoderRuntimeConfig } from './transport-runtime.ts'
import { QoderAdapter } from './adapter.ts'
import { QODER_PROVIDER_ID } from './provider.ts'
import { bindQoderSearch } from './search-provider.ts'
import { QoderCatalogLifecycle } from './catalog-lifecycle.ts'
import type { QoderCatalogModel } from '../qoder/catalog.ts'
import { resolveManagedQoderPat } from './credential.ts'
import type { QoderRegion } from '../qoder/region.ts'
import { QoderLlmError } from '../qoder/errors.ts'
import { redactLogValue } from '../qoder/transport/logging.ts'
import {
  createQoderTransport,
  readQoderUmidCache,
  type QoderRunInferenceEndpointPins,
  type QoderTransport,
  type QoderTransportOptions,
} from '../qoder/transport/index.ts'
import { modelsFor, readConfig, type Config as QoderConfig, type LiveConfig } from './config.ts'
import { QODER_SETTING_DEFAULTS } from './settings-contract.ts'
import { bindQoderSettings, qoderSettingsNamespace } from './settings.ts'
import { createQoderRpcHandler } from './rpc-handler.ts'
import { registerQoderRpc } from './rpc.ts'
import { QoderBrowserAuthorizationManager, browserAuthorizationKey } from './browser-authorization.ts'
import { qoderCredentialRef } from './credential-contract.ts'
import { bindQoderBalance } from './balance.ts'

export const name = 'provider-qoder'
export const inject = ['llm', 'credentials', 'connection', 'attachments']

const providerQoder = QODER_PROVIDER_ID
const fiberDisposed: FiberState = 4
const fiberUnloading: FiberState = 5

type QoderLogger = NonNullable<QoderTransportOptions['logger']>

export function apply(ctx: Context, input: QoderConfig | LiveConfig = {}): void {
  const leases = new QoderQueueLeases()
  const postCompact = new QoderPostCompactState()
  const queueStatus = new QoderQueueStatusStore()
  const modelRefusals = new QoderModelRefusals()
  let disposed = false
  let authorization: QoderBrowserAuthorizationManager
  ctx.effect(() => async () => {
    disposed = true
    postCompact.dispose()
    modelRefusals.dispose()
    queueStatus.dispose()
    // Cordis disposes separate effects concurrently. Preserve captured browser
    // credentials until the abandoned runs have finished their bounded reports.
    try { await leases.dispose() } finally { await authorization?.dispose() }
  }, 'provider-qoder: run and authorization lifecycle')
  bindQoderQueueLeases(ctx, leases)
  bindQoderPostCompact(ctx, postCompact)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') modelRefusals.clear(session.id)
  })
  const config = readConfig(input)
  const settingsNamespace = qoderSettingsNamespace(ctx)
  const logger = (ctx as Context & { logger?: QoderLogger }).logger
  const initialRegion = config.region ?? QODER_SETTING_DEFAULTS.region
  const baseConfig: QoderConfig = {
    ...transportConfig(config),
    modelsByRegion: { ...config.modelsByRegion },
    webSearchMode: config.webSearchMode ?? QODER_SETTING_DEFAULTS.webSearchMode,
    imageSearchEnabled: config.imageSearchEnabled ?? QODER_SETTING_DEFAULTS.imageSearchEnabled,
    imageGenEnabled: config.imageGenEnabled ?? QODER_SETTING_DEFAULTS.imageGenEnabled,
    videoGenEnabled: config.videoGenEnabled ?? QODER_SETTING_DEFAULTS.videoGenEnabled,
  }

  let current = (): QoderConfig => baseConfig
  const createTransport = (
    value: QoderRuntimeConfig,
    overrides?: { resolvePat?: () => Promise<string>; runInferenceEndpoints?: QoderRunInferenceEndpointPins },
  ): QoderTransport => createQoderTransport({
    ...value,
    enableGlobalLegacyEndpointDiscovery: true,
    runInferenceEndpoints: overrides?.runInferenceEndpoints,
    resolveMachineIdentity: () => readQoderUmidCache(value.region),
    resolvePat: overrides?.resolvePat ?? (() => resolveManagedQoderPat(ctx.credentials)),
    resolveCredential: overrides?.resolvePat ? undefined : signal => authorization.lease(value.region, signal),
    logger,
    attachments: ctx.attachments,
    onQueueUpdate: queueStatus.update,
    onModelRefusal: (sessionId, run) => {
      if (disposed || (run && leases.capture(sessionId)?.run !== run)) return
      modelRefusals.report(sessionId)
    },
    captureQueueLeaseOwner: leases.capture,
    assertDispatchAllowed: () => {
      if (disposed) throw new QoderLlmError('Qoder provider is unloading.', 'ABORTED')
    },
    consumePostCompact: sessionId => postCompact.consume(sessionId),
  })
  const resolveConfig = () => {
    const value = current()
    const transport = transportConfig(value)
    return { ...transport, models: modelsFor(value, transport.region), webSearchMode: value.webSearchMode ?? QODER_SETTING_DEFAULTS.webSearchMode }
  }
  const runtime = new QoderTransportRuntime(current(), (value, runtimeContext) => createTransport(value, runtimeContext))
  bindQoderBalance(ctx, () => runtime.transport, logger)
  const imageTools = bindQoderImageTools(ctx, {
    logger,
    resolveTransport: () => runtime.transport,
    getImageSearchEnabled: () => current().imageSearchEnabled ?? QODER_SETTING_DEFAULTS.imageSearchEnabled,
    getImageGenEnabled: () => current().imageGenEnabled ?? QODER_SETTING_DEFAULTS.imageGenEnabled,
    captureHostRun: sessionId => leases.capture(sessionId)?.run,
  })
  const videoTools = bindQoderVideoTools(ctx, {
    logger,
    resolveTransport: () => runtime.transport,
    getVideoGenEnabled: () => current().videoGenEnabled ?? QODER_SETTING_DEFAULTS.videoGenEnabled,
    captureHostRun: sessionId => leases.capture(sessionId)?.run,
  })
  const authorizationTransports = new Map<
    QoderRegion,
    { discovery: boolean; transport: NonNullable<QoderTransport['authorization']> }
  >()
  authorization = new QoderBrowserAuthorizationManager({
    credentials: ctx.credentials,
    region: initialRegion,
    transport: region => {
      const discovery = current().endpointDiscovery ?? true
      let cached = authorizationTransports.get(region)
      if (!cached || cached.discovery !== discovery) {
        const created = createQoderTransport({
          region,
          endpointDiscovery: discovery,
          logger,
          resolvePat: () => Promise.resolve(''),
          resolveMachineIdentity: () => readQoderUmidCache(region),
        })
        if (discovery) void created.warmupEndpoints?.()
        cached = { discovery, transport: created.authorization! }
        authorizationTransports.set(region, cached)
      }
      return cached.transport
    },
    changed: () => {
      void catalog.refresh()
    },
  })
  const catalog = new QoderCatalogLifecycle({
    resolveTransport: () => runtime.transport,
    region: () => runtime.config.region,
    configuredModels: region => modelsFor(current(), region),
    hasConfiguredModels: region => current().modelsByRegion?.[region] !== undefined,
    onDiscovered: () => registration.replace([providerQoder]),
    onPersistenceError: error => logger?.error?.('[Qoder Settings] Failed to synchronize model catalog', redactLogValue(error)),
  })
  ctx.effect(() => () => catalog.dispose(), 'provider-qoder: catalog lifecycle')
  const adapter = new QoderAdapter({
    resolveTransport: () => runtime.transport,
    catalog,
    region: () => runtime.config.region,
    providerId: providerQoder,
    providerName: 'Qoder',
    sessions: ctx.get('sessions'),
    agents: ctx.get('agents'),
  })

  ctx.on('session/disposed', session => {
    adapter.forgetSession(session.id)
    modelRefusals.clear(session.id)
  })

  const registration = ctx.llm.registerAdapter([providerQoder], adapter)
  const refreshAuthentication = (reason: 'browser-authorization' | 'managed-pat'): void => {
    const value = resolveConfig()
    runtime.update(value, true)
    authorization.activateRegion(runtime.config.region)
    catalog.hostChanged(reason, () => registration.replace([providerQoder]))
  }
  ctx.on('credentials/record-updated', key => {
    if (key === browserAuthorizationKey(runtime.config.region)) {
      refreshAuthentication('browser-authorization')
    }
  })
  ctx.on('credentials/reference-updated', ref => {
    if (ref === qoderCredentialRef) refreshAuthentication('managed-pat')
  })
  let publishedModelsKey: string | undefined
  const refreshAdapter = (reason: 'settings-binding' | 'settings-changed'): void => {
    const next = resolveConfig()
    const previousIncludeEnterpriseByok = runtime.config.includeEnterpriseByok
    const transportChanged = runtime.update(next)
    if (transportChanged) {
      const discovery = next.endpointDiscovery ?? true
      for (const [region, cached] of authorizationTransports) {
        if (cached.discovery !== discovery) authorizationTransports.delete(region)
      }
      authorization.activateRegion(runtime.config.region)
    }
    const discoveryConfigChanged = reason === 'settings-changed' && transportChanged
      && next.includeEnterpriseByok !== previousIncludeEnterpriseByok
    const nextModelsKey = JSON.stringify([next.region, next.models])
    const catalogChanged = reason === 'settings-binding' || transportChanged || nextModelsKey !== publishedModelsKey
    catalog.hostChanged(discoveryConfigChanged ? 'discovery-config' : reason, () => {
      if (catalogChanged) {
        publishedModelsKey = nextModelsKey
        adapter.replaceModels(next.models)
        registration.replace([providerQoder])
      }
      imageTools.refresh()
      videoTools.refresh()
    })
  }

  ctx.inject(['settings'], (settingsCtx) => {
    const { scope, namespace } = bindQoderSettings(ctx, settingsCtx, input, {
      validate: (value) => {
        for (const region of Object.keys(value.modelsByRegion ?? {})) {
          if (region !== 'global' && region !== 'china') {
            throw new Error(`provider-qoder: unsupported model catalog region "${region}"`)
          }
        }
        modelsFor(value, 'global')
        modelsFor(value, 'china')
      },
    })
    current = () => scope.get()
    catalog.bindSettings({
      read: region => {
        if (!settingsCtx.settings.writable) return undefined
        const snapshot = settingsCtx.settings.describe().find(section => section.ns === namespace)
        return snapshot === undefined ? undefined : {
          models: modelsFor(snapshot.value as QoderConfig, region),
          revision: snapshot.revision,
          initialized: (snapshot.value as QoderConfig).modelsByRegion?.[region] !== undefined,
        }
      },
      write: (region, models, revision) => settingsCtx.settings.update(namespace, {
        modelsByRegion: { [region]: models },
      }, revision),
    })
    refreshAdapter('settings-binding')
    scope.watch(() => {
      if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return
      refreshAdapter('settings-changed')
    })
    settingsCtx.effect(() => () => {
      catalog.bindSettings(undefined)
      if (ctx.fiber.state === fiberUnloading || ctx.fiber.state === fiberDisposed) return
      current = () => baseConfig
      refreshAdapter('settings-binding')
    })
  })

  const discoverModels = async (signal?: AbortSignal, suppliedPat?: string): Promise<readonly QoderCatalogModel[]> => {
    const snapshot = resolveConfig()
    const normalizedPat = suppliedPat?.trim()
    const transport = runtime.transport
    if (normalizedPat) {
      const view = await authorization.describe(snapshot.region)
      const managedPat = await resolveManagedQoderPat(ctx.credentials)
      if (view.method !== 'pat' || normalizedPat !== managedPat.trim() || transport !== runtime.transport) {
        return createTransport(transportConfig(snapshot), { resolvePat: () => Promise.resolve(normalizedPat) }).discoverModels(signal)
      }
    }
    return catalog.discover(signal, transport)
  }

  ctx.llm.registerModelDiscovery(settingsNamespace, async (request, signal) => {
    if (request.provider !== undefined && request.provider !== providerQoder) {
      throw new QoderLlmError(`Qoder discovery does not own provider "${request.provider}".`, 'INVALID_PROVIDER')
    }
    return (await discoverModels(signal, request.apiKey)).map(model => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    }))
  })

  const handler = createQoderRpcHandler({
    region: () => current().region ?? QODER_SETTING_DEFAULTS.region,
    resolveTransport: () => runtime.transport,
    discoverModels,
    catalog,
    readModels: () => ({ region: runtime.config.region, models: catalog.models() }),
    authorization,
    adapter,
    readQueue: sessionId => queueStatus.read(sessionId),
    readModelRefusal: sessionId => modelRefusals.read(sessionId),
    dismissModelRefusal: (sessionId, id) => modelRefusals.dismiss(sessionId, id),
    restoreSession: async sessionId => {
      const sessions = ctx.get('sessions')
      if (!sessions || sessions.get(SessionId(sessionId))) return
      const controller = ctx.get('sessionController')
      if (!controller) return
      const result = await controller.resolveAgent(SessionId(sessionId))
      if ('error' in result) throw result.error
    },
    settingsNamespace: () => settingsNamespace,
    logger,
  })

  try {
    ctx.effect(() => registerQoderRpc(ctx, handler, listener => adapter.subscribeSessionTiers(listener),
      listener => catalog.subscribe(listener)), 'provider-qoder: settings RPC routes')
  } catch (error) {
    // The settings RPC is an optional surface: a registration failure must not
    // take the model adapter or the web-search router down with it.
    logger?.error?.('[Qoder RPC] Failed to register the settings RPC routes', redactLogValue(error))
  }

  bindQoderSearch(ctx, {
    resolveTransport: () => runtime.transport,
    getWebSearchMode: () => current().webSearchMode ?? QODER_SETTING_DEFAULTS.webSearchMode,
  })
}
