import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import { createTestDatabase } from './test-support/postgres.mjs'
import { initConsole } from './console.mjs'
import { initNotify, handleNotify, tick, usage, deliveries } from './notify.mjs'

const reminder = { content: 'Activity starts soon', route: 'pages/activity/detail' }

async function setup(t, quota = 100) {
  const { db, databaseUrl } = await createTestDatabase(t)
  await initConsole(db)
  await db.query(`
    INSERT INTO users (id, subject, name) VALUES ('one','dev-one','One'), ('two','dev-two','Two');
    INSERT INTO apps (id,owner_id,agent_id,sk_cipher,name) VALUES
      ('alpha','one','ra','a','Alpha'), ('beta','one','rb','b','Beta'), ('gamma','two','rc','c','Gamma');
  `)
  await initNotify(db)
  const sent = []
  const provider = {
    async verify(_app, _account, code) { return code === 'rokid-proof' },
    async send(app, account, id, content, route, params) { sent.push({ app: app.id, account, id, content, route, params }) },
  }
  const ctx = { db, config: { monthlyQuota: quota }, provider }
  async function post(app, action, data = {}, token) {
    let reply
    const handled = await handleNotify({
      ...ctx,
      req: { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {}, socket: { remoteAddress: 'local' } },
      url: new URL('https://test/v1/apps/' + app + '/' + action), body: async () => data,
      json(status, json) { reply = { status, ...json } },
    })
    assert.equal(handled, true)
    return reply
  }
  const grant = (app, account = 'u') => post(app, 'subscriptions', { accountId: account, code: 'rokid-proof', consent: true })
  async function enroll(app, account = 'u') {
    return (await grant(app, account)).subscriptionToken
  }
  return { ctx, post, grant, enroll, sent, databaseUrl }
}

test('consent and upstream verification directly issue a rotating app-scoped token without sending or reserving quota', async t => {
  const { ctx, post, grant, sent } = await setup(t, 1)
  const input = { accountId: 'u', code: 'rokid-proof', consent: true }
  await assert.rejects(post('alpha', 'subscriptions', { ...input, consent: false }), { code: 'consent_required' })
  await assert.rejects(post('alpha', 'subscriptions', { ...input, code: 'bad' }), { status: 403 })
  const { subscriptionToken, status, ...other } = await grant('alpha')
  assert.equal(status, 200)
  assert.deepEqual(other, {})
  assert.match(subscriptionToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(sent.length, 0)
  assert.equal((await usage(ctx.db, 'one', 1)).used, 0)
  await assert.rejects(post('beta', 'reminders', { ...reminder, requestId: 'x' }, subscriptionToken), { status: 401 })
  const original = await post('alpha', 'reminders', { ...reminder, requestId: 'x' }, subscriptionToken)
  const rotated = await grant('alpha')
  assert.notEqual(rotated.subscriptionToken, subscriptionToken)
  await assert.rejects(post('alpha', 'reminders', { ...reminder, requestId: 'x' }, subscriptionToken), { status: 401 })
  const replay = await post('alpha', 'reminders', { ...reminder, requestId: 'x' }, rotated.subscriptionToken)
  assert.equal(replay.id, original.id)
  assert.equal((await usage(ctx.db, 'one', 1)).used, 1)
})

test('idempotent concurrent creation, per-request snapshot, scoped cancellation, and shared owner quota', async t => {
  const { ctx, post, enroll, sent } = await setup(t, 2)
  const a = await enroll('alpha')
  const b = await enroll('beta')
  const data = { ...reminder, requestId: 'event', parameters: { session: 10 }, accountId: 'other' }
  const pair = await Promise.all([post('alpha', 'reminders', data, a), post('alpha', 'reminders', data, a)])
  assert.deepEqual(pair.map(r => r.status === 'queued'), [true, true])
  assert.equal(pair[0].id, pair[1].id)
  const id = pair[0].id
  await assert.rejects(post('alpha', 'reminders', { ...data, sendAt: new Date().toISOString() }, a), { status: 409 })
  await assert.rejects(post('beta', 'reminders/' + id + '/cancel', {}, b), { status: 404 })
  const future = await post('beta', 'reminders', { ...reminder, requestId: 'event', sendAt: '2099-01-01T12:22:00Z' }, b)
  await assert.rejects(post('alpha', 'reminders', { ...reminder, requestId: 'over quota' }, a), { status: 429 })
  assert.equal((await usage(ctx.db, 'two', 2)).used, 0)
  assert.equal(await tick(ctx), 1)
  const { openCode } = sent.at(-1).params
  assert.match(openCode, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(sent.at(-1), { app: 'alpha', account: 'u', id, ...reminder, params: { session: 10, reminderId: id, openCode } })
  assert.ok(!JSON.stringify([pair, (await deliveries(ctx.db, 'one'))]).includes(openCode))
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', {}, a), { status: 400 })
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', { openCode: id }, a), { status: 403 })
  await assert.rejects(post('beta', 'reminders/' + id + '/opened', { openCode }, b), { status: 404 })
  const opened = await post('alpha', 'reminders/' + id + '/opened', { openCode }, a)
  assert.equal(opened.status, 'opened')
  assert.equal((await post('alpha', 'reminders/' + id + '/opened', { openCode }, a)).status, 'opened')
  assert.equal((await post('beta', 'reminders/' + future.id + '/cancel', {}, b)).status, 'cancelled')
  assert.equal((await usage(ctx.db, 'one', 2)).used, 2)
  assert.equal((await deliveries(ctx.db, 'two')).length, 0)
  assert.equal((await deliveries(ctx.db, 'one')).length, 2)
})

test('in-flight send cannot be claimed twice and opened event survives its completion', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { ...reminder, requestId: '1' }, token)
  const wait = Promise.withResolvers()
  const claimed = Promise.withResolvers()
  let receipt
  ctx.provider.send = (_app, _account, _id, _content, _route, params) => {
    receipt = params
    claimed.resolve()
    return wait.promise
  }
  const firstTick = tick(ctx)
  await claimed.promise
  assert.equal(await tick(ctx), 0)
  await post('alpha', 'reminders/' + id + '/opened', receipt, token)
  wait.resolve()
  assert.equal(await firstTick, 1)
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'opened')
})

test('worker reclaims expired leases, uses a stable message ID and honors permanent failures', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { ...reminder, requestId: 'event' }, token)
  await ctx.db.query("UPDATE notify_reminders SET status='sending',attempts=1,lease='old',lease_until=0 WHERE id=$1", [id])
  const attempts = []
  ctx.provider.send = async (_app, _account, id, _content, _route, params) => {
    attempts.push({ id, params })
    throw Object.assign(new Error('simulated'), { retryable: attempts.length === 1, deliveryUnknown: false })
  }
  assert.equal(await tick(ctx), 1)
  assert.equal(await tick(ctx), 0)
  await ctx.db.query('UPDATE notify_reminders SET next_at=0 WHERE id=$1', [id])
  assert.equal(await tick(ctx), 1)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].id, id)
  assert.deepEqual(attempts[0], attempts[1])
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'uncertain')
  await post('alpha', 'reminders/' + id + '/opened', attempts[0].params, token)
  assert.equal((await deliveries(ctx.db, 'one'))[0].attempts, 3)
  assert.equal((await usage(ctx.db, 'one', 100)).used, 1)
})

test('unsubscribe revokes the token and cancels pending reminders', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  await post('alpha', 'reminders', { ...reminder, requestId: 'now' }, token)
  await post('alpha', 'unsubscribe', {}, token)
  await assert.rejects(post('alpha', 'reminders', { ...reminder, requestId: 'again' }, token), { status: 401 })
  assert.equal(await tick(ctx), 0)
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'cancelled')
})

test('repeat binding is bounded when proof is valid and when proof fails', async t => {
  const { post, enroll, sent } = await setup(t)
  for (let n = 0; n < 6; n++) await enroll('alpha')
  await assert.rejects(enroll('alpha'), { status: 429 })
  assert.equal(sent.length, 0)
  const bad = { accountId: 'v', code: 'bad', consent: true }
  for (let n = 0; n < 6; n++) await assert.rejects(post('beta', 'subscriptions', bad), { status: 403 })
  await assert.rejects(post('beta', 'subscriptions', bad), { status: 429 })
})

test('unsubscribing during a send prevents requeue even if the account re-enrolls before the response', async t => {
  const { ctx, post, enroll, sent } = await setup(t)
  const token = await enroll('alpha')
  await post('alpha', 'reminders', { ...reminder, requestId: 'old' }, token)
  const pending = Promise.withResolvers()
  const normalSend = ctx.provider.send
  const claimed = Promise.withResolvers()
  ctx.provider.send = () => {
    claimed.resolve()
    return pending.promise
  }
  const sending = tick(ctx)
  await claimed.promise
  await post('alpha', 'unsubscribe', {}, token)
  ctx.provider.send = normalSend
  const replacement = await enroll('alpha')
  assert.notEqual(replacement, token)
  pending.reject(Object.assign(new Error('upstream timeout'), { retryable: true }))
  await sending
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'cancelled')
  assert.equal(sent.length, 0)
})

test('failed and cancelled deliveries reject valid open codes and a timeout receipt can stop a retry', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  const captured = new Map()
  let failure = { deliveryUnknown: false, retryable: false }
  ctx.provider.send = async (_app, _account, id, _content, _route, params) => {
    captured.set(id, params)
    throw Object.assign(new Error('simulated'), failure)
  }
  const schedule = requestId => post('alpha', 'reminders', { ...reminder, requestId }, token)
  const opened = id => post('alpha', 'reminders/' + id + '/opened', captured.get(id), token)
  const definite = await schedule('definite')
  await tick(ctx)
  assert.equal((await schedule('definite')).status, 'failed')
  await assert.rejects(opened(definite.id), { status: 409 })
  failure = { deliveryUnknown: false, retryable: true }
  const rejected = await schedule('rateLimited')
  await tick(ctx)
  await assert.rejects(opened(rejected.id), { status: 409 })
  failure = { deliveryUnknown: true, retryable: true }
  const cancelled = await schedule('cancelAfterTimeout')
  await tick(ctx)
  await post('alpha', 'reminders/' + cancelled.id + '/cancel', {}, token)
  await assert.rejects(opened(cancelled.id), { status: 409 })
  const timeout = await schedule('timeout')
  await tick(ctx)
  assert.equal((await opened(timeout.id)).status, 'opened')
  assert.equal((await schedule('timeout')).status, 'opened')
})

test('upstream verification is scoped to the registered app credentials and a rejected app cannot issue a subscription', async t => {
  const { ctx, post, sent } = await setup(t)
  ctx.provider.verify = async (app, account, code) => app.sk_cipher === 'a' && account === 'u' && code === 'proof-a'
  const input = { accountId: 'u', code: 'proof-a', consent: true }
  await assert.rejects(post('beta', 'subscriptions', input), { status: 403 })
  const { subscriptionToken } = await post('alpha', 'subscriptions', input)
  await assert.rejects(post('beta', 'reminders', { ...reminder, requestId: 'x' }, subscriptionToken), { status: 401 })
  assert.equal(sent.length, 0)
  assert.equal((await usage(ctx.db, 'one', 100)).used, 0)
})

test('lost final lease is uncertain after recovery and can only be resolved by its original receipt', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { ...reminder, requestId: 'final' }, token)
  // Model three previously rejected attempts before the fourth one is claimed.
  await ctx.db.query('UPDATE notify_reminders SET attempts=3 WHERE id=$1', [id])
  const wait = Promise.withResolvers()
  const claimed = Promise.withResolvers()
  let receipt
  ctx.provider.send = (_app, _account, _id, _content, _route, params) => {
    receipt = params
    claimed.resolve()
    return wait.promise
  }
  const attempt = tick(ctx)
  await claimed.promise
  await ctx.db.query('UPDATE notify_reminders SET lease_until=0 WHERE id=$1', [id])
  assert.equal(await tick(ctx), 0)
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'uncertain')
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', { openCode: 'incorrect' }, token), { status: 403 })
  assert.equal((await post('alpha', 'reminders/' + id + '/opened', receipt, token)).status, 'opened')
  wait.resolve()
  assert.equal(await attempt, 1)
  assert.equal((await deliveries(ctx.db, 'one'))[0].status, 'opened')
})

test('per-message content, route, ordering-independent parameters and time are enforced with one idempotency key', async t => {
  const { ctx, post, enroll, sent } = await setup(t)
  const token = await enroll('alpha')
  const data = { ...reminder, requestId: 'payload', sendAt: '2020-01-01T00:00:00Z',
    parameters: { itemId: 'it-3', detail: [{ visible: true, values: [2, 1] }], extra: null } }
  const create = changes => post('alpha', 'reminders', { ...data, ...changes }, token)
  const first = await create({})
  const same = await create({ sendAt: '2020-01-01T08:00:00+08:00',
    parameters: { extra: null, detail: [{ values: [2, 1], visible: true }], itemId: 'it-3' } })
  assert.equal(same.id, first.id)
  for (const change of [{ parameters: {} }, { content: 'Another message' }, { route: 'pages/other' }, { sendAt: undefined }]) {
    await assert.rejects(create(change), { code: 'idempotency_conflict' })
  }
  assert.equal(await tick(ctx), 1)
  const message = sent.at(-1)
  assert.equal(message.content, data.content)
  assert.equal(message.route, data.route)
  assert.deepEqual(message.params, { ...data.parameters, reminderId: first.id, openCode: message.params.openCode })
  assert.equal((await usage(ctx.db, 'one', 100)).used, 1)
})

test('invalid payloads reserve no quota and cannot replace provider navigation metadata', async t => {
  const { ctx, post, enroll } = await setup(t)
  const token = await enroll('alpha')
  const request = { ...reminder, requestId: 'validation' }
  const send = change => post('alpha', 'reminders', { ...request, ...change }, token)
  for (const content of [undefined, '', '   ', false, 'a'.repeat(257)]) {
    await assert.rejects(send({ content }), { code: 'invalid_content' })
  }
  for (const route of [false, 'https://other.test/', '../pages/home', 'pages/%2e%2e/a', 'pages/home#alert']) {
    await assert.rejects(send({ route }), { code: 'invalid_route' })
  }
  const invalid = [null, [], 'business', { long: '测'.repeat(700) }, { illegal: Infinity }]
  for (const key of ['openCode', 'reminderId', '__proto__', 'prototype', 'constructor']) {
    invalid.push({ [key]: 'custom' })
  }
  for (const parameters of invalid) await assert.rejects(send({ parameters }), { code: 'invalid_parameters' })
  assert.equal((await usage(ctx.db, 'one', 100)).used, 0)
  assert.equal((await send({ parameters: { challengeId: 'business-id', confirmationCode: 'business-code' } })).status, 'queued')
})

test('repeated schema initialization preserves queued messages and subscription tokens', async t => {
  const { ctx, post, enroll, sent } = await setup(t)
  const token = await enroll('alpha')
  const old = await post('alpha', 'reminders', { ...reminder, requestId: 'legacy' }, token)
  await initNotify(ctx.db)
  await initNotify(ctx.db)
  assert.equal(await tick(ctx), 1)
  const message = sent.at(-1)
  assert.deepEqual(message, { app: 'alpha', account: 'u', id: old.id, ...reminder,
    params: { reminderId: old.id, openCode: message.params.openCode } })
  assert.equal((await post('alpha', 'reminders/' + old.id + '/opened', message.params, token)).status, 'opened')
})

test('text-only reminder is delivered after restart without navigation or an opened receipt', async t => {
  const { ctx, post, enroll, sent, databaseUrl } = await setup(t)
  const token = await enroll('alpha')
  const data = { requestId: 'break', content: '该休息一下了', sendAt: '2026-01-01T01:00:00Z' }
  const schedule = change => post('alpha', 'reminders', { ...data, ...change }, token)
  await assert.rejects(schedule({ parameters: { taskId: 1 } }), { status: 400, code: 'parameters_require_route' })
  const first = await schedule({})
  for (const route of ['', null, undefined]) {
    assert.equal((await schedule({ route, parameters: {} })).id, first.id)
  }
  await assert.rejects(schedule({ route: 'pages/task' }), { status: 409, code: 'idempotency_conflict' })
  await schedule({ requestId: 'with-page', route: 'pages/task', sendAt: '2099-01-01T00:00:00Z' })
  await assert.rejects(schedule({ requestId: 'with-page', sendAt: '2099-01-01T00:00:00Z' }), { status: 409, code: 'idempotency_conflict' })
  const restored = new pg.Pool({ connectionString: databaseUrl })
  t.after(() => restored.end())
  ctx.db = restored
  await initNotify(restored)
  assert.equal(await tick(ctx), 1)
  assert.deepEqual(sent.at(-1), { app: 'alpha', account: 'u', id: first.id, content: data.content, route: '', params: {} })
  for (const payload of [{}, { openCode: first.id }]) {
    await assert.rejects(post('alpha', 'reminders/' + first.id + '/opened', payload, token), { status: 409, code: 'open_not_supported' })
  }
  assert.equal((await schedule({})).status, 'sent')
  assert.equal((await usage(restored, 'one', 100)).used, 2)
})

test('every reminder requires a nonblank requestId before it can enter the queue or consume quota', async t => {
  const { ctx, post, enroll } = await setup(t, 3)
  const token = await enroll('alpha')
  const body = { content: '喝水' }
  const send = data => post('alpha', 'reminders', data, token)
  for (const fields of [{}, { requestId: null }, { requestId: '' }, { requestId: '   ' }]) {
    await assert.rejects(send({ ...body, ...fields }), { status: 400, code: 'request_id_required' })
  }
  assert.equal((await usage(ctx.db, 'one', 3)).used, 0)
  assert.equal(await tick(ctx), 0)
  const valid = { ...body, requestId: 'water-break-1' }
  assert.equal((await send(valid)).id, (await send(valid)).id)
  assert.equal((await usage(ctx.db, 'one', 3)).used, 1)
})

test('simultaneous requests from different apps cannot overspend their shared quota', async t => {
  const { ctx, post, enroll } = await setup(t, 1)
  const [a, b] = await Promise.all([enroll('alpha'), enroll('beta')])
  const results = await Promise.allSettled([
    post('alpha', 'reminders', { ...reminder, requestId: 'a' }, a),
    post('beta', 'reminders', { ...reminder, requestId: 'b' }, b),
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.deepEqual(results.filter(r => r.status === 'rejected').map(r => r.reason.status), [429])
  assert.equal((await usage(ctx.db, 'one', 1)).used, 1)
  assert.equal((await deliveries(ctx.db, 'one')).length, 1)
})
