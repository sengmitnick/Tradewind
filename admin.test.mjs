import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { createService, readConfig } from './server.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const origin = 'https://tradewind.test'
const operator = 'test-only-operator-token-' + randomUUID()
const sk = 'test-developer-secret'
const recipient = 'rokid-account-not-for-display-12345'
const sendAt = '2099-06-01T12:00:00.000Z'
const originalContent = '明天的课程提醒'

async function fixture(t, { token = operator, upstreamStatus = 200 } = {}) {
  const { db, databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: origin,
    CREDENTIAL_KEY: randomBytes(32).toString('base64'), ADMIN_TOKEN: token })
  const sent = []
  const service = await createService(config, { worker: false, fetchImpl: async (url, init) => {
    assert.equal(new URL(url).pathname, '/metis/callback/message')
    assert.equal(init.headers.Authorization, 'Bearer ' + sk)
    sent.push(JSON.parse(init.body))
    return Response.json({ code: 1, data: { success: true } }, { status: upstreamStatus })
  } })
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve))
  t.after(() => service.stop())
  const base = 'http://127.0.0.1:' + service.server.address().port
  async function api(path, { body, headers } = {}) {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + operator, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() }
  }
  async function schedule(overrides = {}) {
    const input = { agentId: 'lesson-agent', accountId: recipient, developerSk: sk, content: originalContent,
      route: 'pages/lesson', parameters: { internal: 'private-task-metadata' }, sendAt, ...overrides }
    const prepared = await api('/v2/lingzhu/prepare', { body: { agentId: input.agentId } })
    assert.equal(prepared.status, 200)
    const result = await api('/v2/lingzhu/schedule', { body: { ...input, requestId: prepared.data.requestId } })
    assert.equal(result.status, 200)
    return result.data.id
  }
  function debug(source, payload, headers) {
    return api('/api/admin/queue/' + source + '/debug', { body: payload, headers: { Origin: origin, ...headers } })
  }
  function queue(view) { return api('/api/admin/queue?view=' + view) }
  return { db, sent, service, base, api, schedule, debug, queue }
}

test('admin page and APIs are disabled without an operator token', async t => {
  const { base, api, queue, debug } = await fixture(t, { token: '' })
  assert.equal((await fetch(base + '/admin')).status, 404)
  assert.equal((await fetch(base + '/admin/login')).status, 404)
  assert.equal((await queue('pending')).status, 404)
  assert.equal((await api('/api/admin/usage')).status, 404)
  assert.equal((await debug(randomUUID(), { requestId: randomUUID(), content: '测试' })).status, 404)
})

test('operator pages stay private and the browser session can be closed', async t => {
  const { base } = await fixture(t)
  const paths = ['/admin', '/admin/', '/admin.js', '/admin.css']
  for (const path of paths) {
    const anonymous = await fetch(base + path)
    assert.equal(anonymous.status, 404)
    assert.deepEqual(await anonymous.json(), { error: 'not_found' })
  }
  const state = await (await fetch(base + '/api/console')).json()
  assert.equal(Object.hasOwn(state, 'adminEnabled'), false)
  const login = await fetch(base + '/admin/login')
  assert.equal(login.status, 200)
  assert.equal(login.headers.get('x-robots-tag'), 'noindex')
  async function signIn(token, source = origin) {
    return fetch(base + '/admin/login', { method: 'POST', headers: { Origin: source },
      body: new URLSearchParams({ token }), redirect: 'manual' })
  }
  assert.equal((await signIn(operator, 'https://another.test')).status, 403)
  const denied = await signIn('invalid')
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.has('set-cookie'), false)
  const allowed = await signIn(operator)
  assert.equal(allowed.status, 303)
  assert.equal(allowed.headers.get('location'), '/admin')
  const setCookie = allowed.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly; SameSite=Strict;/)
  assert.match(setCookie, /; Secure/)
  assert.ok(!setCookie.includes(operator))
  const Cookie = setCookie.split(';')[0]
  for (const path of [...paths, '/api/admin/usage']) {
    assert.equal((await fetch(base + path, { headers: { Cookie } })).status, 200)
  }
  const write = await fetch(base + '/api/admin/queue/' + randomUUID() + '/debug',
    { method: 'POST', headers: { Cookie, 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(write.status, 403)
  const logout = await fetch(base + '/admin/logout', { method: 'POST', redirect: 'manual', headers: { Origin: origin, Cookie } })
  assert.equal(logout.status, 303)
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
  assert.equal((await fetch(base + '/admin', { headers: { Cookie } })).status, 404)
  assert.equal((await fetch(base + '/api/admin/usage', { headers: { Cookie } })).status, 401)
})

test('admin queue requires operator authorization, rejects cross-origin writes and paginates safe records', async t => {
  const { api, schedule, debug, queue, db } = await fixture(t)
  const first = await schedule()
  const second = await schedule({ sendAt: '2099-06-02T12:00:00Z', accountId: 'second-rokid-recipient' })
  const payload = { requestId: randomUUID(), content: '测试' }
  for (const token of ['', 'Bearer ' + sk]) {
    assert.equal((await api('/api/admin/queue?view=pending', { headers: { Authorization: token } })).status, 401)
    assert.equal((await api('/api/admin/usage', { headers: { Authorization: token } })).status, 401)
    assert.equal((await debug(first, payload, { Authorization: token })).status, 401)
  }
  assert.equal((await debug(first, payload, { Origin: 'https://another.test' })).status, 403)
  assert.deepEqual((await queue('debug')).data.items, [])
  const initial = await api('/api/admin/queue?view=pending&limit=1')
  assert.equal(initial.status, 200)
  const { items, nextCursor } = initial.data
  assert.equal(items.length, 1)
  assert.equal(items[0].id, first)
  assert.equal(items[0].content, originalContent)
  assert.equal(items[0].agentId, 'lesson-agent')
  assert.equal(items[0].sendAt, sendAt)
  assert.ok(items[0].accountMask)
  assert.ok(nextCursor)
  const next = await api('/api/admin/queue?view=pending&limit=1&cursor=' + encodeURIComponent(nextCursor))
  assert.deepEqual(next.data.items.map(row => row.id), [second])
  assert.equal(next.data.nextCursor, '')
  const { rows: [sensitive] } = await db.query(`SELECT s.token_hash,a.sk_cipher,r.open_code,r.request_id
    FROM notify_reminders r JOIN notify_subscriptions s ON s.id=r.subscription_id
    JOIN apps a ON a.id=r.app_id WHERE r.id=$1`, [first])
  for (const value of [recipient, sk, 'private-task-metadata', ...Object.values(sensitive)]) {
    assert.ok(value && !JSON.stringify(initial.data).includes(value))
  }
})

test('concurrent operator retries send one independent plain-text notification to the original recipient', async t => {
  const { api, db, sent, service, debug, schedule, queue } = await fixture(t)
  const source = await schedule()
  const original = async () => (await db.query('SELECT * FROM notify_reminders WHERE id=$1', [source])).rows[0]
  const before = await original()
  const payload = { requestId: randomUUID(), content: '请确认眼镜上能看到这条测试通知' }
  const [a, b] = await Promise.all([debug(source, payload), debug(source, payload)])
  assert.deepEqual([a.status, b.status].sort(), [200, 201])
  assert.equal(a.data.id, b.data.id)
  assert.notEqual(a.data.id, source)
  assert.equal((await debug(source, { ...payload, content: '改了文案' })).status, 409)
  assert.equal((await debug(a.data.id, { ...payload, requestId: randomUUID() })).status, 404)
  await Promise.all([service.tick(), service.tick()])
  assert.deepEqual(sent, [{ message_id: a.data.id, account_id: recipient,
    message: { agent_id: 'lesson-agent', content: payload.content } }])
  const replay = await debug(source, payload)
  assert.equal(replay.status, 200)
  assert.equal(replay.data.id, a.data.id)
  await service.tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(await original(), before)
  assert.deepEqual((await db.query('SELECT used FROM notify_quota')).rows, [{ used: 1 }])
  const history = (await queue('debug')).data.items
  assert.equal(history.length, 1)
  assert.equal(history[0].sourceId, source)
  assert.equal(history[0].status, 'sent')
  assert.equal(history[0].attempts, 1)
  assert.deepEqual((await queue('pending')).data.items.map(row => row.id), [source])
  const developerList = await api('/v2/lingzhu/reminders?agentId=lesson-agent', { headers: { 'x-developer-sk': sk } })
  assert.deepEqual(developerList.data.items.map(row => row.id), [source])
})

test('ambiguous debug delivery is recorded once and never automatically repeated', async t => {
  const { debug, queue, service, schedule, sent } = await fixture(t, { upstreamStatus: 503 })
  const source = await schedule()
  const payload = { requestId: randomUUID(), content: '一次性调试' }
  assert.equal((await debug(source, payload)).status, 201)
  await service.tick()
  assert.equal((await debug(source, payload)).status, 200)
  await service.tick()
  const history = (await queue('debug')).data.items
  assert.equal(history.length, 1)
  assert.equal(history[0].status, 'uncertain')
  assert.equal(history[0].attempts, 1)
  assert.equal(sent.length, 1)
})

test('an expired in-flight debug lease becomes uncertain without a second provider call', async t => {
  const { db, debug, queue, service, schedule, sent } = await fixture(t)
  const source = await schedule()
  const { data } = await debug(source, { requestId: randomUUID(), content: '模拟投递进程中断' })
  await db.query(`UPDATE notify_reminders SET status='sending',attempts=1,lease='previous-process',lease_until=0
    WHERE id=$1`, [data.id])
  await service.tick()
  const [record] = (await queue('debug')).data.items
  assert.equal(record.id, data.id)
  assert.equal(record.status, 'uncertain')
  assert.equal(record.attempts, 1)
  assert.equal(sent.length, 0)
})

test('unsubscribe blocks new debug sends and cancels an already queued debug notification', async t => {
  const { api, debug, db, service, schedule, sent, queue } = await fixture(t)
  const source = await schedule()
  const body = { requestId: randomUUID(), content: '测试提醒' }
  assert.equal((await debug(source, body)).status, 201)
  const { rows: [row] } = await db.query('SELECT app_id,subscription_id FROM notify_reminders WHERE id=$1', [source])
  const deviceToken = randomBytes(32).toString('base64url')
  await db.query('UPDATE notify_subscriptions SET token_hash=$1 WHERE id=$2',
    [createHash('sha256').update(deviceToken).digest('hex'), row.subscription_id])
  const revoked = await api('/v1/apps/' + row.app_id + '/unsubscribe', {
    body: {}, headers: { Authorization: 'Bearer ' + deviceToken },
  })
  assert.equal(revoked.status, 200)
  const blocked = await debug(source, { ...body, requestId: randomUUID() })
  assert.equal(blocked.status, 409)
  await service.tick()
  assert.equal(sent.length, 0)
  assert.deepEqual((await queue('debug')).data.items.map(item => item.status), ['cancelled'])
})

test('operator monthly usage groups unique business bookings and excludes debug sends and other months', async t => {
  const { api, schedule, debug, db } = await fixture(t)
  const id = await schedule()
  const { rows: [record] } = await db.query(`SELECT a.owner_id,a.id AS app_id,r.request_id,r.created_at
    FROM apps a JOIN notify_reminders r ON r.app_id=a.id WHERE r.id=$1`, [id])
  const month = new Date(Number(record.created_at)).toISOString().slice(0, 7)
  const replay = await api('/v2/lingzhu/schedule', { body: { agentId: 'lesson-agent', accountId: recipient,
    developerSk: sk, content: originalContent, route: 'pages/lesson', parameters: { internal: 'private-task-metadata' },
    sendAt, requestId: record.request_id } })
  assert.equal(replay.data.id, id)
  await schedule({ agentId: 'another-agent' })
  await schedule({ agentId: 'another-agent' })
  await schedule({ developerSk: 'other-developer-secret', agentId: 'third' })
  assert.equal((await debug(id, { requestId: randomUUID(), content: '调试' })).status, 201)
  const usage = await api('/api/admin/usage?month=' + month)
  assert.equal(usage.status, 200)
  const { topApps, ...totals } = usage.data
  assert.deepEqual(totals, { month, created: 4, developers: 2, apps: 3 })
  assert.equal(topApps.length, 3)
  assert.deepEqual(topApps[0], { appId: topApps[0].appId, appName: '信风推送 · 灵珠', agentId: 'another-agent',
    source: 'lingzhu', created: 2, ownerSuffix: record.owner_id.slice(-8) })
  assert.equal(topApps.find(app => app.agentId === 'lesson-agent').appId, record.app_id)
  for (const value of [recipient, sk, record.request_id, originalContent, record.owner_id]) {
    assert.ok(!JSON.stringify(usage.data).includes(value))
  }
  assert.deepEqual((await api('/api/admin/usage?month=2000-12')).data,
    { month: '2000-12', created: 0, developers: 0, apps: 0, topApps: [] })
  for (const value of ['2026-00','2026-13','invalid']) {
    assert.equal((await api('/api/admin/usage?month=' + value)).status, 400)
  }
})
