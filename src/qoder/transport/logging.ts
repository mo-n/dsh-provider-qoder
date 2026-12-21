/** Bounded, redacted diagnostics internal to the Qoder transport. */

export interface QoderLogger {
  debug?(message: string, ...details: unknown[]): void
  warn?(message: string, ...details: unknown[]): void
  error?(message: string, ...details: unknown[]): void
}

const sensitiveKey = /(?:authorization|credential|password|secret|token|machine[_-]?code)/iu
const sensitiveQueryKey = /(?:authorization|credential|password|secret|token|verifier|machine[_-]?code|^(?:sign|sig|signature)$|x-(?:oss|amz)-signature)/iu
const identifierKey = /^(?:accountId|id|uid|userId|user_id)$/iu
const tokenValue = /\b(?:jrt|jt|pt)-[\w.-]+\b/giu
const bearerValue = /Bearer\s+[^\s,;]+/giu
const maxDepth = 4
const maxEntries = 50
const maxStringLength = 500

function maskIdentifier(value: unknown): string {
  const text = String(value)
  return text.length <= 4 ? '[REDACTED]' : `…${text.slice(-4)}`
}

function maskEmail(value: unknown): string {
  const text = String(value)
  const at = text.indexOf('@')
  if (at <= 0) return '[REDACTED]'
  return `${text.slice(0, 1)}***${text.slice(at)}`
}

function redactString(value: string): string {
  const bounded = value.length > maxStringLength ? `${value.slice(0, maxStringLength)}…` : value
  return bounded.replace(tokenValue, '[REDACTED]').replace(bearerValue, 'Bearer [REDACTED]')
}

/** Redact credentials and bound arbitrary provider values before logging them. */
export function redactLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    // Model causes can carry credential-bearing objects in repeatedly encoded JSON.
    if (/^[\s]*[{\["]/u.test(value)) {
      // Never fall back to raw JSON when parsing or recursion would exceed the budget.
      if (depth >= maxDepth || value.length > 16 * 1024) return '[TRUNCATED]'
      try {
        return redactString(JSON.stringify(redactLogValue(JSON.parse(value), depth + 1)))
      } catch { return '[TRUNCATED]' /* Malformed JSON may still contain credentials. */ }
    }
    return redactString(value)
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= maxDepth) return '[TRUNCATED]'
  if (value instanceof Error) {
    return {
      name: redactLogValue(value.name, depth + 1),
      message: redactLogValue(value.message, depth + 1),
      ...('code' in value ? { code: redactLogValue(value.code, depth + 1) } : {}),
      ...('cause' in value ? { cause: redactLogValue(value.cause, depth + 1) } : {}),
      ...('upstreamCode' in value ? { upstreamCode: redactLogValue(value.upstreamCode, depth + 1) } : {}),
      ...('source' in value ? { source: redactLogValue(value.source, depth + 1) } : {}),
      ...('httpStatus' in value ? { httpStatus: redactLogValue(value.httpStatus, depth + 1) } : {}),
      ...('failure' in value ? { failure: redactLogValue(value.failure, depth + 1) } : {}),
      ...(value instanceof AggregateError ? { errors: redactLogValue(value.errors, depth + 1) } : {}),
    }
  }
  if (Array.isArray(value)) {
    return value.slice(0, maxEntries).map(item => redactLogValue(item, depth + 1))
  }

  return Object.fromEntries(Object.entries(value).slice(0, maxEntries).map(([key, item]) => {
    if (sensitiveKey.test(key)) return [key, '[REDACTED]']
    if (identifierKey.test(key)) return [key, maskIdentifier(item)]
    if (key.toLowerCase() === 'email') return [key, maskEmail(item)]
    return [key, redactLogValue(item, depth + 1)]
  }))
}

/** Parse JSON-shaped diagnostics when possible, then apply the same redaction boundary. */
export function redactLogPayload(text: string): unknown {
  try {
    return redactLogValue(JSON.parse(text))
  } catch {
    return redactLogValue(text)
  }
}

/** Redact sensitive query parameter values from a logged request URL. */
export function redactLogUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    let changed = false
    for (const key of parsed.searchParams.keys()) {
      if (sensitiveQueryKey.test(key)) {
        changed = true
        break
      }
    }
    if (!changed) return rawUrl
    for (const key of new Set(parsed.searchParams.keys())) {
      if (sensitiveQueryKey.test(key)) parsed.searchParams.set(key, 'REDACTED')
    }
    return parsed.toString()
  } catch {
    return redactString(rawUrl)
  }
}

/** Log one successfully parsed non-stream response through the shared redaction policy. */
export function logParsedResponse(
  logger: QoderLogger | undefined,
  operation: string,
  result: unknown,
): void {
  logger?.debug?.('[Qoder Response] Parsed', redactLogValue({ operation, result }))
}
