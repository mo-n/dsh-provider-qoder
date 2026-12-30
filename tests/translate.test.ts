import { deferred } from './helpers/timing.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
  type GenerateOptions,
  type Message,
} from '@deepseek-ai/dsh-llm'
import { QoderLlmError } from '../src/qoder/errors.ts'
import { normalizeQoderModels } from '../src/qoder/catalog.ts'
import { buildQoderRequestBody, translateQoderMessages } from '../src/qoder/transport/wire/serialize.ts'
import {
  messagesForTurnIdentity,
  sanitizeToolCallArguments,
  validateAndTranslateMessages,
  type QoderImageAttachments,
  type QoderImageResolver,
} from '../src/qoder/transport/wire/translate.ts'

const imageRef = {
  attachmentId: 'sha256:image-1' as never,
  mediaType: 'image/png' as const,
  bytes: 3,
  width: 1,
  height: 1,
}

test('request preserves the discovered default tier and does not send ambiguous tier defaults', async () => {
  for (const conflicting of [false, true]) {
    const [model] = normalizeQoderModels({ assistant: [{
      key: 'model', enable: true, max_input_tokens: 180_000,
      context_config: {
        small: { token_count: 200_000, is_default: true },
        large: { token_count: 1_000_000, ...conflicting ? { is_default: true } : {} },
      },
      is_reasoning: true,
      thinking_config: { disabled: { is_default: true } },
    }] })
    const body = await buildQoderRequestBody({
      provider: 'dsh-provider-qoder', model: 'model',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } })],
    }, 'user-test', undefined, model)
    assert.equal(body.model_config.is_reasoning, false)
    assert.equal(body.chat_context.extra.modelConfig.is_reasoning, false)
    if (conflicting) {
      assert.equal(model.contextWindow, 180_000)
      assert.equal(body.model_config.context_config, undefined)
    } else {
      assert.equal(model.contextWindow, 200_000)
      assert.deepEqual(body.model_config.context_config, {
        small: { token_count: 200_000, is_default: true }, large: { token_count: 1_000_000 },
      })
    }
  }
})

function imageAttachments(onRead?: () => void): QoderImageAttachments {
  return {
    imageLimits: {
      maxImageBytes: 5 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000,
      maxImageDimension: 2_000,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    async readImageRequest(attachment, target) {
      const compatTarget = target as typeof target & {
        maxImageBytes?: number
        imageTargetBytes?: number
      }
      const expectedBytes = Math.min(5 * 1024 * 1024, 3_932_160)
      assert.equal(compatTarget.maxBytes, expectedBytes)
      assert.equal(compatTarget.maxImageBytes, expectedBytes)
      assert.equal(compatTarget.imageTargetBytes, compatTarget.maxImageBytes)
      onRead?.()
      return {
        variantId: 'sha256:variant-1' as never,
        attachment,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      }
    },
  }
}

test('plain-text follow-up still prepares an earlier image with compatible DSH target fields', async () => {
  const attachments = imageAttachments()
  const read = attachments.readImageRequest
  attachments.readImageRequest = (attachment, target, signal) => {
    assert.deepEqual([target.width, target.height], [2000, 1000])
    return read(attachment, target, signal)
  }
  const messages = await validateAndTranslateMessages([
    { role: 'user', content: [{ type: 'image', attachment: { ...imageRef, width: 2400, height: 1200 } }] },
    { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
  ], undefined, attachments)
  assert.deepEqual(messages.map(message => message.content), [
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }],
    'Continue',
  ])
})

test('image preparation respects a tighter host byte limit below the Qoder 3.75 MiB cap', async () => {
  const base = imageAttachments()
  let observed: Record<string, unknown> | undefined
  const attachments: QoderImageAttachments = {
    imageLimits: { ...base.imageLimits, maxImageBytes: 1_000_000 },
    async readImageRequest(attachment, target) {
      observed = target as unknown as Record<string, unknown>
      return {
        variantId: 'sha256:variant-tight' as never,
        attachment,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      }
    },
  }
  await validateAndTranslateMessages([
    { role: 'user', content: [{ type: 'image', attachment: imageRef }] },
  ], undefined, attachments)
  assert.equal(observed?.maxBytes, 1_000_000)
  assert.equal(observed?.maxImageBytes, 1_000_000)
  assert.equal(observed?.imageTargetBytes, 1_000_000)
})

test('validateAndTranslateMessages processes DSH text history', async () => {
  const messages = [
    createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }),
    createAssistantMessage({
      content: [{ type: 'text', text: 'Hi there!' }],
      source: {
        provider: 'dsh-provider-qoder',
        model: 'cmodel',
      },
    }),
  ]
  assert.deepEqual(await validateAndTranslateMessages(messages, 'System'), [
    { role: 'system', content: 'System' },
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi there!' },
  ])
})

test('Qoder rewrites only the standard identity line in conversation and compaction prompts', async () => {
  const identity = 'You are an AI agent powered by DeepSeek Harness.'
  const rewritten = 'You are an AI coding assistant using a model served by Qoder.'
  const instructions = [
    'The runtime context names the DeepSeek Harness implementation checkout. Use it as a reference.',
    'You are interacting with the user through the DeepSeek Harness Web GUI. Use the available tools.',
  ]
  const suffix = `  \r\n\r\n${instructions.join('\r\n\r\n')}\r\n`
  const system = identity + suffix
  const original = { role: 'system', content: system.trim() }
  const replaced = { role: 'system', content: (rewritten + suffix).trim() }

  // DSH 0.1.5+ passes the system prompt as a frozen role: 'system' message in options.messages.
  const frozenSystemMessage = createSystemMessage(system)
  Object.freeze(frozenSystemMessage.content[0])
  Object.freeze(frozenSystemMessage.content)
  Object.freeze(frozenSystemMessage)
  const frozenMessages = [frozenSystemMessage]
  Object.freeze(frozenMessages)
  const surfaceOptions: GenerateOptions = {
    provider: 'dsh-provider-qoder', model: 'cmodel',
    messages: frozenMessages,
  }
  assert.deepEqual(await translateQoderMessages(surfaceOptions), [replaced])
  assert.deepEqual(await translateQoderMessages(surfaceOptions, undefined, { replaceSystemPrompt: false }), [original])

  // Compaction replays the conversation prefix to reuse KV cache, so its identity line must match.
  assert.deepEqual(await translateQoderMessages({ ...surfaceOptions, purpose: 'compaction' }), [replaced])

  // Legacy options.system continues to be rewritten alongside role: 'system' messages.
  const legacyOptions: GenerateOptions = {
    provider: 'dsh-provider-qoder', model: 'cmodel',
    system, messages: [createSystemMessage(system)],
  }
  assert.deepEqual(await translateQoderMessages(legacyOptions), [replaced, replaced])
  assert.deepEqual(await translateQoderMessages(legacyOptions, undefined, { replaceSystemPrompt: false }), [original, original])

  for (const purpose of ['session-title', 'auto-review', 'timeline-report', 'translation'] as GenerateOptions['purpose'][]) {
    assert.deepEqual(await translateQoderMessages({ ...legacyOptions, purpose }), [original, original])
  }
  for (const custom of [`Custom preamble.\n${system}`, `${identity} Follow custom instructions.`]) {
    assert.deepEqual(await translateQoderMessages({
      provider: 'dsh-provider-qoder', model: 'cmodel',
      system: custom, messages: [createSystemMessage(custom)],
    }), [
      { role: 'system', content: custom.trim() },
      { role: 'system', content: custom.trim() },
    ])
  }
})

test('Qoder joins multi-block system messages with blank lines and rewrites the leading identity block', async () => {
  const identity = 'You are an AI agent powered by DeepSeek Harness.'
  const rewritten = 'You are an AI coding assistant using a model served by Qoder.'
  const persona = 'You are a coding agent powered by the mmodel_latest model.'
  const guidance = 'Tokens prefixed with @ are paths the user explicitly referenced.'

  const freezeSystem = (parts: readonly string[]): Message => {
    const message: Message = {
      ...createSystemMessage(''),
      content: parts.map(text => Object.freeze({ type: 'text' as const, text })),
    }
    Object.freeze(message.content)
    return Object.freeze(message)
  }

  const head = freezeSystem([identity, persona, guidance])
  const update = freezeSystem([
    'The following replaces the earlier instructions from deployment:persona-prefix.',
    'You are a coding agent powered by the dfmodel model.',
  ])
  const messages = [head, update]
  Object.freeze(messages)
  const originalHead = { role: 'system', content: [identity, persona, guidance].join('\n\n') }
  const replacedHead = { role: 'system', content: [rewritten, persona, guidance].join('\n\n') }
  const expectedUpdate = {
    role: 'system',
    content: 'The following replaces the earlier instructions from deployment:persona-prefix.\n\nYou are a coding agent powered by the dfmodel model.',
  }

  const options: GenerateOptions = {
    provider: 'dsh-provider-qoder',
    model: 'mmodel_latest',
    messages,
  }
  assert.deepEqual(await translateQoderMessages(options), [replacedHead, expectedUpdate])
  assert.deepEqual(await translateQoderMessages({ ...options, purpose: 'compaction' }), [replacedHead, expectedUpdate])
  assert.deepEqual(await translateQoderMessages(options, undefined, { replaceSystemPrompt: false }), [originalHead, expectedUpdate])
  for (const purpose of ['session-title', 'auto-review', 'timeline-report', 'translation'] as GenerateOptions['purpose'][]) {
    assert.deepEqual(await translateQoderMessages({ ...options, purpose }), [originalHead, expectedUpdate])
  }

  // Blank blocks in multi-block system messages are omitted; all-empty system messages are skipped.
  const padded = freezeSystem(['', `  ${identity}  `, '   ', `${persona}\n`, ''])
  const emptyMulti = freezeSystem(['', '   \n\t  '])
  const emptyArray = freezeSystem([])
  assert.deepEqual(
    await translateQoderMessages({
      provider: 'dsh-provider-qoder',
      model: 'mmodel_latest',
      messages: [padded, emptyMulti, emptyArray],
    }),
    [{ role: 'system', content: `${rewritten}\n\n${persona}` }],
  )

  // Multi-block custom openers or inline suffixes must not trigger identity replacement.
  for (const customParts of [
    [`${identity} Follow custom instructions.`, 'Section 2'],
    ['Custom preamble.', identity],
  ]) {
    assert.deepEqual(
      await translateQoderMessages({
        provider: 'dsh-provider-qoder',
        model: 'mmodel_latest',
        messages: [freezeSystem(customParts)],
      }),
      [{ role: 'system', content: customParts.join('\n\n') }],
    )
  }

  // Single-block system messages are trimmed like multi-block sections, matching DSH adapters.
  const leadingNewline = `\n${identity}`
  assert.deepEqual(
    await translateQoderMessages({
      provider: 'dsh-provider-qoder',
      model: 'mmodel_latest',
      messages: [createSystemMessage(leadingNewline)],
    }),
    [{ role: 'system', content: rewritten }],
  )
})

test('Qoder requests skip empty user messages while preserving retry identity', async () => {
  const prompt = createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } })
  // The pinned DSH types predate the retry source found in newer session logs.
  const empty = createUserMessage({ content: [], source: { kind: 'user' } })
  const retry = { ...empty, source: { kind: 'retry' } }
  const translated = await validateAndTranslateMessages([prompt, retry])

  assert.deepEqual(translated, [{ role: 'user', content: 'Hello' }])
  assert.equal(messagesForTurnIdentity(translated).at(-1)?.id, retry.id)

  const body = await buildQoderRequestBody({
    provider: 'dsh-provider-qoder', model: 'model',
    messages: [prompt, empty, createUserMessage({
      content: [{ type: 'text', text: ' \n\t' }], source: { kind: 'user' },
    }), createUserMessage({
      content: [{ type: 'text', text: ' Continue ' }], source: { kind: 'user' },
    })],
  }, 'user-test')
  assert.deepEqual(body.messages, [
    { role: 'user', content: 'Hello' },
    { role: 'user', content: ' Continue ' },
  ])
})

test('validateAndTranslateMessages preserves assistant reasoning across turns by default', async () => {
  const callId = ToolCallId('call-1')
  const assistant = createAssistantMessage({
    content: [
      { type: 'reasoning', text: 'The prior scratch work is retained.' },
      { type: 'text', text: 'I will add the values.' },
      { type: 'tool-call', id: callId, name: 'add', arguments: '{"a":2,"b":3}' },
    ],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  const result = createToolResultMessage({
    callId,
    content: [{ type: 'text', text: '5' }, { type: 'text', text: ' total' }],
    isError: false,
  })
  assert.deepEqual(await validateAndTranslateMessages([assistant, result]), [
    {
      role: 'assistant',
      content: 'I will add the values.',
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'add', arguments: '{"a":2,"b":3}' },
      }],
      reasoning_content: 'The prior scratch work is retained.',
    },
    { role: 'tool', tool_call_id: 'call-1', content: '5 total' },
  ])
})

test('validateAndTranslateMessages preserves pure-reasoning assistant messages by default', async () => {
  const callId = ToolCallId('call-2')
  const toolOnly = createAssistantMessage({
    content: [{ type: 'tool-call', id: callId, name: 'ping', arguments: '{}' }],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  const reasoningOnly = createAssistantMessage({
    content: [{ type: 'reasoning', text: 'deep thinking' }],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  assert.deepEqual(await validateAndTranslateMessages([toolOnly, reasoningOnly]), [
    {
      role: 'assistant',
      content: ' ',
      tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'ping', arguments: '{}' } }],
    },
    {
      role: 'assistant',
      content: ' ',
      reasoning_content: 'deep thinking',
    },
  ])
})

test('validateAndTranslateMessages drops reasoning when preserveThinking is false', async () => {
  const callId = ToolCallId('call-1')
  const assistant = createAssistantMessage({
    content: [
      { type: 'reasoning', text: 'The prior scratch work is not replayed.' },
      { type: 'text', text: 'I will add the values.' },
      { type: 'tool-call', id: callId, name: 'add', arguments: '{"a":2,"b":3}' },
    ],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  const reasoningOnly = createAssistantMessage({
    content: [{ type: 'reasoning', text: 'transient' }],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  const result = createToolResultMessage({
    callId,
    content: [{ type: 'text', text: '5' }],
    isError: false,
  })
  assert.deepEqual(await validateAndTranslateMessages([assistant, reasoningOnly, result], undefined, undefined, undefined, { preserveThinking: false }), [
    {
      role: 'assistant',
      content: 'I will add the values.',
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'add', arguments: '{"a":2,"b":3}' },
      }],
    },
    { role: 'tool', tool_call_id: 'call-1', content: '5' },
  ])
})

test('validateAndTranslateMessages tolerates reasoning blocks in user messages', async () => {
  const userMsg = createUserMessage({
    content: [
      { type: 'text', text: 'Context from previous agent:' },
      { type: 'reasoning', text: 'Injected reasoning block' },
      { type: 'text', text: 'Please proceed.' },
    ],
    source: { kind: 'user' },
  })
  assert.deepEqual(await validateAndTranslateMessages([userMsg]), [
    {
      role: 'user',
      content: 'Context from previous agent:Please proceed.',
    },
  ])
})

test('validateAndTranslateMessages inlines user images as ordered OpenAI data URLs', async () => {
  const message = createUserMessage({
    content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: imageRef },
      { type: 'text', text: 'after' },
    ],
    source: { kind: 'user' },
  })

  assert.deepEqual(await validateAndTranslateMessages([message], undefined, imageAttachments()), [{
    role: 'user',
    content: [
      { type: 'text', text: 'before' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      { type: 'text', text: 'after' },
    ],
  }])
})

test('validateAndTranslateMessages keeps inline tool-result images in their tool message', async () => {
  const result = createToolResultMessage({
    callId: ToolCallId('call-image'),
    content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: imageRef }],
    isError: false,
  })

  assert.deepEqual(await validateAndTranslateMessages([result], undefined, imageAttachments()), [
    {
      role: 'tool',
      tool_call_id: 'call-image',
      content: [
        { type: 'text', text: 'captured' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ],
    },
  ])
})

test('validateAndTranslateMessages rejects assistant images and non-image tool-result content', async () => {
  const invalidMessages = [
    createAssistantMessage({
      content: [{ type: 'image' } as never],
      source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
    }),
    createToolResultMessage({ callId: ToolCallId('call-invalid'), content: [{ type: 'reasoning', text: 'no' }], isError: false }),
  ]
  for (const message of invalidMessages) {
    await assert.rejects(() => validateAndTranslateMessages([message]), (error: Error) => {
      assert.ok(error instanceof QoderLlmError)
      assert.equal((error as QoderLlmError).code, 'UNSUPPORTED_CONTENT')
      return true
    })
  }
})

test('legacy tool results preserve user and tool sibling images and nested assistant result images', async () => {
  const image = { type: 'image' as const, attachment: imageRef }
  const imagePart = { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
  for (const role of ['user', 'tool', 'assistant']) {
    const result = { type: 'tool-result' as const, toolCallId: 'call-1', content: [image] }
    const content = role === 'assistant' ? [result] : [result, image]
    assert.deepEqual(await validateAndTranslateMessages([{ role, content }], undefined, imageAttachments()), [
      { role: 'tool', tool_call_id: 'call-1', content: [imagePart] },
      ...role === 'assistant' ? [] : [{
        role,
        ...role === 'tool' ? { tool_call_id: 'call_unknown_1' } : {},
        content: [imagePart],
      }],
    ])
  }
})

test('tool-call validation accepts empty string arguments and sanitizes them to {}', async () => {
  const [message] = await validateAndTranslateMessages([{
    role: 'assistant',
    content: [{ type: 'tool-call', id: ToolCallId('call-empty'), name: 'ping', arguments: '' }],
  }])
  assert.deepEqual(message.tool_calls, [{
    id: 'call-empty', type: 'function', function: { name: 'ping', arguments: '{}' },
  }])
})

test('outgoing Qoder history fills missing tool names and preserves result pairing', async () => {
  const historicalNames = [{}, { name: '' }, { name: ' \t' }, { name: null }, { name: 42 }]
  const calls = historicalNames.map((fields, index) => Object.freeze({
    type: 'tool-call', id: ToolCallId(`historic-${index}`), arguments: '{"incomplete":', ...fields,
  }))
  const results = calls.map(({ id }) => createToolResultMessage({
    callId: id,
    content: [{ type: 'text', text: `result for ${id}` }],
    isError: false,
  }))
  const messages = [{ role: 'assistant', content: calls }, ...results] as unknown as GenerateOptions['messages']
  const translated = await translateQoderMessages({ provider: 'dsh-provider-qoder', model: 'cmodel', messages })

  assert.deepEqual(translated, [
    {
      role: 'assistant',
      content: ' ',
      tool_calls: calls.map(({ id }) => ({
        id, type: 'function', function: { name: 'tool_name_missing', arguments: '{}' },
      })),
    },
    ...calls.map(({ id }) => ({ role: 'tool', tool_call_id: id, content: `result for ${id}` })),
  ])
})

test('sanitizeToolCallArguments keeps valid JSON objects intact and falls back to {} otherwise', async () => {
  const formattedValid = '{\n  "path": "src/index.ts",\n  "line": 12\n}'
  const jsonWhitespace = ' \n\t{"path":"a"}\r\n '
  assert.equal(sanitizeToolCallArguments(formattedValid), formattedValid)
  assert.equal(sanitizeToolCallArguments(jsonWhitespace), jsonWhitespace)
  assert.equal(sanitizeToolCallArguments('\uFEFF{}'), '{}')
  assert.equal(sanitizeToolCallArguments('\u00A0{"a":1}'), '{"a":1}')
  assert.equal(sanitizeToolCallArguments('\u000B{"a":1}'), '{"a":1}')
  assert.equal(sanitizeToolCallArguments('{\u00A0"a":1}'), '{}')
  assert.equal(sanitizeToolCallArguments('{"truncated": "abc'), '{}')
  assert.equal(sanitizeToolCallArguments('   \t\n '), '{}')
  for (const nonObject of ['[]', '[1,2]', 'null', '42', '"str"', 'true', 'false']) {
    assert.equal(sanitizeToolCallArguments(nonObject), '{}')
  }
  for (const sample of [formattedValid, jsonWhitespace, '\uFEFF{}', '\u00A0{"a":1}', '{\u00A0"a":1}', '{"truncated": "abc']) {
    const sanitized = sanitizeToolCallArguments(sample)
    const parsed = JSON.parse(sanitized)
    assert.equal(typeof parsed, 'object')
    assert.notEqual(parsed, null)
    assert.equal(Array.isArray(parsed), false)
  }

  const [translated] = await validateAndTranslateMessages([{
    role: 'assistant',
    content: [
      { type: 'tool-call', id: ToolCallId('call-valid'), name: 'read', arguments: formattedValid },
      { type: 'tool-call', id: ToolCallId('call-cut'), name: 'write', arguments: '{"path": "a.txt' },
      { type: 'tool-call', id: ToolCallId('call-arr'), name: 'list', arguments: '[1, 2]' },
    ],
  }])
  assert.deepEqual(translated.tool_calls, [
    { id: 'call-valid', type: 'function', function: { name: 'read', arguments: formattedValid } },
    { id: 'call-cut', type: 'function', function: { name: 'write', arguments: '{}' } },
    { id: 'call-arr', type: 'function', function: { name: 'list', arguments: '{}' } },
  ])
})

test('buildQoderRequestBody uses the resolved identity and configured model', async () => {
  const options = {
    provider: 'dsh-provider-qoder',
    model: 'custom-model',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Ping' }], source: { kind: 'user' } })],
    maxTokens: 4096,
    sessionId: 'session-1' as GenerateOptions['sessionId'],
  } as GenerateOptions
  const body = await buildQoderRequestBody(options, 'user-42')
  assert.equal(body.session_type, 'qodercli')
  assert.equal(body.model_config.key, 'custom-model')
  assert.equal(body.parameters.max_tokens, 4096)
  assert.match(body.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
})

test('buildQoderRequestBody applies discovered Qoder transport metadata', async () => {
  const options = {
    provider: 'dsh-provider-qoder',
    model: 'reasoner',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Think' }], source: { kind: 'user' } })],
    maxTokens: 32_000,
  } as GenerateOptions
  const body = await buildQoderRequestBody(options, 'user-42', undefined, {
    id: 'reasoner',
    name: 'Reasoner',
    maxTokens: 16_000,
    source: 'premium',
    isReasoning: true,
    contextOptions: { long: { tokenCount: 400_000, isDefault: true } },
  })
  assert.equal(body.parameters.max_tokens, 16_000)
  assert.equal(body.model_config.is_reasoning, true)
  assert.equal(body.model_config.source, 'premium')
  assert.deepEqual(body.model_config.context_config, {
    long: { token_count: 400_000, is_default: true },
  })
  assert.equal(body.chat_context.extra.modelConfig.is_reasoning, true)
})

test('buildQoderRequestBody sends DSH tool declarations', async () => {
  const messages: Message[] = [createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } })]
  const body = await buildQoderRequestBody({
    provider: 'dsh-provider-qoder',
    model: 'cmodel',
    messages,
    tools: [{ name: 'tool', description: 'tool', parameters: {} }],
  }, 'user-42')
  assert.deepEqual(body.tools, [{
    type: 'function',
    function: { name: 'tool', description: 'tool', parameters: {} },
  }])
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hi' }])
})

test('buildQoderRequestBody preserves text metadata while inlining image content', async () => {
  const options = {
    provider: 'dsh-provider-qoder',
    model: 'vision',
    messages: [createUserMessage({
      content: [{ type: 'text', text: 'Inspect this' }, { type: 'image', attachment: imageRef }],
      source: { kind: 'user' },
    })],
  } as GenerateOptions
  const body = await buildQoderRequestBody(
    options,
    'user-42',
    undefined,
    { id: 'vision', name: 'Vision', supportsImages: true },
    imageAttachments(),
  )

  assert.deepEqual(body.messages, [{
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
    ],
  }])
  assert.equal(body.chat_context.text, 'Inspect this')
  assert.equal(body.chat_context.extra.originalContent, 'Inspect this')
  assert.equal(body.image_urls, null)
  assert.equal(body.chat_context.imageUrls, null)
})

test('buildQoderRequestBody accepts only advertised reasoning efforts', async () => {
  const options = {
    provider: 'dsh-provider-qoder',
    model: 'reasoner',
    reasoningEffort: ReasoningEffortId('high'),
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Think' }], source: { kind: 'user' } })],
  } as GenerateOptions
  const model = {
    id: 'reasoner',
    name: 'Reasoner',
    isReasoning: false,
    reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }],
  }
  const body = await buildQoderRequestBody(options, 'user-42', undefined, model)
  assert.equal(body.parameters.reasoning_effort, 'high')
  assert.equal(body.model_config.is_reasoning, true)
  assert.equal(body.chat_context.extra.modelConfig.is_reasoning, true)

  options.reasoningEffort = ReasoningEffortId('off')
  await assert.rejects(
    () => buildQoderRequestBody(options, 'user-42', undefined, model),
    (error: Error) => error instanceof QoderLlmError && error.code === 'UNSUPPORTED_REASONING_EFFORT',
  )
})

function stubUploader(url = 'https://oss.qoder.sh/published.png'): {
  uploader: QoderImageResolver
  calls: number
} {
  const state = { calls: 0 }
  return {
    get calls() { return state.calls },
    uploader: {
      resolveImageUrl: async () => {
        state.calls++
        return url
      },
    },
  }
}

const stubCredentials = {
  userID: 'user-1',
  authToken: 'jt-token',
  name: 'User',
  email: 'user@example.com',
}

test('validateAndTranslateMessages carries published image URLs instead of base64', async () => {
  const stub = stubUploader()
  const message = createUserMessage({
    content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: imageRef },
      { type: 'text', text: 'after' },
    ],
    source: { kind: 'user' },
  })

  assert.deepEqual(
    await validateAndTranslateMessages([message], undefined, imageAttachments(), undefined, {
      uploader: stub.uploader,
      credentials: stubCredentials,
    }),
    [{
      role: 'user',
      content: [
        { type: 'text', text: 'before' },
        { type: 'image_url', image_url: { url: 'https://oss.qoder.sh/published.png' } },
        { type: 'text', text: 'after' },
      ],
    }],
  )
  assert.equal(stub.calls, 1)
})

test('validateAndTranslateMessages preserves order across many published images', async () => {
  const message = createUserMessage({
    content: [
      { type: 'image', attachment: imageRef },
      { type: 'text', text: 'middle' },
      { type: 'image', attachment: imageRef },
      { type: 'image', attachment: imageRef },
    ],
    source: { kind: 'user' },
  })
  const started = Array.from({ length: 3 }, () => deferred())
  const releases = Array.from({ length: 3 }, () => deferred())
  const completed: number[] = []
  let index = 0
  const uploader: QoderImageResolver = {
    resolveImageUrl: async () => {
      const current = index++
      // Resolve out of order to prove slots are reserved, not appended.
      started[current].resolve()
      await releases[current].promise
      completed.push(current)
      return `https://oss.qoder.sh/${current}.png`
    },
  }

  const pending = validateAndTranslateMessages(
    [message], undefined, imageAttachments(), undefined, { uploader, credentials: stubCredentials },
  )
  await Promise.all(started.map(stage => stage.promise))
  assert.deepEqual(completed, [])
  releases[2].resolve(); releases[1].resolve(); releases[0].resolve()
  const [translated] = await pending
  assert.deepEqual(completed, [2, 1, 0])
  assert.deepEqual(translated.content, [
    { type: 'image_url', image_url: { url: 'https://oss.qoder.sh/0.png' } },
    { type: 'text', text: 'middle' },
    { type: 'image_url', image_url: { url: 'https://oss.qoder.sh/1.png' } },
    { type: 'image_url', image_url: { url: 'https://oss.qoder.sh/2.png' } },
  ])
})

test('validateAndTranslateMessages keeps published tool-result images in their tool message', async () => {
  const stub = stubUploader()
  const result = createToolResultMessage({
    callId: ToolCallId('call-image'),
    content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: imageRef }],
    isError: false,
  })

  assert.deepEqual(
    await validateAndTranslateMessages([result], undefined, imageAttachments(), undefined, {
      uploader: stub.uploader,
      credentials: stubCredentials,
    }),
    [
      {
        role: 'tool',
        tool_call_id: 'call-image',
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image_url', image_url: { url: 'https://oss.qoder.sh/published.png' } },
        ],
      },
    ],
  )
  assert.equal(stub.calls, 1)
})

test('validateAndTranslateMessages rejects a batch that exceeds the image policy', async () => {
  const attachments = imageAttachments()
  const limited: QoderImageAttachments = {
    ...attachments,
    imageLimits: { ...attachments.imageLimits, maxImagesPerMessage: 2 },
  }
  const message = createUserMessage({
    content: [
      { type: 'image', attachment: imageRef },
      { type: 'image', attachment: imageRef },
      { type: 'image', attachment: imageRef },
    ],
    source: { kind: 'user' },
  })

  await assert.rejects(
    () => validateAndTranslateMessages([message], undefined, limited),
    (error: Error) => {
      assert.equal((error as QoderLlmError).code, 'UNSUPPORTED_CONTENT')
      return true
    },
  )
})

test('validateAndTranslateMessages preserves tool_call_id for direct tool role messages', async () => {
  const toolMsg = {
    id: 'msg-tool-1' as never,
    role: 'tool' as const,
    content: [{ type: 'text' as const, text: 'file contents' }],
    tool_call_id: 'call-custom-99',
    source: { kind: 'tool' as const, callId: ToolCallId('call-custom-99') },
  } as unknown as Message
  const translated = await validateAndTranslateMessages([toolMsg])
  assert.deepEqual(translated, [
    {
      role: 'tool',
      tool_call_id: 'call-custom-99',
      content: 'file contents',
    },
  ])
})

test('validateAndTranslateMessages correlates missing tool_call_id from preceding assistant tool calls', async () => {
  const callId = ToolCallId('call-auto-123')
  const assistant = createAssistantMessage({
    content: [
      { type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"a.txt"}' },
    ],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  const rawToolMsg = {
    id: 'msg-tool-2' as never,
    role: 'tool' as const,
    content: [{ type: 'text' as const, text: 'file content without explicit id' }],
    source: { kind: 'user' as const },
  } as unknown as Message
  const translated = await validateAndTranslateMessages([assistant, rawToolMsg])
  assert.equal(translated.length, 2)
  assert.equal(translated[1]?.role, 'tool')
  assert.equal(translated[1]?.tool_call_id, 'call-auto-123')
})

test('validateAndTranslateMessages handles mixed explicit and inferred tool-call IDs without duplication', async () => {
  const callA = ToolCallId('call-A')
  const callB = ToolCallId('call-B')
  const assistant = createAssistantMessage({
    content: [
      { type: 'tool-call', id: callA, name: 'toolA', arguments: '{}' },
      { type: 'tool-call', id: callB, name: 'toolB', arguments: '{}' },
    ],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  // Result 1 specifies explicit call-A
  const result1 = createToolResultMessage({
    callId: callA,
    content: [{ type: 'text', text: 'result A' }],
    isError: false,
  })
  // Result 2 omits tool call id (triggers inference from queue)
  const result2 = {
    role: 'user' as const,
    content: [
      { type: 'tool-result' as const, content: [{ type: 'text' as const, text: 'result B' }] } as any,
    ],
  }

  const translated = await validateAndTranslateMessages([assistant, result1, result2])
  assert.equal(translated.length, 3)
  assert.deepEqual(translated[1], {
    role: 'tool',
    tool_call_id: 'call-A',
    content: 'result A',
  })
  // Result 2 must infer call-B, not duplicate call-A
  assert.deepEqual(translated[2], {
    role: 'tool',
    tool_call_id: 'call-B',
    content: 'result B',
  })
})

test('validateAndTranslateMessages preserves sibling text alongside tool-result in the same message', async () => {
  const callA = ToolCallId('call-1')
  const assistant = createAssistantMessage({
    content: [
      { type: 'tool-call', id: callA, name: 'read_file', arguments: '{}' },
    ],
    source: { provider: 'dsh-provider-qoder', model: 'cmodel' },
  })
  // Message contains both tool-result AND sibling text instruction
  const mixedMessage = {
    role: 'user' as const,
    content: [
      {
        type: 'tool-result' as const,
        toolCallId: callA,
        content: [{ type: 'text' as const, text: 'file content here' }],
      },
      {
        type: 'text' as const,
        text: 'Now please summarize the file.',
      },
    ],
  }

  const translated = await validateAndTranslateMessages([assistant, mixedMessage])
  assert.deepEqual(translated, [
    {
      role: 'assistant',
      content: ' ',
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'read_file', arguments: '{}' },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'call-1',
      content: 'file content here',
    },
    {
      role: 'user',
      content: 'Now please summarize the file.',
    },
  ])
})

test('an explicit context tier selects the request tier and clears the other markers', async () => {
  const [model] = normalizeQoderModels({ assistant: [{
    key: 'model', enable: true,
    context_config: {
      small: { token_count: 200_000, is_default: true },
      large: { token_count: 1_000_000 },
    },
  }] })
  const body = await buildQoderRequestBody({
    provider: 'qoder-official', model: 'model',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } })],
  }, 'user-test', undefined, { ...model, contextTier: 'large' })

  assert.deepEqual(body.model_config.context_config, {
    small: { token_count: 200_000, is_default: false },
    large: { token_count: 1_000_000, is_default: true },
  })
  assert.equal(body.parameters.context_length, 1_000_000)
})

test('an explicit context tier selects a tier the provider left ambiguous', async () => {
  const [model] = normalizeQoderModels({ assistant: [{
    key: 'model', enable: true,
    context_config: {
      small: { token_count: 200_000, is_default: true },
      large: { token_count: 1_000_000, is_default: true },
    },
  }] })
  assert.equal(model.contextWindow, 180_000)

  const body = await buildQoderRequestBody({
    provider: 'qoder-official', model: 'model',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } })],
  }, 'user-test', undefined, { ...model, contextTier: 'small' })

  assert.deepEqual(body.model_config.context_config, {
    small: { token_count: 200_000, is_default: true },
    large: { token_count: 1_000_000, is_default: false },
  })
  assert.equal(body.parameters.context_length, 200_000)
})

// Issue #24: tool images must never insert a non-tool role inside a tool-call group.
for (const format of ['modern', 'legacy separate', 'legacy grouped', 'mixed'] as const) {
  test(`${format} parallel tool results keep images paired with their calls`, async () => {
    const ids = ['c0', 'c1', 'c2'].map(ToolCallId)
    const assistant = createAssistantMessage({
      content: ids.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })),
      source: { provider: 'dsh-provider-qoder', model: 'vision' },
    })
    const content: Message['content'][] = [
      [{ type: 'text', text: 'before' }, { type: 'image', attachment: imageRef }, { type: 'text', text: 'after' }],
      [{ type: 'image', attachment: imageRef }],
      [{ type: 'text', text: 'plain' }],
    ]
    const modern = ids.map((callId, index) => createToolResultMessage({ callId, content: content[index], isError: false }))
    const legacy = ids.map((toolCallId, index) => ({ type: 'tool-result' as const, toolCallId, content: content[index] }))
    const followUp = { type: 'text' as const, text: 'summarize' }
    // Explicit IDs must remain correct even when completion order differs from call order.
    const results = format === 'modern' ? [modern[1], modern[0], modern[2]]
      : format === 'legacy separate' ? [1, 0, 2].map(index => ({ role: 'user', content: [legacy[index]] }))
      : format === 'legacy grouped' ? [{ role: 'user', content: [followUp, legacy[1], legacy[0], legacy[2]] }]
      : [modern[1], { role: 'user', content: [legacy[0]] }, modern[2]]
    const tail = format === 'legacy grouped' ? [] : [{ role: 'user', content: [followUp] }]
    const translated = await validateAndTranslateMessages([assistant, ...results, ...tail], undefined, imageAttachments())
    const imagePart = { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
    assert.equal(translated[0].role, 'assistant')
    assert.deepEqual(translated[0].tool_calls?.map(call => call.id), ids)
    assert.deepEqual(translated.slice(1), [
      { role: 'tool', tool_call_id: 'c1', content: [imagePart] },
      { role: 'tool', tool_call_id: 'c0', content: [{ type: 'text', text: 'before' }, imagePart, { type: 'text', text: 'after' }] },
      { role: 'tool', tool_call_id: 'c2', content: 'plain' },
      { role: 'user', content: 'summarize' },
    ])
  })
}

test('request image limit keeps the latest 50 across user and tool messages before reading attachments', async () => {
  const images = Array.from({ length: 56 }, (_, index) => ({
    type: 'image' as const,
    attachment: { ...imageRef, attachmentId: `sha256:image-${index}` as typeof imageRef.attachmentId },
  }))
  const [first, withEmptyText, withReasoning, withText, modern, legacy, mixedSibling, ...recentImages] = images
  const emptyText = { type: 'text' as const, text: '' }
  const reasoning = { type: 'reasoning' as const, text: 'Ignored user reasoning' }
  const text = { type: 'text' as const, text: 'Keep this text' }
  const old = [
    { role: 'user', content: [first] },
    { role: 'user', content: [emptyText, withEmptyText] },
    { role: 'user', content: [withReasoning, reasoning] },
    { role: 'user', content: [text, withText] },
    createToolResultMessage({ callId: ToolCallId('modern'), content: [modern], isError: false }),
  ]
  const nested = { type: 'tool-result' as const, toolCallId: 'legacy', content: [legacy] }
  // The nested result precedes the sibling image on the wire even when its block comes later.
  const mixed = { role: 'user', content: [mixedSibling, nested] }
  const recent = [recentImages.slice(0, 20), recentImages.slice(20, 40), recentImages.slice(40)]
    .map(content => ({ role: 'user', content }))
  const messages = [...old, mixed, ...recent]
  const original = structuredClone(messages)
  let reads = 0
  const logs: unknown[] = []
  const imageUrl = (id: string) => `https://oss.qoder.sh/${id}`
  const result = await validateAndTranslateMessages(messages, undefined, imageAttachments(() => { reads++ }), undefined, {
    onImagesTrimmed: counts => logs.push(counts),
    uploader: { resolveImageUrl: async image => imageUrl(image.attachment.attachmentId) },
    credentials: stubCredentials,
  })
  const placeholder = '[media removed: request limit]'
  assert.deepEqual(result.slice(0, 6), [
    { role: 'user', content: placeholder },
    { role: 'user', content: placeholder },
    { role: 'user', content: placeholder },
    { role: 'user', content: text.text },
    { role: 'tool', tool_call_id: 'modern', content: placeholder },
    { role: 'tool', tool_call_id: 'legacy', content: placeholder },
  ])
  const retained = result.slice(6).map(message => message.content)
  assert.deepEqual(retained, [[mixedSibling], ...recent.map(message => message.content)].map(group => group.map(image => ({
    type: 'image_url', image_url: { url: imageUrl(image.attachment.attachmentId) },
  }))))
  assert.equal(reads, 50)
  assert.deepEqual(logs, [{ original: 56, retained: 50, removed: 6 }])
  assert.deepEqual(messages, original)
})

test('tool image limits reject before attachment reads', async () => {
  let reads = 0
  const base = imageAttachments(() => { reads++ })
  const attachments: QoderImageAttachments = {
    ...base,
    imageLimits: { ...base.imageLimits, maxImagesPerMessage: 1 },
  }
  const result = createToolResultMessage({
    callId: ToolCallId('c0'),
    content: [{ type: 'image', attachment: imageRef }, { type: 'image', attachment: imageRef }],
    isError: false,
  })
  await assert.rejects(
    () => validateAndTranslateMessages([result], undefined, attachments),
    (error: unknown) => error instanceof QoderLlmError && error.code === 'UNSUPPORTED_CONTENT',
  )
  assert.equal(reads, 0)
})
