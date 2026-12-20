/** Register Qoder's usage percentage with the optional dsh-pet balance API. */

import type { Context } from '@deepseek-ai/cordis'
import type { QoderAccountInfo, QoderQuota } from '../qoder/account.ts'
import type { QoderTransport } from '../qoder/transport/index.ts'
import { redactLogValue, type QoderLogger } from '../qoder/transport/logging.ts'
import { QODER_PROVIDER_ID } from './provider.ts'

const QODER_BALANCE_TIMEOUT_MS = 20_000

interface QoderBalanceProviderApi {
  balance?: {
    register?: (definition: {
      id: string
      name: string
      timeoutMs: number
      fetch(context: { provider: string }): Promise<{
        ok: true
        provider: string
        shape: 'windows'
        data: { monthly: number; monthlyResetsAt?: string }
      }>
    }) => () => void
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

/**
 * Build the monthly usage window dsh-pet displays. The reset countdown uses
 * the plan expiry already shown in the Qoder account panel when present.
 */
export function qoderBalanceWindow(account: Pick<QoderAccountInfo, 'usage' | 'plan'>): {
  monthly: number
  monthlyResetsAt?: string
} {
  const monthly = qoderMonthlyUsagePercentage(account)
  const endDate = account.plan?.endDate
  const monthlyResetsAt = endDate !== undefined && Number.isFinite(Date.parse(endDate))
    ? endDate
    : undefined
  return monthlyResetsAt === undefined ? { monthly } : { monthly, monthlyResetsAt }
}

export function bindQoderBalance(
  ctx: Context,
  resolveTransport: () => Pick<QoderTransport, 'readAccount'>,
  logger?: QoderLogger,
): void {
  ctx.inject(['petApi7340'], petCtx => {
    const api = petCtx.get('petApi7340') as QoderBalanceProviderApi | undefined
    const balance = api?.balance
    const register = balance?.register
    if (typeof register !== 'function') return
    try {
      petCtx.effect(() => register.call(balance, {
        id: QODER_PROVIDER_ID,
        name: 'Qoder',
        timeoutMs: QODER_BALANCE_TIMEOUT_MS,
        async fetch({ provider }) {
          const account = await resolveTransport().readAccount({
            force: true,
            signal: AbortSignal.timeout(QODER_BALANCE_TIMEOUT_MS),
          })
          return {
            ok: true,
            provider,
            shape: 'windows',
            data: qoderBalanceWindow(account),
          }
        },
      }), 'provider-qoder: balance provider')
    } catch (error) {
      logger?.warn?.('[Qoder Balance] Failed to register dsh-pet balance provider', redactLogValue(error))
    }
  })
}
