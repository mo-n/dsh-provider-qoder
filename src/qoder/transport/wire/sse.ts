/** Decode Qoder COSY wrapped SSE frames into DSH stream chunks. */

import {
  ToolCallId,
  EMPTY_RESPONSE_CODE,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { QoderLlmError, qoderModelError } from '../../errors.ts'
import type { QoderInnerChunk, QoderSseEnvelope } from './wire-types.ts'
import { qoderControlFrameKind, type QoderControlFrameKind } from './control-frames.ts'
import { queuedError } from './queue.ts'

const doneMarker = '[DONE]'
const defaultMaxSseBufferChars = 2 * 1024 * 1024

export interface QoderSseOptions {
  queueRecovery?: boolean
  onActivity?: () => void
  onControlFrame?: (kind: QoderControlFrameKind) => void
  onRefusal?: () => void
  onToolCall?: () => void
  maxBufferChars?: number
  headers?: Pick<Headers, 'get'>
  httpStatus?: number
}

interface TextualBlockState {
  type: 'text' | 'reasoning'
  index: number
  text: string
}

interface ToolCallState {
  id: string
  name: string
  arguments: string
}

interface ToolCallsAtIndex {
  active: ToolCallState
  sealed: ToolCallState[]
}

type SuccessfulFinishKind = 'stop' | 'tool-calls' | 'max-tokens'

function malformed(message: string): QoderLlmError {
  return new QoderLlmError(message, 'MALFORMED_RESPONSE')
}

function decodeFrame(rawData: string, options: QoderSseOptions): QoderInnerChunk | '[DONE]' | undefined {
  const outerControlKind = qoderControlFrameKind(rawData)
  if (outerControlKind !== undefined) {
    options.onControlFrame?.(outerControlKind)
    return undefined
  }
  let value: unknown
  try { value = JSON.parse(rawData) }
  catch { throw malformed('Malformed outer SSE JSON payload received from Qoder.') }
  if (value === null || typeof value !== 'object') throw malformed('Malformed outer SSE envelope received from Qoder.')
  const envelope = value as QoderSseEnvelope
  if (envelope.statusCodeValue !== undefined && (typeof envelope.statusCodeValue !== 'number'
    || !Number.isInteger(envelope.statusCodeValue) || envelope.statusCodeValue < 100
    || envelope.statusCodeValue > 599)) {
    throw malformed('Qoder SSE envelope has an invalid status code.')
  }
  if (envelope.statusCodeValue !== undefined && envelope.statusCodeValue !== 200) {
    const queued = options.queueRecovery ? queuedError(envelope.body ?? envelope) : undefined
    if (queued) throw queued
    throw qoderModelError(
      `Qoder service returned upstream error status ${envelope.statusCodeValue}`,
      {
        status: envelope.statusCodeValue,
        cause: envelope.body ?? (envelope as Record<string, unknown>).message,
        source: 'sse', headers: options.headers, httpStatus: options.httpStatus,
      },
    )
  }
  if (envelope.body !== undefined && typeof envelope.body !== 'string') {
    throw malformed('Qoder SSE envelope has an invalid model body.')
  }
  const body = typeof envelope.body === 'string' ? envelope.body.trim() : ''
  if (!body) return undefined
  const innerControlKind = qoderControlFrameKind(body)
  if (innerControlKind !== undefined) {
    if (innerControlKind !== 'done') options.onControlFrame?.(innerControlKind)
    return innerControlKind === 'done' ? doneMarker : undefined
  }
  try {
    const inner = JSON.parse(body) as unknown
    if (inner === null || typeof inner !== 'object') throw new Error('not an object')
    return inner as QoderInnerChunk
  } catch {
    throw malformed('Malformed inner model payload received from Qoder.')
  }
}

function hasToolCallData(state: ToolCallState): boolean {
  return state.id.length > 0 || state.name.length > 0 || state.arguments.length > 0
}

function validateToolCall(state: ToolCallState): void {
  if (!state.id || !state.name) throw malformed('Qoder completed an unidentifiable tool call.')
  const args = state.arguments.trim() ? state.arguments : '{}'
  try {
    JSON.parse(args)
  } catch {
    throw malformed(`Qoder completed tool call "${state.name}" with malformed JSON arguments.`)
  }
  state.arguments = args
}

function tokenUsage(innerChunk: QoderInnerChunk): TokenUsage | undefined {
  if (!innerChunk.usage) return undefined
  const usage = innerChunk.usage
  const promptTokens = usage.prompt_tokens ?? 0
  const cacheReadTokens = usage.prompt_tokens_details?.cached_tokens ?? 0
  const cacheWriteTokens = usage.prompt_tokens_details?.cache_write_tokens ?? 0
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens: usage.completion_tokens ?? 0,
    ...cacheReadTokens > 0 ? { cacheReadTokens } : {},
    ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

function finishKind(value: string | null | undefined): SuccessfulFinishKind | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value === 'stop') return 'stop'
  if (value === 'length') return 'max-tokens'
  // Qoder CLI accepts this legacy OpenAI alias alongside "tool_calls".
  if (value === 'tool_calls' || value === 'toolUse' || value === 'function_call') return 'tool-calls'
  throw malformed(`Qoder returned unknown finish reason "${value}".`)
}

function isRefusal(choice: NonNullable<QoderInnerChunk['choices']>[number]): boolean {
  const reason = choice.finish_reason
  const refusal = choice.delta?.refusal
  return reason === 'content_filter' || reason === 'refusal' || reason === 'sensitive'
    || refusal === true || (typeof refusal === 'string' && refusal.trim().length > 0)
}

type QoderInnerDelta = NonNullable<QoderInnerChunk['choices']>[number]['delta']

/** Whether a choice delta streams content, reasoning, or tool-call data. Control-only frames do not. */
function carriesStreamDelta(delta: QoderInnerDelta): boolean {
  if (delta == null) return false
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true
  if (typeof delta.content === 'string' && delta.content) return true
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) return true
  return false
}

export async function* parseQoderSse(
  stream: ReadableStream<Uint8Array>,
  options: QoderSseOptions = {},
): AsyncGenerator<StreamChunk> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const toolCalls = new Map<number, ToolCallsAtIndex>()
  let buffer = ''
  let eventData: string[] = []
  let eventDataChars = 0
  let sourceEnded = false
  let sawDone = false
  let refused = false
  let nextBlockIndex = 0
  let activeTextual: TextualBlockState | undefined
  let pendingUsage: TokenUsage | undefined
  let terminalKind: SuccessfulFinishKind = 'stop'
  let sawFinishReason = false
  let sawContent = false
  const maxBufferChars = options.maxBufferChars ?? defaultMaxSseBufferChars

  const closeTextual = (): StreamChunk[] => {
    if (activeTextual === undefined) return []
    const state = activeTextual
    activeTextual = undefined
    return [{
      type: 'block-end',
      index: state.index,
      block: state.type === 'text'
        ? { type: 'text', text: state.text }
        : { type: 'reasoning', text: state.text },
    }]
  }

  const appendSegment = (segment: Pick<TextualBlockState, 'type' | 'text'>): StreamChunk[] => {
    if (!segment.text) return []
    const chunks: StreamChunk[] = []
    sawContent = true
    if (activeTextual?.type !== segment.type) {
      chunks.push(...closeTextual())
      activeTextual = { type: segment.type, index: nextBlockIndex++, text: '' }
      chunks.push({ type: 'block-start', index: activeTextual.index, blockType: segment.type })
    }
    activeTextual.text += segment.text
    chunks.push(segment.type === 'text'
      ? { type: 'text-delta', index: activeTextual.index, text: segment.text }
      : { type: 'reasoning-delta', index: activeTextual.index, text: segment.text })
    return chunks
  }

  try {
    readStream:
    while (!sourceEnded && !sawDone) {
      const { done, value } = await reader.read()
      if (done) {
        sourceEnded = true
        buffer += decoder.decode()
        if (buffer.length > 0 && !buffer.endsWith('\n')) buffer += '\n'
        // Dispatch the final event even if the provider omits its blank terminator.
        buffer += '\n'
      } else {
        options.onActivity?.()
        buffer += decoder.decode(value, { stream: true })
        // A read may contain many complete events. Bound each event below, not the read.
      }

      while (!sawDone) {
        const lineEnd = buffer.indexOf('\n')
        if (lineEnd === -1) {
          // Use the same payload accounting before and after the newline arrives.
          const pending = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer
          const pendingChars = pending.startsWith('data:')
            ? eventDataChars + pending.slice(pending.startsWith('data: ') ? 6 : 5).length + 1
            : pending.length
          if (pendingChars > maxBufferChars) throw malformed('Qoder SSE frame exceeded its size limit.')
          break
        }
        let line = buffer.substring(0, lineEnd)
        buffer = buffer.substring(lineEnd + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (!line.startsWith('data:') && line.length > maxBufferChars) throw malformed('Qoder SSE frame exceeded its size limit.')
        if (line.startsWith('data:')) {
          const value = line.substring(5)
          const data = value.startsWith(' ') ? value.substring(1) : value
          eventData.push(data)
          eventDataChars += data.length + 1
          if (eventDataChars > maxBufferChars) throw malformed('Qoder SSE frame exceeded its size limit.')
          continue
        }
        if (line !== '') continue

        const rawData = eventData.join('\n').trim()
        eventData = []
        eventDataChars = 0
        if (!rawData) continue
        if (rawData === doneMarker) {
          options.onControlFrame?.('done')
          sawDone = true
          break
        }

        const innerChunk = decodeFrame(rawData, options)
        if (innerChunk === undefined) continue
        if (innerChunk === doneMarker) {
          options.onControlFrame?.('done')
          sawDone = true
          break
        }
        pendingUsage = tokenUsage(innerChunk) ?? pendingUsage
        if (innerChunk.choices?.some(isRefusal)) {
          refused = true
          break readStream
        }

        for (const choice of innerChunk.choices ?? []) {
          const kind = finishKind(choice.finish_reason)
          if (kind !== undefined) {
            terminalKind = kind
            sawFinishReason = true
          } else if (carriesStreamDelta(choice.delta)) {
            // A finish reason is terminal only while nothing streams after it. A later content or
            // tool delta means the turn kept going, so the sentinel is required again at EOF.
            sawFinishReason = false
            terminalKind = 'stop'
          }
          const delta = choice.delta
          if (!delta) continue

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            // Qoder already identifies reasoning by field; preserve its text verbatim.
            for (const chunk of appendSegment({ type: 'reasoning', text: delta.reasoning_content })) yield chunk
          }
          if (typeof delta.content === 'string' && delta.content) {
            // Thinking tags in visible content are literal text, including code examples.
            for (const chunk of appendSegment({ type: 'text', text: delta.content })) yield chunk
          }

          if (delta.tool_calls !== undefined) {
            if (!Array.isArray(delta.tool_calls)) throw malformed('Qoder tool-call delta is not an array.')
            for (const rawCall of delta.tool_calls) {
              if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) {
                throw malformed('Qoder tool-call delta is not an object.')
              }
              const upstreamIndex = rawCall.index ?? 0
              if (!Number.isInteger(upstreamIndex) || upstreamIndex < 0) {
                throw malformed('Qoder tool-call delta has an invalid index.')
              }
              let calls = toolCalls.get(upstreamIndex)
              if (calls === undefined) {
                calls = { active: { id: '', name: '', arguments: '' }, sealed: [] }
                toolCalls.set(upstreamIndex, calls)
              }
              let state = calls.active
              if (rawCall.id !== undefined) {
                if (rawCall.id === '' || rawCall.id === null) {
                  // Upstream models and gateways often emit empty or null IDs in parameter deltas.
                  // Tolerate and ignore when an ID is already established, or wait for later chunks.
                } else if (typeof rawCall.id !== 'string') {
                  throw malformed('Qoder tool call has an invalid id.')
                } else {
                  if (state.id && state.id !== rawCall.id) {
                    const name = rawCall.function?.name
                    if (typeof name !== 'string' || !name || !state.arguments.trim()) {
                      throw malformed('Qoder changed a streamed tool-call id.')
                    }
                    // A named start can reuse an index once the previous call is complete.
                    validateToolCall(state)
                    calls.sealed.push(state)
                    state = calls.active = { id: '', name: '', arguments: '' }
                  }
                  state.id = rawCall.id
                }
              }
              if (rawCall.function?.name !== undefined) {
                const name = rawCall.function.name
                if (name === '' || name === null) {
                  // Upstream models and gateways often emit empty or null names in parameter deltas.
                  // Tolerate and ignore when a name is already established, or wait for later chunks.
                } else if (typeof name !== 'string') {
                  throw malformed('Qoder tool call has an invalid name.')
                } else {
                  if (state.name && state.name !== name) throw malformed('Qoder changed a streamed tool-call name.')
                  state.name = name
                }
              }
              if (rawCall.function?.arguments !== undefined) {
                if (typeof rawCall.function.arguments !== 'string') {
                  throw malformed('Qoder tool-call arguments delta is not a string.')
                }
                state.arguments += rawCall.function.arguments
              }
              if (state.id) options.onToolCall?.()
            }
          }
        }
      }
    }
  } finally {
    const cancelled = reader.cancel().catch(() => undefined)
    if (!refused) await cancelled
    reader.releaseLock()
  }

  if (refused) {
    options.onRefusal?.()
    yield* closeTextual()
    if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }

  // Qoder does not always close the SSE body with a [DONE] sentinel. A terminal finish reason that
  // nothing streamed past proves the turn declared completion, so only a stream without one is a
  // truncation.
  if (!sawDone && !sawFinishReason) throw new QoderLlmError('SSE stream ended prematurely without [DONE].', 'TRANSPORT')

  for (const chunk of closeTextual()) yield chunk

  const abandonStagedToolCalls = terminalKind === 'max-tokens'
  const completedToolCalls: ToolCallState[] = []
  if (!abandonStagedToolCalls) {
    const seenToolCallIds = new Set<string>()
    for (const [, calls] of [...toolCalls.entries()].sort(([left], [right]) => left - right)) {
      validateToolCall(calls.active)
      for (const state of [...calls.sealed, calls.active]) {
        if (seenToolCallIds.has(state.id)) throw malformed('Qoder repeated a streamed tool-call id.')
        seenToolCallIds.add(state.id)
        completedToolCalls.push(state)
      }
    }
  }

  // A malformed call must not leave DSH with a partially published batch.
  for (const state of completedToolCalls) {
    const index = nextBlockIndex++
    const id = ToolCallId(state.id)
    sawContent = true
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id, name: state.name, argumentsDelta: state.arguments }
    yield {
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id,
        name: state.name,
        arguments: state.arguments,
      },
    }
  }

  if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
  const abandonedAnyToolCall = abandonStagedToolCalls && [...toolCalls.values()].some(
    calls => calls.sealed.length > 0 || hasToolCallData(calls.active),
  )
  if (!sawContent && !abandonedAnyToolCall) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'Model returned a completed response with no content.', code: EMPTY_RESPONSE_CODE },
      },
    }
    return
  }
  yield { type: 'finish', reason: { kind: completedToolCalls.length > 0 ? 'tool-calls' : terminalKind } }
}
