import test from 'node:test'
import assert from 'node:assert/strict'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { parseQoderSse } from '../src/qoder/transport/wire/sse.ts'

function streamOf(lines: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n\n`))
      controller.close()
    },
  })
}

function data(body: unknown): string {
  return `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(body) })}`
}

const done = `data: ${JSON.stringify({ statusCodeValue: 200, body: '[DONE]' })}`

test('parseQoderSse skips quota and notification control frames inside or outside envelopes', async () => {
  const controls = ['[NOT_EXCEED_QUOTA]', '[EXCEED_QUOTA]#{}', '[NOTIFICATIONS]#{"notifications":[]}']
  const chunks = []
  const observed: string[] = []
  for await (const chunk of parseQoderSse(streamOf([
    ...controls.map(value => `data: ${value}`),
    ...controls.map(value => `data: ${JSON.stringify({ statusCodeValue: 200, body: value })}`),
    data({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
    done,
  ]), { onControlFrame: kind => observed.push(kind) })) chunks.push(chunk)
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'ok')
  assert.deepEqual(observed, [
    'quota-available', 'quota-exceeded', 'notifications',
    'quota-available', 'quota-exceeded', 'notifications', 'done',
  ])
})

test('parseQoderSse unwraps text, disjoint usage, and envelope-body DONE', async () => {
  const body = JSON.stringify({
    choices: [{ delta: { content: 'Hello' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
    },
  })
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    `data: ${JSON.stringify({ statusCodeValue: 200, body })}`,
    `data: ${JSON.stringify({ statusCodeValue: 200, body: '[DONE]' })}`,
  ]))) chunks.push(chunk)
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.deepEqual((chunks[3] as { usage: unknown }).usage, {
    inputTokens: 7,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
  })
})

test('parseQoderSse preserves Qoder reasoning content verbatim and streams each delta immediately', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { reasoning_content: '<thi' } }] }),
    data({ choices: [{ delta: { reasoning_content: 'nking>inspect</thinking>' } }] }),
    data({ choices: [{ delta: { content: '</thinking>\n\nFinal answer' }, finish_reason: 'stop' }] }),
    done,
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text), [
    '<thi', 'nking>inspect</thinking>',
  ])
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'reasoning', text: '<thinking>inspect</thinking>' },
    { type: 'text', text: '</thinking>\n\nFinal answer' },
  ])
})

test('parseQoderSse preserves content as visible text regardless of thinking tags or chunk boundaries', async () => {
  const examples = [
    'Reasoning about <think> and the rest of the answer',
    '<think>careful</think>\nanswer',
    'A reply that quotes `<think>` and `</think>` inline',
    'Example:\n```text\nsee ``` here\n<thinking>literal</thinking>\n```\nafter',
    '<think>real</think>\n~~~text\n<think>literal</think>\n~~~\nafter',
    'it`s plain text\n\n<think>real</think>\nanswer',
    '</thinking>\n\nAn orphan closing tag stays visible too.',
    'A partial tag at EOF: <thi',
  ]
  for (const content of examples) {
    for (let split = 0; split <= content.length; split++) {
      const chunks = []
      for await (const chunk of parseQoderSse(streamOf([
        data({ choices: [{ delta: { content: content.slice(0, split) } }] }),
        data({ choices: [{ delta: { content: content.slice(split) }, finish_reason: 'stop' }] }),
        done,
      ]))) chunks.push(chunk)
      assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
        { type: 'text', text: content },
      ], `split=${split}, content=${JSON.stringify(content)}`)
    }
  }
})

test('parseQoderSse separates Qoder reasoning content and visible content in the same delta', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { reasoning_content: '<think>inspect</think>', content: '<think>example</think>' }, finish_reason: 'stop' }] }),
    done,
  ]))) chunks.push(chunk)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'reasoning', text: '<think>inspect</think>' },
    { type: 'text', text: '<think>example</think>' },
  ])
})

test('parseQoderSse emits partial Qoder reasoning content before reporting an interrupted stream', async () => {
  const chunks: StreamChunk[] = []
  await assert.rejects(async () => {
    for await (const chunk of parseQoderSse(streamOf([
      data({ choices: [{ delta: { reasoning_content: '<think>partial reasoning' } }] }),
    ]))) chunks.push(chunk)
  }, (error: unknown) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text), [
    '<think>partial reasoning',
  ])
})

test('parseQoderSse assembles interleaved parallel tool calls', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-a', function: { name: 'add', arguments: '{"a":' } },
      { index: 1, id: 'call-b', function: { name: 'echo', arguments: '{"text":' } },
    ] } }] }),
    data({ choices: [{ delta: { tool_calls: [
      { index: 1, function: { arguments: '"ok"}' } },
      { index: 0, function: { arguments: '2}' } },
    ] }, finish_reason: 'tool_calls' }] }),
    done,
  ]))) chunks.push(chunk)

  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.deepEqual(blocks, [
    { type: 'tool-call', id: 'call-a', name: 'add', arguments: '{"a":2}' },
    { type: 'tool-call', id: 'call-b', name: 'echo', arguments: '{"text":"ok"}' },
  ])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
})

function toolDelta(index: number | undefined, id: string | undefined, name: string | undefined, args?: string) {
  return { index, id, function: { name, arguments: args } }
}

function toolFrame(...toolCalls: ReturnType<typeof toolDelta>[]) {
  return { choices: [{ delta: { tool_calls: toolCalls } }] }
}

const toolFinish = { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }

test('parseQoderSse preserves calls when a named start reuses an index', async () => {
  const frames = [
    toolFrame(toolDelta(1, 'call-other', 'ping', '{}')),
    toolFrame(toolDelta(0, 'toolu_bdrk_a', 'read', '{"path":')),
    toolFrame(toolDelta(0, 'toolu_bdrk_a', 'read', '"a"}')),
    toolFrame(toolDelta(0, 'toolu_bdrk_b', 'read', '{"path":')),
    toolFrame(toolDelta(0, undefined, undefined, '"b"}')),
    toolFinish,
  ]
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([...frames.map(data), done]))) chunks.push(chunk)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'toolu_bdrk_a', name: 'read', arguments: '{"path":"a"}' },
    { type: 'tool-call', id: 'toolu_bdrk_b', name: 'read', arguments: '{"path":"b"}' },
    { type: 'tool-call', id: 'call-other', name: 'ping', arguments: '{}' },
  ])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('parseQoderSse accepts two named calls without indices in one frame', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data(toolFrame(toolDelta(undefined, 'call-a', 'ping', '{}'), toolDelta(undefined, 'call-b', 'ping', '{}'))),
    data(toolFinish),
    done,
  ]))) chunks.push(chunk)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'call-a', name: 'ping', arguments: '{}' },
    { type: 'tool-call', id: 'call-b', name: 'ping', arguments: '{}' },
  ])
})

const completeCall = toolDelta(0, 'call-a', 'ping', '{}')
const nextCall = toolDelta(0, 'call-b', 'ping', '{}')
for (const [scenario, frames] of Object.entries({
  'the previous arguments are partial': [
    toolFrame(toolDelta(0, 'call-a', 'ping', '{"x":')), toolFrame(nextCall),
  ],
  'the previous arguments never arrived': [
    toolFrame(toolDelta(0, 'call-a', 'ping')), toolFrame(nextCall),
  ],
  'a new id arrives without a name': [
    toolFrame(completeCall), toolFrame(toolDelta(0, 'call-b', undefined, '{}')),
  ],
  'a later delta refers to a sealed id': [
    toolFrame(completeCall), toolFrame(nextCall), toolFrame(toolDelta(0, 'call-a', undefined, ' ')),
  ],
  'a later start repeats a sealed id': [
    toolFrame(completeCall), toolFrame(nextCall), toolFrame(completeCall),
  ],
  'two indices use the same id': [
    toolFrame(completeCall, toolDelta(1, 'call-a', 'ping', '{}')),
  ],
  'the final call has invalid arguments': [
    toolFrame(completeCall), toolFrame(toolDelta(0, 'call-b', 'ping', '{')),
  ],
})) {
  test('parseQoderSse emits no tool calls when ' + scenario, async () => {
    const chunks: StreamChunk[] = []
    await assert.rejects(async () => {
      for await (const chunk of parseQoderSse(streamOf([...frames.map(data), data(toolFinish), done]))) {
        chunks.push(chunk)
      }
    }, { code: 'MALFORMED_RESPONSE' })
    assert.deepEqual(chunks, [])
  })
}

test('parseQoderSse accepts the legacy function_call finish reason without a DONE sentinel', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'Reading the pull request first.' } }] }),
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-legacy', function: { name: 'read_file' } },
    ] } }] }),
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, function: { arguments: '{"path":"src/index.ts"}' } },
    ] } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'function_call' }] }),
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'text', text: 'Reading the pull request first.' },
    { type: 'tool-call', id: 'call-legacy', name: 'read_file', arguments: '{"path":"src/index.ts"}' },
  ])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
})

test('parseQoderSse normalizes absent tool arguments to an empty object', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-empty', function: { name: 'ping' } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    done,
  ]))) chunks.push(chunk)
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(blockEnd?.block, {
    type: 'tool-call', id: 'call-empty', name: 'ping', arguments: '{}',
  })
})

test('parseQoderSse tolerates subsequent tool-call deltas with empty string or null id', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-tolerant', function: { name: 'calc', arguments: '{"x":' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: '', function: { arguments: '1' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: null, function: { arguments: '0}' } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    done,
  ]))) chunks.push(chunk)
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(blockEnd?.block, {
    type: 'tool-call', id: 'call-tolerant', name: 'calc', arguments: '{"x":10}',
  })
})

test('parseQoderSse tolerates subsequent tool-call deltas with empty string or null name', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-tolerant-name', function: { name: 'calc', arguments: '{"x":' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: '', function: { name: '', arguments: '1' } }] } }] }),
    data({ choices: [{ delta: { tool_calls: [{ index: 0, id: null, function: { name: null, arguments: '0}' } }] } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    done,
  ]))) chunks.push(chunk)
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(blockEnd?.block, {
    type: 'tool-call', id: 'call-tolerant-name', name: 'calc', arguments: '{"x":10}',
  })
})

test('parseQoderSse accepts a reasoning-only response', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { reasoning_content: 'Only reasoning' }, finish_reason: 'stop' }] }),
    done,
  ]))) chunks.push(chunk)
  assert.deepEqual(chunks.map(chunk => chunk.type), [
    'block-start', 'reasoning-delta', 'block-end', 'finish',
  ])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
})

test('parseQoderSse rejects malformed tool calls and unknown finish reasons', async () => {
  const invalidStreams = [
    [
      data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-bad', function: { name: 'bad', arguments: '{' } }] } }] }),
      done,
    ],
    [data({ choices: [{ delta: { content: 'blocked' }, finish_reason: 'new_reason' }] }), done],
  ]
  for (const lines of invalidStreams) {
    await assert.rejects(async () => {
      for await (const _chunk of parseQoderSse(streamOf(lines))) continue
    }, (error: Error) => error instanceof QoderLlmError && error.code === 'MALFORMED_RESPONSE')
  }
})

test('parseQoderSse accepts a final frame without a trailing newline', async () => {
  const encoder = new TextEncoder()
  const inner = JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ statusCodeValue: 200, body: inner })}\n\n`))
      controller.enqueue(encoder.encode('data: [DONE]'))
      controller.close()
    },
  })
  const chunks = []
  for await (const chunk of parseQoderSse(stream)) chunks.push(chunk)
  assert.equal(chunks.at(-1)?.type, 'finish')
})

test('parseQoderSse accepts statusless envelopes and ignores bodyless control frames', async () => {
  const inner = JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    `data: ${JSON.stringify({ event: 'ping' })}`,
    `data: ${JSON.stringify({ body: inner })}`,
    `data: ${JSON.stringify({ body: '[DONE]' })}`,
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.map(chunk => chunk.type), [
    'block-start', 'text-delta', 'block-end', 'finish',
  ])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
})

test('parseQoderSse rejects invalid status, malformed body, and premature EOF', async () => {
  const invalid = [
    [`data: ${JSON.stringify({ statusCodeValue: '200', body: '{}' })}`],
    [`data: ${JSON.stringify({ statusCodeValue: 200, body: 42 })}`],
    [`data: ${JSON.stringify({ statusCodeValue: 200, body: '{}' })}`],
  ]
  for (const lines of invalid) {
    await assert.rejects(async () => {
      for await (const _chunk of parseQoderSse(streamOf(lines))) continue
    }, (error: Error) => {
      assert.ok(error instanceof QoderLlmError)
      return true
    })
  }
})

test('parseQoderSse completes a body closed without the DONE sentinel after a finish reason', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'complete-looking' }, finish_reason: 'stop' }] }),
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'finish'])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
})

test('parseQoderSse treats EOF before any finish reason as a retryable transport truncation', async () => {
  await assert.rejects(async () => {
    for await (const _chunk of parseQoderSse(streamOf([
      data({ choices: [{ delta: { content: 'half an ans' } }] }),
    ]))) continue
  }, (error: Error) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
})

test('parseQoderSse ignores a null delta before DONE', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'Done.' } }] }),
    data({ choices: [{ delta: null, finish_reason: null }] }),
    done,
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'text', text: 'Done.' },
  ])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
})

test('parseQoderSse preserves completion across trailing null and empty tool deltas', async () => {
  for (const delta of [null, { tool_calls: [] }]) {
    const chunks = []
    for await (const chunk of parseQoderSse(streamOf([
      data({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] }),
      data({ choices: [{ delta, finish_reason: null }] }),
    ]))) chunks.push(chunk)

    assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
      { type: 'text', text: 'Done.' },
    ])
    assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
  }
})

test('parseQoderSse does not treat a control-only frame as stream completion', async () => {
  const truncated = [
    [data({ choices: [{ delta: null, finish_reason: null }] })],
    [data({ choices: [{ delta: { tool_calls: [] } }] })],
    [data({ choices: [{ delta: {}, finish_reason: null }] })],
    [data({ choices: [{ delta: {}, finish_reason: '' }] })],
    [data({ choices: [] })],
    [data({ usage: { prompt_tokens: 4, completion_tokens: 2 } })],
    [data({ choices: [{ delta: { role: 'assistant' } }] })],
  ]
  for (const lines of truncated) {
    await assert.rejects(async () => {
      for await (const _chunk of parseQoderSse(streamOf(lines))) continue
    }, (error: Error) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
  }
})

test('parseQoderSse completes when the terminal reason arrives after the last streamed delta', async () => {
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'Done.' } }] }),
    data({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'finish'])
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
})

test('parseQoderSse requires the DONE sentinel once a terminal reason is followed by more content', async () => {
  const truncated = [
    data({ choices: [{ delta: { content: 'Answer so far.' }, finish_reason: 'stop' }] }),
    data({ choices: [{ delta: { content: ' and a tail that may be cut' } }] }),
  ]
  await assert.rejects(async () => {
    for await (const _chunk of parseQoderSse(streamOf(truncated))) continue
  }, (error: Error) => error instanceof QoderLlmError && error.code === 'TRANSPORT')

  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([...truncated, done]))) chunks.push(chunk)
  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.deepEqual(blocks, [{ type: 'text', text: 'Answer so far. and a tail that may be cut' }])
})

test('parseQoderSse requires the DONE sentinel while another choice keeps streaming', async () => {
  await assert.rejects(async () => {
    for await (const _chunk of parseQoderSse(streamOf([
      data({ choices: [{ index: 0, delta: { content: 'first' }, finish_reason: 'stop' }] }),
      data({ choices: [{ index: 1, delta: { content: 'second' } }] }),
    ]))) continue
  }, (error: Error) => error instanceof QoderLlmError && error.code === 'TRANSPORT')
})

test('parseQoderSse relays an upstream tool-calls reason without inventing a tool-call block', async () => {
  // Deliberate, ADR-0009-documented limitation: the reported reason is relayed as received and no
  // tool-call block is synthesized for a turn that never streamed one.
  const chunks = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'No tool after all.' }, finish_reason: 'function_call' }] }),
  ]))) chunks.push(chunk)

  assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'), false)
  assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
})

test('parseQoderSse preserves explicit upstream error statuses and surfaces details', async () => {
  await assert.rejects(async () => {
    for await (const _chunk of parseQoderSse(streamOf([
      `data: ${JSON.stringify({ statusCodeValue: 503, body: 'unavailable' })}`,
    ]))) continue
  }, (error: Error) => (
    error instanceof QoderLlmError
    && error.code === 'SERVER'
    && error.failure.status === 503
    && error.message === 'Qoder service returned upstream error status 503: unavailable'
  ))
})

test('parseQoderSse surfaces structured upstream error code and message from body', async () => {
  await assert.rejects(async () => {
    for await (const _chunk of parseQoderSse(streamOf([
      `data: ${JSON.stringify({
        statusCodeValue: 400,
        body: JSON.stringify({ code: 'InvalidModel', message: 'model cmodel is not supported for this plan' }),
      })}`,
    ]))) continue
  }, (error: Error) => (
    error instanceof QoderLlmError
    && error.code === 'PROVIDER_ERROR'
    && error.failure.status === 400
    && error.message === 'Qoder service returned upstream error status 400: model cmodel is not supported for this plan (Qoder code InvalidModel).'
  ))
})

test('parseQoderSse abandons truncated tool calls on max-tokens while preserving text, reasoning, and usage', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { reasoning_content: 'Thinking...' } }] }),
    data({ choices: [{ delta: { content: 'Partial answer.' } }] }),
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-trunc', function: { name: 'write_file', arguments: '{"path":"a.ts","content":"cut' } },
    ] } }] }),
    data({
      choices: [{ delta: {}, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 100 },
    }),
    done,
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'reasoning', text: 'Thinking...' },
    { type: 'text', text: 'Partial answer.' },
  ])
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage'), {
    type: 'usage',
    usage: { inputTokens: 10, outputTokens: 100 },
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('parseQoderSse finishes tool-call-only max-tokens truncation without EMPTY_RESPONSE or MALFORMED_RESPONSE', async () => {
  for (const tail of [[done], []]) {
    const chunks: StreamChunk[] = []
    for await (const chunk of parseQoderSse(streamOf([
      data({ choices: [{ delta: { tool_calls: [
        { index: 0, id: 'call-only', function: { name: 'edit_file', arguments: '{"partial":' } },
      ] }, finish_reason: 'length' }] }),
      ...tail,
    ]))) chunks.push(chunk)

    assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'max-tokens' } }])
  }
})

test('parseQoderSse abandons all parallel tool calls when length truncation occurs', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-ok', function: { name: 'ping', arguments: '{}' } },
      { index: 1, id: 'call-cut', function: { arguments: '{' } },
    ] }, finish_reason: 'length' }] }),
    done,
  ]))) chunks.push(chunk)

  assert.equal(chunks.some(chunk => chunk.type === 'block-end'), false)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('parseQoderSse still reports EMPTY_RESPONSE on a genuinely empty length finish', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: {}, finish_reason: 'length' }] }),
    done,
  ]))) chunks.push(chunk)

  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]?.type, 'finish')
  assert.equal((chunks[0] as { reason: { kind: string; failure?: { code?: string } } }).reason.kind, 'error')
  assert.equal((chunks[0] as { reason: { failure?: { code?: string } } }).reason.failure?.code, 'EMPTY_RESPONSE')
})

test('parseQoderSse resets length finish reason when valid tool-call deltas continue before DONE', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { content: 'Still going.' }, finish_reason: 'length' }] }),
    data({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-after-length', function: { name: 'ping', arguments: '{}' } },
    ] } }] }),
    done,
  ]))) chunks.push(chunk)

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block), [
    { type: 'text', text: 'Still going.' },
    { type: 'tool-call', id: 'call-after-length', name: 'ping', arguments: '{}' },
  ])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('parseQoderSse still reports EMPTY_RESPONSE when a length finish carries only a placeholder empty tool delta', async () => {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseQoderSse(streamOf([
    data({ choices: [{ delta: { tool_calls: [{ index: 0 }] }, finish_reason: 'length' }] }),
    done,
  ]))) chunks.push(chunk)

  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]?.type, 'finish')
  assert.equal((chunks[0] as { reason: { kind: string; failure?: { code?: string } } }).reason.kind, 'error')
  assert.equal((chunks[0] as { reason: { failure?: { code?: string } } }).reason.failure?.code, 'EMPTY_RESPONSE')
})
