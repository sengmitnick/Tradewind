import test from 'node:test'
import assert from 'node:assert/strict'
import { submitTask, storageKey } from './src/lib/todo.js'
import { invokeTool } from './src/lib/workflow.js'

test('the demo replays a lost schedule response with the original request, including after ticket refresh', async () => {
  let stored = { operationId: 'local-task', content: '喝杯水', sendAt: '2026-12-06T06:01:00.000Z' }
  const save = value => { stored = JSON.parse(JSON.stringify(value)) }
  let prepares = 0
  const pushes = []
  let rejectFirst = true
  async function invoke(op, input) {
    if (op === 'prepare') {
      assert.equal(input.operationId, 'local-task')
      assert.equal(input.accountId, 'alice')
      assert.equal(input.consent, true)
      assert.equal(Object.hasOwn(input, 'agentId'), false)
      return { ticket: 'ticket-' + (++prepares), requestId: 'issued-by-plugin' }
    }
    assert.equal(Object.hasOwn(input, 'agentId'), false)
    pushes.push(input)
    if (rejectFirst) { rejectFirst = false; throw Error('stream closed after DB commit') }
    return { requestId: 'issued-by-plugin', id: 'notification-1', status: 'queued', sendAt: input.sendAt }
  }
  const run = () => submitTask({ task: stored, account: { accountId: 'alice', code: 'fresh-code' }, save, invoke })
  await assert.rejects(run(), /after DB commit/)
  assert.equal(stored.ticket, 'ticket-1')
  assert.equal(Object.hasOwn(stored, 'code'), false)
  stored.refreshAt = 0
  await run()
  assert.equal(prepares, 2)
  assert.deepEqual(pushes[0], { ...pushes[1], ticket: 'ticket-1' })
  assert.equal(stored.reminderId, 'notification-1')
  assert.equal(Object.hasOwn(stored, 'ticket'), false)
  assert.notEqual(storageKey('demo', 'alice'), storageKey('demo', 'bob'))
})

test('the demo reads fragmented workflow output, closes the stream and preserves plugin errors', async () => {
  let stream, closed, sent
  const api = { agent: { invokeAgentApi({ body }) {
    sent = JSON.parse(body.question)
    closed = false
    stream = { close() { closed = true } }
    return stream
  } } }
  function text(part) {
    stream.onmessage({ type: 'data', data: JSON.stringify({ step: 'content', message: { content: part } }) })
  }
  const first = invokeTool(api, 'workflow', 'prepare', { accountId: 'alice' })
  assert.deepEqual(sent, { op: 'prepare', accountId: 'alice' })
  const result = { requestId: 'rid', ticket: 'valid' }
  const wrapped = JSON.stringify({ output: 'TRADEWIND_RESULT\n' + JSON.stringify(result) })
  stream.onmessage({ type: 'end' }) // Some devices emit an empty end before the answer.
  text(wrapped.slice(0, 12))
  text(wrapped.slice(12))
  assert.deepEqual(await first, result)
  assert.ok(closed)
  const second = invokeTool(api, 'workflow', 'schedule', { ticket: 'expired' })
  text('TRADEWIND_RESULT\n{"error":"invalid_ticket"}')
  stream.onmessage({ type: 'end' })
  await assert.rejects(second, /invalid_ticket/)
  assert.ok(closed)
})
