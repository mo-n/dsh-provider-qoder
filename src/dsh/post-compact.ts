/** Track sessions that completed compaction so the next main inference reselects a model pool. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

/** Match committed successful `compaction/end` events without depending on `@deepseek-ai/dsh-compaction`. */
export function isSuccessfulCompactionEnd(event: { type: string; data?: unknown }): boolean {
  if (event.type !== 'compaction/end') return false
  return (event.data as { error?: unknown } | null | undefined)?.error === undefined
}

export class QoderPostCompactState {
  private readonly pending = new Set<string>()
  private disposed = false

  mark(sessionId: string): void {
    if (this.disposed || !sessionId) return
    this.pending.add(sessionId)
  }

  consume(sessionId: string): boolean {
    if (this.disposed || !sessionId) return false
    return this.pending.delete(sessionId)
  }

  clear(sessionId: string): void {
    this.pending.delete(sessionId)
  }

  dispose(): void {
    this.disposed = true
    this.pending.clear()
  }
}

export function bindQoderPostCompact(ctx: Context, state: QoderPostCompactState): void {
  ctx.on('session/event', (session, event) => {
    if (isSuccessfulCompactionEnd(event)) state.mark(session.id)
  })
  ctx.on('session/disposed', session => {
    state.clear(session.id)
  })
}
