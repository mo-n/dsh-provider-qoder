/** Bind Qoder settings to DSH profile-backed live Config forms. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { Config, readConfig, type LiveConfig } from './config.ts'

/** Resolve the settings namespace from the owning Loader entry. */
export function qoderSettingsNamespace(owner: Context): SettingsNamespace {
  return (owner.fiber.entry?.options.id ?? 'provider-qoder') as SettingsNamespace
}

export function bindQoderSettings(
  owner: Context,
  ctx: Context,
  input: Config | LiveConfig,
  options: { validate(value: Config): void },
): { namespace: SettingsNamespace; scope: {
  get(): Config
  update(patch: object): Promise<void>
  watch(listener: () => void | Promise<void>): () => void
} } {
  const namespace = qoderSettingsNamespace(owner)
  let cached: { raw: unknown; config: Config } | undefined
  const get = (): Config => {
    if (!('get' in input)) return input
    const raw = input.get()
    if (cached !== undefined && cached.raw === raw) return cached.config
    const config = readConfig(input)
    cached = { raw, config }
    return config
  }
  options.validate?.(get())
  ctx.effect(() => owner.on('loader/volatile-update', () => {
    cached = undefined
  }))
  // Validate candidates before Loader commits new references.
  ctx.effect(() => owner.on('internal/config', function (_raw, next) {
    const value = next()
    if (this === owner.fiber) options.validate?.(Config(value))
    return value
  }))
  return {
    namespace,
    scope: {
      get,
      update: patch => ctx.settings.update(namespace, patch),
      watch: listener => {
        return ctx.effect(() => owner.on('loader/volatile-update', () => {
          void Promise.resolve().then(listener).catch(error => ctx.emit('internal/error', error))
        }))
      },
    },
  }
}
