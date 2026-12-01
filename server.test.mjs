import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './test-support/postgres.mjs'
import { randomBytes } from 'node:crypto'
import { createService, readConfig } from './server.mjs'
import { credentialVault, rokidProvider } from './provider.mjs'
import { createNotifyClient } from './sdk/notify.js'
import { submitTask } from './examples/tradewind-todo/src/lib/todo.js'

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

test('plugin-only HTTP deployment verifies a glasses account and delivers one reminder on replay', async t => {
  const { databaseUrl } = await createTestDatabase(t)
  const env = { PUBLIC_ORIGIN: 'https://stage.example.invalid', DATABASE_URL: databaseUrl,
    CREDENTIAL_KEY: randomBytes(32).toString('base64') }
  const sent = []
  const service = await createService(readConfig(env), { worker: false, fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body)
    if (url.endsWith('/checkAccountCode')) {
      assert.deepEqual(body, { accountId: 'wearer', code: 'one-time-proof', developerSk: 'stage-test-sk' })
      return Response.json({ code: 1, data: { checkResult: true } })
    }
    assert.ok(url.endsWith('/metis/callback/message'))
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
  const definition = await (await fetch(origin + '/plugins/lingzhu/openapi.yaml')).text()
  assert.ok(definition.includes(env.PUBLIC_ORIGIN))
  assert.equal(manifest.auth.type, 'none')
  async function invoke(tool, body) {
    const response = await fetch(origin + '/v1/lingzhu/' + tool, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json()
    assert.ok(response.ok, JSON.stringify(data))
    return data
  }
  let task = { operationId: 'todo-1', content: '稍后领取资料', sendAt: new Date().toISOString() }
  let dropFirst = true
  const fromGlasses = () => submitTask({
    task, account: { accountId: 'wearer', code: 'one-time-proof' }, save: saved => { task = saved },
    invoke: async (tool, input) => {
      assert.equal(input.developerSk, undefined)
      assert.equal(input.agentId, undefined)
      // These constants belong to the developer's private Lingzhu nodes.
      const params = { ...input, agentId: 'demo-agent' }
      if (tool === 'prepare') params.developerSk = 'stage-test-sk'
      const reply = await invoke(tool, params)
      if (tool === 'schedule' && dropFirst) {
        dropFirst = false
        throw Error('dropped workflow response')
      }
      return reply
    },
  })
  await assert.rejects(fromGlasses(), /dropped workflow response/)
  const originalId = task.requestId
  assert.ok(originalId)
  await fromGlasses()
  assert.equal(task.requestId, originalId)
  assert.ok(task.reminderId)
  assert.equal(await service.tick(), 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].account_id, 'wearer')
  assert.deepEqual(sent[0].message, { agent_id: 'demo-agent', content: task.content })
})
