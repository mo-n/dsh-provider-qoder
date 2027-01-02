import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { QoderRegion } from '../region.ts'
import { qoderCliConfigDir } from './machine-id.ts'
import { normalizeMachineIdentity } from './wire/credentials.ts'

export interface QoderMachineIdentity {
  machineToken: string
  machineType?: string
  machineCode?: string
}

const maxCacheBytes = 1024 * 1024
const sha256HexPattern = /^[a-f0-9]{64}$/

interface ExpectedUmidCache {
  version: 1 | 2
  environment: number
  platform: NodeJS.Platform
  arch: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidV2Metadata(cache: Record<string, unknown>): boolean {
  return typeof cache.collectedAt === 'number'
    && Number.isSafeInteger(cache.collectedAt)
    && cache.collectedAt > 0
    && Array.isArray(cache.associatedAccounts)
    && cache.associatedAccounts.every(item => typeof item === 'string' && sha256HexPattern.test(item))
}

const cacheCandidates = [
  { filename: 'umid-cache-v2.json', expectedVersion: 2 },
  { filename: 'umid-cache.json', expectedVersion: 1 },
] as const

async function readCacheFile(path: string, expected: ExpectedUmidCache): Promise<QoderMachineIdentity | undefined> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > maxCacheBytes) return undefined
    const bytes = await readFile(path)
    if (bytes.length > maxCacheBytes) return undefined
    const cache: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isRecord(cache) || cache.version !== expected.version || cache.environment !== expected.environment
      || cache.platform !== expected.platform || cache.arch !== expected.arch
      || !isRecord(cache.info)) return undefined
    if (expected.version === 2 && !isValidV2Metadata(cache)) return undefined

    const { machineToken, ...optional } = normalizeMachineIdentity(cache.info)
    return machineToken ? { machineToken, ...optional } : undefined
  } catch {
    return undefined
  }
}

/** Read the native CLI's region- and host-specific UMID cache (v2 preferred, v1 fallback). */
export async function readQoderUmidCache(
  region: QoderRegion = 'global',
  options: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform; arch?: string } = {},
): Promise<QoderMachineIdentity | undefined> {
  let dir: string
  try {
    dir = qoderCliConfigDir(region, options.env, options.home)
  } catch {
    return undefined
  }
  const environment = region === 'china' ? 0 : 4
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  for (const candidate of cacheCandidates) {
    const identity = await readCacheFile(join(dir, candidate.filename), {
      version: candidate.expectedVersion,
      environment,
      platform,
      arch,
    })
    if (identity) return identity
  }
  return undefined
}
