import assert from 'node:assert/strict'
import test from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { prepareQoderRequest } from '../src/qoder/transport/wire/prepare.ts'
import { QoderTurnTracker } from '../src/qoder/transport/wire/turn-identity.ts'

test('parallel no-session calls aggregate only within the same subscriber, region and model', async () => {
  const tracker = new QoderTurnTracker({ now: () => 1_000 })
  const prepare = (subscriber = 'parallel-user', region = 'global', model = 'review-model') => {
    const options: GenerateOptions = { provider: 'dsh-provider-qoder', model, messages: [] }
    return prepareQoderRequest(options, subscriber, [{ role: 'user', content: 'Review this action' }],
      undefined, undefined, tracker, region)
  }
  const [first, same, anotherUser, anotherRegion, anotherModel] = await Promise.all([
    prepare(), prepare(), prepare('other-user'), prepare('parallel-user', 'china'),
    prepare('parallel-user', 'global', 'other-model'),
  ])
  assert.equal(first.sessionId, same.sessionId)
  assert.equal(first.requestSetId, same.requestSetId)
  assert.equal(first.business.id, same.business.id)
  assert.equal(first.business.stage, 'start')
  assert.equal(same.business.stage, 'start')
  first.markStepCompleted()
  assert.equal((await prepare()).business.stage, 'processing')
  assert.notEqual(first.requestId, same.requestId)
  assert.equal(first.chatRecordId, first.requestId)
  assert.equal(same.chatRecordId, same.requestId)
  for (const separate of [anotherUser, anotherRegion, anotherModel]) {
    assert.notEqual(separate.sessionId, first.sessionId)
    assert.notEqual(separate.requestSetId, first.requestSetId)
    assert.notEqual(separate.business.id, first.business.id)
  }
})

// New DSH hosts send this purpose; the pinned older host types do not yet list it.
const reviewPurpose = 'auto-review' as GenerateOptions['purpose']

test('anonymous review sessions survive window eviction and reset when the tracker is cleared', async () => {
  let now = 0
  const tracker = new QoderTurnTracker({ now: () => now, unscopedWindowTtlMs: 100 })
  const review = (model: string) => prepareQoderRequest({
    provider: 'dsh-provider-qoder', model, messages: [], purpose: reviewPurpose,
  }, 'subscriber', [], undefined, undefined, tracker, 'global')
  const first = await review('model-a')
  now = 100
  await review('model-b') // Opening a different window evicts the expired one.
  const next = await review('model-a')
  assert.equal(next.sessionId, first.sessionId)
  assert.notEqual(next.business.id, first.business.id)
  tracker.clear()
  assert.notEqual((await review('model-a')).sessionId, first.sessionId)
})

test('session-attributed auto review uses a separate fixed window without displacing the host turn', async () => {
  let now = 1_000
  const tracker = new QoderTurnTracker({ now: () => now })
  const hostRun = { id: 'review-host-turn' }
  const base: GenerateOptions = {
    provider: 'dsh-provider-qoder', model: 'review-model', messages: [],
    sessionId: 'review-session' as GenerateOptions['sessionId'],
  }
  const prepare = (purpose: GenerateOptions['purpose'], text: string, session = base.sessionId) =>
    prepareQoderRequest({ ...base, sessionId: session, purpose }, 'review-subscriber',
      [{ role: 'user', content: text }], undefined, undefined, tracker, 'global', hostRun)
  const main = await prepare(undefined, 'Fix the source')
  const first = await prepare(reviewPurpose, 'Review read')
  first.markStepCompleted()
  now += 60_000
  const same = await prepare(reviewPurpose, 'Review edit')
  assert.equal(first.business.id, same.business.id)
  assert.equal(first.requestSetId, same.requestSetId)
  assert.equal(first.business.begin_at, same.business.begin_at)
  assert.equal(same.business.stage, 'processing')
  assert.notEqual(first.requestId, same.requestId)
  assert.equal(first.sessionId, main.sessionId)
  assert.notEqual(first.business.id, main.business.id)
  assert.notEqual(first.requestSetId, main.requestSetId)
  const resumed = await prepare(undefined, 'Fix the source')
  assert.equal(resumed.business.id, main.business.id)
  const otherSession = await prepare(reviewPurpose, 'Review edit', 'other-session' as GenerateOptions['sessionId'])
  assert.notEqual(otherSession.business.id, first.business.id)
  assert.notEqual(otherSession.sessionId, first.sessionId)
  for (const purpose of ['compaction', 'session-title', 'timeline-report'] as GenerateOptions['purpose'][]) {
    const a = await prepare(purpose, 'Summarize')
    const b = await prepare(purpose, 'Summarize')
    assert.notEqual(a.business.id, b.business.id)
    assert.notEqual(a.requestSetId, b.requestSetId)
  }
  now = 1_000 + 5 * 60 * 1_000
  const expired = await prepare(reviewPurpose, 'Review next')
  assert.equal(expired.sessionId, first.sessionId)
  assert.notEqual(expired.business.id, first.business.id)
  assert.notEqual(expired.requestSetId, first.requestSetId)
  assert.equal(first.business.stage, 'start')
  assert.equal(first.business.begin_at, 1_000)
})

test('auto review without a host run or session still aggregates and stays separate from ordinary calls', async () => {
  const tracker = new QoderTurnTracker({ now: () => 1_000 })
  const prepare = (purpose?: GenerateOptions['purpose'], sessionId?: GenerateOptions['sessionId']) =>
    prepareQoderRequest({ provider: 'qoder', model: 'review-model', messages: [], purpose, sessionId },
      'review-subscriber', [{ role: 'user', content: 'Review action' }], undefined, undefined, tracker, 'global')
  for (const session of [undefined, 'standalone-review' as GenerateOptions['sessionId']]) {
    const first = await prepare(reviewPurpose, session)
    const same = await prepare(reviewPurpose, session)
    const ordinary = await prepare(undefined, session)
    assert.equal(first.business.id, same.business.id)
    assert.equal(first.requestSetId, same.requestSetId)
    assert.equal(first.sessionId, same.sessionId)
    assert.notEqual(first.business.id, ordinary.business.id)
    assert.notEqual(first.requestSetId, ordinary.requestSetId)
  }
})

test('empty session IDs share the same fallback window as omitted IDs', async () => {
  const tracker = new QoderTurnTracker({ now: () => 1_000 })
  const prepare = (sessionId: GenerateOptions['sessionId'], content: string) =>
    prepareQoderRequest({ provider: 'qoder', model: 'review-model', messages: [], sessionId },
      'subscriber', [{ role: 'user', content }], undefined, undefined, tracker, 'global')
  const first = await prepare('' as GenerateOptions['sessionId'], 'First review')
  const next = await prepare(undefined, 'Second review')
  assert.equal(first.sessionId, next.sessionId)
  assert.equal(first.requestSetId, next.requestSetId)
  assert.equal(first.business.id, next.business.id)
})

test('other auxiliary purposes use isolated per-purpose aggregation windows with and without session context', async () => {
  let now = 10_000
  const tracker = new QoderTurnTracker({ now: () => now })
  const hostRun = { id: 'translation-host-turn' }
  const translationPurpose = 'translation' as GenerateOptions['purpose']
  const cotTranslationPurpose = 'cot-translation' as GenerateOptions['purpose']

  for (const sessionId of ['translation-session' as GenerateOptions['sessionId'], undefined]) {
    const prepare = (purpose: GenerateOptions['purpose'], text: string) =>
      prepareQoderRequest(
        { provider: 'dsh-provider-qoder', model: 'aux-model', messages: [], sessionId, purpose },
        'aux-subscriber',
        [{ role: 'user', content: text }],
        undefined,
        undefined,
        tracker,
        'global',
        sessionId === undefined ? undefined : hostRun,
      )

    const main = await prepare(undefined, 'Main prompt')
    const review = await prepare(reviewPurpose, 'Review action')
    const first = await prepare(translationPurpose, 'Translate first')
    first.markStepCompleted()
    now += 60_000
    const second = await prepare(translationPurpose, 'Translate second')
    const cot = await prepare(cotTranslationPurpose, 'Translate reasoning')

    assert.equal(second.business.id, first.business.id)
    assert.equal(second.requestSetId, first.requestSetId)
    assert.equal(second.business.begin_at, first.business.begin_at)
    assert.equal(second.business.stage, 'processing')
    assert.notEqual(second.requestId, first.requestId)
    if (sessionId === undefined) {
      assert.notEqual(first.sessionId, main.sessionId)
    } else {
      assert.equal(first.sessionId, main.sessionId)
    }
    assert.notEqual(first.business.id, main.business.id)
    assert.notEqual(first.requestSetId, main.requestSetId)
    assert.notEqual(first.business.id, review.business.id)
    assert.notEqual(first.requestSetId, review.requestSetId)
    assert.notEqual(cot.business.id, first.business.id)
    assert.notEqual(cot.requestSetId, first.requestSetId)
    if (sessionId !== undefined) {
      assert.equal((await prepare(undefined, 'Main prompt')).business.id, main.business.id)
    }

    now += 5 * 60 * 1_000
    const expired = await prepare(translationPurpose, 'Translate after window')
    assert.equal(expired.sessionId, first.sessionId)
    assert.notEqual(expired.business.id, first.business.id)
    assert.notEqual(expired.requestSetId, first.requestSetId)
  }
})
