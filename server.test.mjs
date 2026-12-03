import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './test-support/postgres.mjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { createService, readConfig } from './server.mjs'
import { credentialVault, rokidProvider } from './provider.mjs'
import { createNotifyClient } from './sdk/notify.js'
import { enqueueAdminDebug } from './admin-queue.mjs'

test('HTTP workflow from developer login through a queued reminder, restart, open and unsubscribe', async t => {
  const { databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ DATABASE_URL: databaseUrl }, true)
  let service
  t.after(async () => { if (service) await service.stop() })
  async function start(port) {
    service = await createService(config, { worker: false })
    await new Promise(resolve => service.server.listen(port, '127.0.0.1', resolve))
    config.origin = 'http://127.0.0.1:' + service.server.address().port
  }
  await start(0)
  let cookie = ''
  async function consolePost(path, payload = {}) {
    const r = await fetch(config.origin + path, {
      method: 'POST', headers: { Connection: 'close', Origin: config.origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0]
    const data = await r.json()
    assert.ok(r.ok, JSON.stringify(data))
    return data
  }
  await consolePost('/auth/demo')
  const { app } = await consolePost('/api/apps', {
    name: '练习提醒', agentId: 'sample-agent',
  })
  assert.notEqual(app.id, app.agentId)
  const sim = '/demo/apps/' + app.id
  const hooks = new Map()
  let observeReminderResponse
  const client = createNotifyClient({ origin: config.origin, appId: app.id,
    storage: { getItem: k => hooks.get(k), setItem: (k, v) => hooks.set(k, v), removeItem: k => hooks.delete(k) },
    getProfile: () => consolePost(sim + '/profile'),
    fetchImpl: async (url, init) => {
      const res = await fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } })
      if (observeReminderResponse && new URL(url).pathname.endsWith('/reminders')) {
        await observeReminderResponse(res, JSON.parse(init.body))
      }
      return res
    },
  })
  assert.deepEqual(await client.subscribe(), { subscribed: true })
  assert.deepEqual(await consolePost(sim + '/inbox'), [])
  const request = { requestId: 'practice-001', content: '继续第 3 课', route: 'pages/lesson/index',
    parameters: { lessonId: 3 } }
  const scheduled = await client.remind(request)
  assert.equal((await client.remind(request)).id, scheduled.id)
  const second = { content: '复习上周的错题', route: 'pages/review/index',
    parameters: { day: 'sunday' } }
  const attempts = []
  observeReminderResponse = async (response, body) => {
    const result = await response.clone().json()
    attempts.push({ status: response.status, createdId: result.id, requestId: body.requestId })
    // The server has committed and emitted 201. The SDK never sees the first response.
    if (attempts.length === 1) throw new TypeError('simulated dropped response')
  }
  const review = await client.remind(second)
  assert.deepEqual(attempts.map(a => a.status), [201, 200])
  assert.ok(attempts[0].requestId)
  assert.equal(attempts[0].requestId, attempts[1].requestId)
  assert.ok(attempts.every(a => a.createdId === review.id))
  const repeatedReview = await client.remind(second)
  assert.deepEqual(attempts.map(a => a.status), [201, 200, 201])
  assert.notEqual(attempts[2].requestId, attempts[0].requestId)
  assert.notEqual(repeatedReview.id, review.id)
  // An explicit business key with changed content receives a permanent 409.
  await assert.rejects(client.remind({ ...request, content: '不同的课程' }), { status: 409 })
  assert.deepEqual(attempts.map(a => a.status), [201, 200, 201, 409])
  let lostResponses = 0
  observeReminderResponse = async res => {
    assert.equal(res.status, 200)
    if (++lostResponses <= 2) throw new TypeError('simulated repeated transport failure')
  }
  await assert.rejects(client.remind(request))
  assert.equal(lostResponses, 2)
  observeReminderResponse = undefined
  const textOnly = await client.remind({ content: '今日练习已完成' })
  assert.ok(textOnly.id)
  assert.notEqual(textOnly.id, review.id)
  const future = await client.remind({ ...request, requestId: 'tomorrow', sendAt: new Date(Date.now() + 86400000).toISOString() })
  assert.equal((await client.cancel(future.id)).status, 'cancelled')
  const port = service.server.address().port
  await service.stop()
  service = null
  await start(port)
  assert.equal(await service.tick(), 4)
  const inbox = await consolePost(sim + '/inbox')
  const reviewIds = inbox.filter(m => m.content === second.content).map(m => m.messageId).sort()
  assert.deepEqual(reviewIds, [review.id, repeatedReview.id].sort())
  const plain = inbox.find(m => m.messageId === textOnly.id)
  assert.equal(plain.content, '今日练习已完成')
  assert.ok(!plain.route && !plain.params?.openCode)
  const delivered = inbox.find(m => m.messageId === scheduled.id)
  const other = inbox.find(m => m.messageId === review.id)
  assert.equal(other.route, second.route)
  assert.equal(other.content, second.content)
  assert.equal(other.params.day, 'sunday')
  assert.equal(delivered.params.reminderId, scheduled.id)
  assert.equal(delivered.route, request.route)
  assert.equal(delivered.content, request.content)
  assert.equal(delivered.params.lessonId, 3)
  assert.equal((await client.opened(delivered.params.reminderId, delivered.params.openCode)).status, 'opened')
  const summary = await (await fetch(config.origin + '/api/console', { headers: { Cookie: cookie } })).json()
  assert.equal(summary.usage.used, 5)
  assert.deepEqual(summary.deliveries.map(r => r.status).sort(), ['cancelled', 'opened', 'sent', 'sent', 'sent'])
  await client.unsubscribe()
  await assert.rejects(client.remind({ ...request, requestId: 'after-unsubscribe' }), /subscription_required/)
  const preflight = await fetch(config.origin + '/v1/apps/' + app.id + '/reminders', { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
})

test('live startup requires PostgreSQL, HTTPS and its persisted key', async t => {
  const { databaseUrl } = await createTestDatabase(t)
  const env = { DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: 'https://notify.example.com',
    WECHAT_APP_ID: 'wx-test', WECHAT_APP_SECRET: 'dummy', CREDENTIAL_KEY: randomBytes(32).toString('base64') }
  assert.throws(() => readConfig({ ...env, WECHAT_APP_ID: '' }), /WECHAT_APP_ID/)
  assert.throws(() => readConfig({ ...env, DATABASE_URL: undefined }), /DATABASE_URL/)
  assert.throws(() => readConfig({ ...env, PUBLIC_ORIGIN: 'http://notify.example.com' }), /HTTPS/)
  const cfg = readConfig(env)
  const service = await createService(cfg, { worker: false })
  await service.stop()
  await assert.rejects(createService({ ...cfg, key: randomBytes(32) }), /does not match/)
  await assert.rejects(createService(readConfig(env, true)), /mode|demo/i)
})

test('real provider adapter uses each registered agent and verifies Rokid business responses', async () => {
  const vault = credentialVault(randomBytes(32))
  const app = { agent_id: 'glasses-agent', sk_cipher: vault.seal('test-only') }
  const calls = []
  let result = { code: 1, data: { checkResult: true } }
  let status = 200
  const provider = rokidProvider(vault.open, async (url, init) => {
    calls.push({ url, ...init, body: JSON.parse(init.body) })
    return Response.json(result, { status })
  })
  assert.equal(await provider.verify(app, 'account1', 'code'), true)
  assert.deepEqual(calls[0].body, { accountId: 'account1', code: 'code', developerSk: 'test-only' })
  result = { code: 1, data: { success: true } }
  await provider.send(app, 'account1', 'message', 'hello', 'pages/home/index', { reminderId: 'id' })
  assert.equal(calls[1].body.message.agent_id, app.agent_id)
  assert.equal(calls[1].headers.Authorization, 'Bearer test-only')
  assert.deepEqual(calls[1].body.message.tool.parameters.properties, { reminderId: 'id' })
  await provider.send(app, 'account1', 'plain', 'text only', '', {})
  assert.deepEqual(calls[2].body.message, { agent_id: app.agent_id, content: 'text only' })
  for (const [http, payload, retryable, unknown] of [
    [200, { code: 1, data: { success: false } }, false, false],
    [200, { code: 0 }, false, false], [429, {}, true, false], [503, {}, true, true], [200, {}, true, true],
  ]) {
    status = http
    result = payload
    await assert.rejects(provider.send(app, 'a', 'id', 'x', 'pages/index', {}), e =>
      e.retryable === retryable && e.deliveryUnknown === unknown)
  }
})

test('plugin-only HTTP deployment issues a request ID before confirmation and delivers one reminder on replay', async t => {
  const { databaseUrl } = await createTestDatabase(t)
  const env = { PUBLIC_ORIGIN: 'https://stage.example.invalid', DATABASE_URL: databaseUrl,
    CREDENTIAL_KEY: randomBytes(32).toString('base64') }
  const sent = []
  const service = await createService(readConfig(env), { worker: false, fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body)
    assert.ok(url.endsWith('/metis/callback/message'))
    assert.equal(init.headers.Authorization, 'Bearer stage-test-sk')
    sent.push(body)
    return Response.json({ code: 1, data: { success: true } })
  } })
  t.after(() => service.stop())
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + service.server.address().port
  const consoleState = await (await fetch(origin + '/api/console')).json()
  assert.equal(consoleState.user, null)
  assert.equal(consoleState.wechatReady, false)
  const manifest = await (await fetch(origin + '/plugins/lingzhu/ai_plugin.json')).json()
  assert.equal(manifest.api.type, 'openapi')
  assert.equal(manifest.logo_url, env.PUBLIC_ORIGIN + '/brand/tradewind-push.png')
  const logo = await fetch(origin + new URL(manifest.logo_url).pathname)
  assert.equal(logo.status, 200)
  assert.equal(logo.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await logo.arrayBuffer()).subarray(1, 4).toString(), 'PNG')
  const definition = await (await fetch(origin + '/plugins/lingzhu/openapi.yaml')).text()
  assert.ok(definition.split('\n').includes('  - url: ' + env.PUBLIC_ORIGIN))
  const publicTools = ['cancelReminder', 'listReminders', 'prepareReminder', 'scheduleReminder']
  const declaredTools = [...definition.matchAll(/^\s+operationId: (\w+)$/gm)].map(match => match[1])
  assert.deepEqual(declaredTools.sort(), publicTools)
  for (const tool of publicTools) assert.ok(manifest.description_for_model.includes(tool))
  assert.doesNotMatch(manifest.description_for_model, /invokeReminderWorkflow/)
  assert.match(definition, /developerSk:\n\s+type: string\b/)
  assert.match(definition, /- name: developerSk\n\s+in: header\n\s+required: true/)
  for (const [, name] of definition.matchAll(/^\s*- name: (.+)$/gm)) {
    assert.match(name, /^[A-Za-z][A-Za-z0-9]*$/, 'Invalid Lingzhu tool parameter: ' + name)
  }
  assert.doesNotMatch(definition, /^\s+(?:consent|code|ticket):/m)
  assert.doesNotMatch(definition, /^\s*format:\s*(?:password|date-time)\b/m)
  assert.equal(manifest.auth.type, 'none')
  async function invoke(tool, body) {
    const response = await fetch(origin + '/v2/lingzhu/' + tool, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json()
    assert.ok(response.ok, JSON.stringify(data))
    return data
  }
  const agentId = 'demo-agent'
  const prepared = await invoke('prepare', { agentId, operationId: 'todo-1' })
  assert.deepEqual(Object.keys(prepared), ['requestId'])
  const { requestId } = prepared
  assert.ok(requestId)
  assert.equal(await service.tick(), 0)
  const reminder = { agentId, developerSk: 'stage-test-sk', requestId, accountId: 'wearer',
    content: '稍后领取资料', sendAt: new Date().toISOString() }
  const first = await invoke('schedule', reminder)
  const replay = await invoke('schedule', reminder)
  assert.ok(first.id)
  assert.equal(first.requestId, requestId)
  assert.equal(replay.id, first.id)
  assert.equal(replay.requestId, requestId)
  assert.equal(await service.tick(), 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].account_id, 'wearer')
  assert.deepEqual(sent[0].message, { agent_id: agentId, content: reminder.content })
})

async function startLingzhuHttp(t, fetchImpl) {
  const { db, databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ PUBLIC_ORIGIN: 'https://test.example', DATABASE_URL: databaseUrl,
    CREDENTIAL_KEY: randomBytes(32).toString('base64') })
  const service = await createService(config, { worker: false, fetchImpl })
  t.after(() => service.stop())
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + service.server.address().port + '/v2/lingzhu/'
  const developer = 'list-test-developer', other = 'other-test-developer'
  const agentId = 'list-demo'
  const sendAt = '2099-01-01T10:00:00.000Z'
  async function post(tool, body, expected = 200) {
    const r = await fetch(base + tool, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) })
    assert.equal(r.status, expected)
    return r.json()
  }
  async function schedule(agentId, developerSk, accountId, deliveryTime = sendAt) {
    const { requestId } = await post('prepare', { agentId })
    return post('schedule', { agentId, developerSk, requestId, accountId, content: '回顾待办', sendAt: deliveryTime })
  }
  async function list(params, headers = { developerSk: developer }, expected = 200) {
    const r = await fetch(base + 'reminders?' + new URLSearchParams(params),
      { headers })
    assert.match(r.headers.get('Cache-Control') ?? '', /no-store/i)
    assert.equal(r.status, expected)
    return r.json()
  }
  return { db, service, config, post, schedule, list, agentId, developer, other, sendAt }
}

test('GET reminders isolates developers and agents and paginates all or one account across delivery states', async t => {
  const { db, config, schedule, list, agentId, developer, other, sendAt } = await startLingzhuHttp(t)
  const alice = await schedule(agentId, developer, 'alice')
  const bob = await schedule(agentId, developer, 'bob')
  const outside = await schedule(agentId, other, 'alice')
  await schedule('different-agent', developer, 'alice')
  const instant = Date.parse('2026-11-01T00:00:00Z')
  await db.query('UPDATE notify_reminders SET created_at=$1', [instant])
  await db.query("UPDATE notify_reminders SET status='sent' WHERE id=$1", [alice.id])

  const all = await list({ agentId })
  assert.deepEqual(await list({ agentId }, { 'X-Developer-SK': developer }), all)
  assert.deepEqual(await list({ agentId }, { developerSk: developer, 'X-Developer-SK': developer }), all)
  assert.deepEqual(await list({ agentId }, { developerSk: developer, 'X-Developer-SK': other }, 400),
    { error: 'conflicting_developer_sk' })
  assert.equal(all.nextCursor, '')
  assert.deepEqual(all.items.map(r => r.id).sort(), [alice.id, bob.id].sort())
  const aliceItem = { id: alice.id, requestId: alice.requestId, agentId, accountId: 'alice',
    content: '回顾待办', status: 'sent', canCancel: false, createdAt: new Date(instant).toISOString(), sendAt }
  assert.deepEqual(await list({ agentId, accountId: 'alice' }), { items: [aliceItem], nextCursor: '' })
  assert.equal(all.items.find(r => r.id === bob.id).status, 'queued')
  assert.equal(all.items.find(r => r.id === bob.id).canCancel, true)
  assert.deepEqual(await list({ agentId, status: 'sent' }), { items: [aliceItem], nextCursor: '' })
  assert.deepEqual((await list({ agentId, status: 'queued', accountId: 'alice' })).items, [])
  assert.deepEqual((await list({ agentId }, { developerSk: other })).items.map(r => r.id), [outside.id])
  assert.deepEqual(await list({ agentId, accountId: 'nobody' }), { items: [], nextCursor: '' })

  const first = await list({ agentId, limit: '1' })
  assert.ok(first.nextCursor)
  const second = await list({ agentId, limit: '1', cursor: first.nextCursor })
  assert.equal(second.nextCursor, '')
  assert.deepEqual([...first.items, ...second.items], all.items)
  await list({ agentId, status: 'queued', cursor: first.nextCursor }, { developerSk: developer }, 400)
  await list({ agentId, status: 'unknown-status' }, { developerSk: developer }, 400)
  await list({ agentId, accountId: 'alice', cursor: first.nextCursor }, { developerSk: developer }, 400)
  await list({ agentId, cursor: first.nextCursor }, { developerSk: other }, 400)
  await list({ agentId }, {}, 401)
  await list({ agentId, developerSk: developer }, {}, 401)
  await list({ agentId, developerSk: developer }, { developerSk: developer }, 400)
  await list({ agentId, accountId: '' }, { developerSk: developer }, 400)
  await list({ agentId, limit: '101' }, { developerSk: developer }, 400)
  await list({ agentId, cursor: 'not-a-cursor' }, { developerSk: developer }, 400)

  // Console registrations have independent owner IDs and can rotate their encrypted SK.
  await db.query("INSERT INTO users(id,subject,name) VALUES('console-owner','wx:test','Test')")
  await db.query(`UPDATE apps SET owner_id='console-owner' WHERE id=(
    SELECT app_id FROM notify_reminders WHERE id=$1)`, [outside.id])
  assert.deepEqual((await list({ agentId }, { developerSk: other })).items.map(r => r.id), [outside.id])
  await db.query("UPDATE apps SET sk_cipher=$1 WHERE owner_id='console-owner'",
    [credentialVault(config.key).seal(developer)])
  assert.deepEqual((await list({ agentId })).items.map(r => r.id).sort(), [alice.id, bob.id, outside.id].sort())
  assert.deepEqual((await list({ agentId }, { developerSk: other })).items, [])
})

test('cancel matches the original user, agent and developer, hides debug copies and safely replays', async t => {
  const { db, service, list, post, schedule, agentId, developer, sendAt } = await startLingzhuHttp(t, () => {
    assert.fail('a cancelled reminder must never reach the provider')
  })
  const reminder = await schedule(agentId, developer, 'alice')
  const input = { agentId, developerSk: developer, accountId: 'alice', id: reminder.id }
  const cancel = (changes = {}, expected = 200) => post('cancel', { ...input, ...changes }, expected)
  const notFound = { error: 'reminder_not_found' }
  for (const changes of [{ accountId: 'bob' }, { developerSk: 'other-sk' }, { agentId: 'other-agent' }, { id: randomUUID() }]) {
    assert.deepEqual(await cancel(changes, 404), notFound)
  }
  await cancel({ accountId: undefined }, 400)
  await cancel({ accountId: '' }, 400)
  await cancel({ accountId: '""' }, 400)
  await cancel({ developerSk: undefined }, 400)

  const debug = await enqueueAdminDebug({ db, body: async () => ({ requestId: randomUUID(), content: '演示复送' }) }, input.id)
  assert.deepEqual(await cancel({ id: debug.reminder.id }, 404), notFound)
  // Keep the independently submitted debug copy out of the worker verification below.
  await db.query('UPDATE notify_reminders SET next_at=$1 WHERE id=$2', [Date.parse(sendAt), debug.reminder.id])
  await db.query("UPDATE notify_subscriptions SET account_id=$1 WHERE account_id='alice'", [JSON.stringify('alice')])
  await db.query('UPDATE notify_reminders SET next_at=0,attempts=1 WHERE id=$1', [input.id])
  const listed = await list({ agentId, status: 'queued', accountId: 'alice' })
  assert.deepEqual(listed.items.map(r => [r.id, r.canCancel]), [[input.id, true]])
  const result = { id: input.id, status: 'cancelled', sendAt }
  assert.deepEqual(await Promise.all([cancel(), cancel({ accountId: JSON.stringify('alice') })]), [result, result])
  assert.deepEqual(await cancel(), result)
  assert.equal(await service.tick(), 0)
  assert.deepEqual((await list({ agentId, status: 'queued' })).items, [])
  const cancelled = await list({ agentId, status: 'cancelled', accountId: 'alice' })
  assert.deepEqual(cancelled.items.map(r => [r.id, r.canCancel]), [[input.id, false]])
})

test('cancellation rejects a claimed send, completed sends and ambiguous pending retries', async t => {
  const sending = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { db, service, list, post, schedule, agentId, developer } = await startLingzhuHttp(t, async () => {
    sending.resolve()
    await release.promise
    return Response.json({ code: 1, data: { success: true } })
  })
  const immediate = await schedule(agentId, developer, 'alice', new Date().toISOString())
  const ambiguous = await schedule(agentId, developer, 'alice')
  const pending = await schedule(agentId, developer, 'bob')
  await db.query('UPDATE notify_reminders SET attempts=1,unknown_delivery=1 WHERE id=$1', [ambiguous.id])
  const cancel = id => post('cancel', { agentId, developerSk: developer, accountId: 'alice', id }, 409)
  const delivery = service.tick()
  try {
    await Promise.race([sending.promise, delivery.then(() => assert.fail('worker did not claim the due reminder'))])
    assert.deepEqual((await list({ agentId, status: 'sending' })).items.map(r => [r.id, r.canCancel]), [[immediate.id, false]])
    assert.deepEqual(await cancel(immediate.id), { error: 'cannot_cancel' })
    const first = await list({ agentId, status: 'queued', limit: '1' })
    assert.ok(first.nextCursor)
    await list({ agentId, cursor: first.nextCursor }, { developerSk: developer }, 400)
    const second = await list({ agentId, status: 'queued', cursor: first.nextCursor, limit: '1' })
    assert.equal(second.nextCursor, '')
    const items = [...first.items, ...second.items]
    assert.deepEqual(items.map(r => r.id).sort(), [pending.id, ambiguous.id].sort())
    assert.equal(items.find(r => r.id === ambiguous.id).canCancel, false)
    assert.deepEqual(await cancel(ambiguous.id), { error: 'cannot_cancel' })
  } finally {
    release.resolve()
    await delivery
  }
  assert.deepEqual(await cancel(immediate.id), { error: 'cannot_cancel' })
  assert.deepEqual((await list({ agentId, status: 'sent' })).items.map(r => r.id), [immediate.id])
})
