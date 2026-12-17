/** Register Qoder's usage percentage with the optional dsh-pet balance API. */

import type { Context } from '@deepseek-ai/cordis'
import type { QoderAccountInfo, QoderQuota } from '../qoder/account.ts'
import type { QoderTransport } from '../qoder/transport/index.ts'
import { QODER_PROVIDER_ID } from './provider.ts'

interface QoderBalanceProviderApi {
  balance: {
    register(definition: {
      id: string
      name: string
      timeoutMs: number
      fetch(context: { provider: string }): Promise<{
        ok: true
        provider: string
        shape: 'windows'
        data: { monthly: number }
      }>
    }): () => void
  }
}

function finitePercentage(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function quotaUsagePercentage(quota: QoderQuota | undefined): number | undefined {
  if (!quota) return undefined
  // A zero-total bucket carries no usage information.
  if (typeof quota.total === 'number' && quota.total <= 0) return undefined
  const reported = finitePercentage(quota.percentage)
  if (reported !== undefined) return reported
  if (
    typeof quota.total === 'number'
    && Number.isFinite(quota.total)
    && typeof quota.used === 'number'
    && Number.isFinite(quota.used)
  ) {
    return Number(((quota.used / quota.total) * 100).toFixed(2))
  }
  return undefined
}

export function qoderMonthlyUsagePercentage(account: Pick<QoderAccountInfo, 'usage'>): number {
  const usage = account.usage
  // Prefer Qoder's overall percentage, then the subscription quota's reported
  // percentage, then derive it from the subscription quota's used/total.
  // Add-on credits and organization/dedicated packages are not used.
  const percentage = finitePercentage(usage?.totalUsagePercentage)
    ?? quotaUsagePercentage(usage?.userQuota)
  return Math.min(100, Math.max(0, percentage ?? 0))
}

export function bindQoderBalance(
  ctx: Context,
  resolveTransport: () => Pick<QoderTransport, 'readAccount'>,
): void {
  ctx.inject(['petApi7340'], petCtx => {
    const api = petCtx.get('petApi7340') as QoderBalanceProviderApi
    petCtx.effect(() => api.balance.register({
      id: QODER_PROVIDER_ID,
      name: 'Qoder',
      timeoutMs: 20_000,
      async fetch({ provider }) {
        const account = await resolveTransport().readAccount({ force: true })
        return {
          ok: true,
          provider,
          shape: 'windows',
          data: { monthly: qoderMonthlyUsagePercentage(account) },
        }
      },
    }), 'provider-qoder: balance provider')
  })
}
