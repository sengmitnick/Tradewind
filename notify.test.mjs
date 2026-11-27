import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { initNotify, handleNotify, tick, usage, deliveries } from './notify.mjs'

function setup(t, quota = 100) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE apps(id TEXT PRIMARY KEY,owner_id TEXT,agent_id TEXT,sk_cipher TEXT,route TEXT,content TEXT,name TEXT);
    INSERT INTO apps VALUES ('alpha','one','ra','a','pages/start','A reminder','Alpha'),
      ('beta','one','rb','b','pages/home','B reminder','Beta'),
      ('gamma','two','rc','c','pages/main','C reminder','Gamma')
  `)
  initNotify(db)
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
    const result = await grant(app, account)
    const { params } = sent.findLast(call => call.id === result.challengeId)
    return (await post(app, 'confirm', params)).subscriptionToken
  }
  return { ctx, post, grant, enroll, sent }
}

test('device must verify, receive the app-specific challenge and confirm before its token is issued', async t => {
  const { ctx, post, grant, sent } = setup(t)
  await assert.rejects(post('alpha', 'subscriptions', { accountId: 'u', code: 'bad', consent: true }), { status: 403 })
  assert.equal(sent.length, 0)
  const { challengeId, ...result } = await grant('alpha')
  assert.deepEqual(result, { status: 202 })
  assert.deepEqual(await grant('alpha'), { status: 202, challengeId })
  assert.equal(sent.length, 1)
  const { params } = sent[0]
  assert.equal(params.challengeId, challengeId)
  assert.notEqual(params.confirmationCode, challengeId)
  await assert.rejects(post('beta', 'confirm', params), { status: 403 })
  await assert.rejects(post('alpha', 'confirm', { challengeId, confirmationCode: 'invalid' }), { status: 403 })
  const { subscriptionToken } = await post('alpha', 'confirm', params)
  await assert.rejects(post('alpha', 'confirm', params), { status: 403 })
  await assert.rejects(post('beta', 'reminders', { requestId: 'x' }, subscriptionToken), { status: 401 })
  const newChallenge = await grant('alpha')
  assert.notEqual(newChallenge.challengeId, challengeId)
  await post('alpha', 'reminders', { requestId: 'x' }, subscriptionToken)
  const rotated = await post('alpha', 'confirm', sent.at(-1).params)
  assert.notEqual(rotated.subscriptionToken, subscriptionToken)
  await assert.rejects(post('alpha', 'reminders', { requestId: 'y' }, subscriptionToken), { status: 401 })
  assert.equal(usage(ctx.db, 'one', 100).used, 3)
})

test('idempotent concurrent creation, immutable server template, scoped cancellation, and shared owner quota', async t => {
  const { ctx, post, enroll, sent } = setup(t, 4)
  const a = await enroll('alpha')
  const b = await enroll('beta')
  const data = { requestId: 'event', content: 'arbitrary', route: 'another', accountId: 'other' }
  const pair = await Promise.all([post('alpha', 'reminders', data, a), post('alpha', 'reminders', data, a)])
  assert.deepEqual(pair.map(r => r.status === 'queued'), [true, true])
  assert.equal(pair[0].id, pair[1].id)
  const id = pair[0].id
  await assert.rejects(post('alpha', 'reminders', { ...data, sendAt: new Date().toISOString() }, a), { status: 409 })
  await assert.rejects(post('beta', 'reminders/' + id + '/cancel', {}, b), { status: 404 })
  const future = await post('beta', 'reminders', { requestId: 'event', sendAt: '2099-01-01T12:22:00Z' }, b)
  await assert.rejects(post('alpha', 'reminders', { requestId: 'over quota' }, a), { status: 429 })
  assert.equal(usage(ctx.db, 'two', 4).used, 0)
  assert.equal(await tick(ctx), 1)
  const { openCode } = sent.at(-1).params
  assert.match(openCode, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(sent.at(-1), { app: 'alpha', account: 'u', id, content: 'A reminder', route: 'pages/start', params: { reminderId: id, openCode } })
  assert.ok(!JSON.stringify([pair, deliveries(ctx.db, 'one')]).includes(openCode))
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', {}, a), { status: 400 })
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', { openCode: id }, a), { status: 403 })
  await assert.rejects(post('beta', 'reminders/' + id + '/opened', { openCode }, b), { status: 404 })
  const opened = await post('alpha', 'reminders/' + id + '/opened', { openCode }, a)
  assert.equal(opened.status, 'opened')
  assert.equal((await post('alpha', 'reminders/' + id + '/opened', { openCode }, a)).status, 'opened')
  assert.equal((await post('beta', 'reminders/' + future.id + '/cancel', {}, b)).status, 'cancelled')
  assert.equal(usage(ctx.db, 'one', 4).used, 4)
  assert.equal(deliveries(ctx.db, 'two').length, 0)
  assert.equal(deliveries(ctx.db, 'one').length, 2)
})

test('in-flight send cannot be claimed twice and opened event survives its completion', async t => {
  const { ctx, post, enroll } = setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { requestId: '1' }, token)
  const wait = Promise.withResolvers()
  let receipt
  ctx.provider.send = (_app, _account, _id, _content, _route, params) => {
    receipt = params
    return wait.promise
  }
  const firstTick = tick(ctx)
  assert.equal(await tick(ctx), 0)
  await post('alpha', 'reminders/' + id + '/opened', receipt, token)
  wait.resolve()
  assert.equal(await firstTick, 1)
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'opened')
})

test('worker reclaims expired leases, uses a stable message ID and honors permanent failures', async t => {
  const { ctx, post, enroll } = setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { requestId: 'event' }, token)
  ctx.db.prepare("UPDATE notify_reminders SET status='sending',attempts=1,lease='old',lease_until=0 WHERE id=?").run(id)
  const attempts = []
  ctx.provider.send = async (_app, _account, id, _content, _route, params) => {
    attempts.push({ id, params })
    throw Object.assign(new Error('simulated'), { retryable: attempts.length === 1, deliveryUnknown: false })
  }
  assert.equal(await tick(ctx), 1)
  assert.equal(await tick(ctx), 0)
  ctx.db.prepare('UPDATE notify_reminders SET next_at=0 WHERE id=?').run(id)
  assert.equal(await tick(ctx), 1)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].id, id)
  assert.deepEqual(attempts[0], attempts[1])
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'uncertain')
  await post('alpha', 'reminders/' + id + '/opened', attempts[0].params, token)
  assert.equal(deliveries(ctx.db, 'one')[0].attempts, 3)
  assert.equal(usage(ctx.db, 'one', 100).used, 2)
})

test('unsubscribe revokes token, cancels pending reminders and pending confirmation', async t => {
  const { ctx, post, enroll, grant, sent } = setup(t)
  const token = await enroll('alpha')
  await post('alpha', 'reminders', { requestId: 'now' }, token)
  await grant('alpha')
  await post('alpha', 'unsubscribe', {}, token)
  await assert.rejects(post('alpha', 'confirm', sent.at(-1).params), { status: 403 })
  await assert.rejects(post('alpha', 'reminders', { requestId: 'again' }, token), { status: 401 })
  assert.equal(await tick(ctx), 0)
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'cancelled')
})

test('repeat binding is bounded when proof is valid and when proof fails', async t => {
  const { post, enroll, sent } = setup(t)
  for (let n = 0; n < 3; n++) await enroll('alpha')
  await assert.rejects(enroll('alpha'), { status: 429 })
  assert.equal(sent.length, 3)
  const bad = { accountId: 'v', code: 'bad', consent: true }
  for (let n = 0; n < 6; n++) await assert.rejects(post('beta', 'subscriptions', bad), { status: 403 })
  await assert.rejects(post('beta', 'subscriptions', bad), { status: 429 })
})

test('unsubscribing during a send prevents requeue even if the account re-enrolls before the response', async t => {
  const { ctx, post, enroll, sent } = setup(t)
  const token = await enroll('alpha')
  await post('alpha', 'reminders', { requestId: 'old' }, token)
  const pending = Promise.withResolvers()
  const normalSend = ctx.provider.send
  ctx.provider.send = () => pending.promise
  const sending = tick(ctx)
  await post('alpha', 'unsubscribe', {}, token)
  ctx.provider.send = normalSend
  const replacement = await enroll('alpha')
  assert.notEqual(replacement, token)
  pending.reject(Object.assign(new Error('upstream timeout'), { retryable: true }))
  await sending
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'cancelled')
  assert.equal(sent.length, 2)
})

test('failed and cancelled deliveries reject valid open codes and a timeout receipt can stop a retry', async t => {
  const { ctx, post, enroll } = setup(t)
  const token = await enroll('alpha')
  const captured = new Map()
  let failure = { deliveryUnknown: false, retryable: false }
  ctx.provider.send = async (_app, _account, id, _content, _route, params) => {
    captured.set(id, params)
    throw Object.assign(new Error('simulated'), failure)
  }
  const schedule = requestId => post('alpha', 'reminders', { requestId }, token)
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

test('challenge creation consumes quota once even on rejection; ambiguous response keeps the delivered challenge usable', async t => {
  const { ctx, post, grant } = setup(t)
  let params
  let calls = 0
  let unknown = false
  ctx.provider.send = async (_app, _account, _id, _content, _route, sentParams) => {
    params = sentParams
    calls++
    throw Object.assign(new Error('cloud response'), { deliveryUnknown: unknown, retryable: unknown })
  }
  await assert.rejects(grant('alpha'), { status: 502 })
  await assert.rejects(post('alpha', 'confirm', params), { status: 403 })
  assert.equal(usage(ctx.db, 'one', 100).used, 1)
  unknown = true
  const pending = await grant('alpha')
  assert.equal(pending.challengeId, params.challengeId)
  assert.deepEqual(await grant('alpha'), pending)
  assert.equal(calls, 2)
  assert.equal(usage(ctx.db, 'one', 100).used, 2)
  await assert.rejects(post('beta', 'confirm', params), { status: 403 })
  assert.ok((await post('alpha', 'confirm', params)).subscriptionToken)
})

test('upstream verification is scoped to the registered app credentials and a rejected app cannot start a challenge', async t => {
  const { ctx, post, sent } = setup(t)
  ctx.provider.verify = async (app, account, code) => app.sk_cipher === 'a' && account === 'u' && code === 'proof-a'
  const input = { accountId: 'u', code: 'proof-a', consent: true }
  await assert.rejects(post('beta', 'subscriptions', input), { status: 403 })
  assert.equal(sent.length, 0)
  assert.equal(usage(ctx.db, 'one', 100).used, 0)
  await post('alpha', 'subscriptions', input)
  assert.equal(sent[0].app, 'alpha')
  await assert.rejects(post('beta', 'confirm', sent[0].params), { status: 403 })
})

test('lost final lease is uncertain after recovery and can only be resolved by its original receipt', async t => {
  const { ctx, post, enroll } = setup(t)
  const token = await enroll('alpha')
  const { id } = await post('alpha', 'reminders', { requestId: 'final' }, token)
  // Model three previously rejected attempts before the fourth one is claimed.
  ctx.db.prepare('UPDATE notify_reminders SET attempts=3 WHERE id=?').run(id)
  const wait = Promise.withResolvers()
  let receipt
  ctx.provider.send = (_app, _account, _id, _content, _route, params) => {
    receipt = params
    return wait.promise
  }
  const attempt = tick(ctx)
  ctx.db.prepare('UPDATE notify_reminders SET lease_until=0 WHERE id=?').run(id)
  assert.equal(await tick(ctx), 0)
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'uncertain')
  await assert.rejects(post('alpha', 'reminders/' + id + '/opened', { openCode: 'incorrect' }, token), { status: 403 })
  assert.equal((await post('alpha', 'reminders/' + id + '/opened', receipt, token)).status, 'opened')
  wait.resolve()
  assert.equal(await attempt, 1)
  assert.equal(deliveries(ctx.db, 'one')[0].status, 'opened')
})
