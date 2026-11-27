import assert from 'node:assert/strict'
import test from 'node:test'
import { createNotifyClient } from './sdk/notify.js'

function device(fetchImpl) {
  return createNotifyClient({
    origin: 'https://notify.example', appId: 'sample',
    storage: { getItem: () => 'test-token' },
    getProfile: async () => ({ accountId: 'reader' }), fetchImpl,
  })
}

test('an ambiguous result exposes the original key for a later retry', async () => {
  const attempts = []
  const api = device(async (_url, { body }) => {
    attempts.push(JSON.parse(body))
    if (attempts.length === 1) throw new TypeError('network unavailable')
    if (attempts.length === 2) return new Response('{', { status: 201 })
    return Response.json({ id: 'accepted' })
  })
  const input = { content: '课间休息' }
  let requestId
  await assert.rejects(api.remind(input), error => {
    requestId = error.requestId
    return typeof requestId === 'string' && requestId.length > 0
  })
  assert.equal(attempts.length, 2)
  assert.equal((await api.remind({ ...input, requestId })).id, 'accepted')
  for (const attempt of attempts) assert.deepEqual(attempt, { ...input, requestId })
})

test('a Retry-After response defers to the caller with the same key', async () => {
  let calls = 0
  const api = device(async () => {
    calls++
    return Response.json({ error: 'busy' }, { status: 503, headers: { 'Retry-After': '30' } })
  })
  await assert.rejects(api.remind({ content: '休息', requestId: 'break-7' }), {
    status: 503, requestId: 'break-7', retryAfter: '30',
  })
  assert.equal(calls, 1)
})
