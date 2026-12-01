import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createTestDatabase } from './test-support/postgres.mjs'
import { initConsole } from './console.mjs'
import { initNotify, tick } from './notify.mjs'
import { credentialVault } from './provider.mjs'
import { initLingzhu, handleLingzhu } from './lingzhu.mjs'

async function setup(t, quota = 1000) {
  const { db } = await createTestDatabase(t)
  const config = { key: randomBytes(32), monthlyQuota: quota, maxApps: 3, plugin: true }
  const vault = credentialVault(config.key)
  await initConsole(db)
  await initNotify(db)
  await initLingzhu(db, config.plugin)
  const checked = []
  const sent = []
  const provider = {
    async verify(app, account, code) {
      if (checked.includes(code)) return false
      checked.push(code)
      return code.startsWith(account + ':') && ['alpha-sk', 'beta-sk'].includes(vault.open(app.sk_cipher))
    },
    async send(app, account, id, content) { sent.push({ agent: app.agent_id, account, id, content }) },
  }
  async function post(action, input, version = 'v1') {
    let response
    assert.equal(await handleLingzhu({ db, config, provider, seal: vault.seal, open: vault.open,
      req: { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      url: new URL('/' + version + '/lingzhu/' + action, 'https://localhost'), body: async () => input,
      json(code, value) { response = { code, ...value } } }), true)
    return response
  }
  async function list(params) {
    let response
    const url = new URL('/v2/lingzhu/reminders', 'https://localhost')
    url.search = new URLSearchParams({ agentId: 'alpha', ...params })
    assert.equal(await handleLingzhu({ db, config, open: vault.open, url,
      req: { method: 'GET', headersDistinct: { developersk: ['alpha-sk'] } },
      json(code, value) { response = { code, ...value } } }), true)
    return response
  }
  return { checked, config, db, post, list, sent, tick: () => tick({ db, provider }) }
}

const proof = { developerSk: 'alpha-sk', agentId: 'alpha', accountId: 'self', code: 'self:code1', consent: true, operationId: 'todo-1' }

test('AIUI workflow forwards scoped reminders, pagination and errors as final text', async t => {
  const { db, post } = await setup(t)
  async function invoke(input, accountId = 'wearer') {
    const question = typeof input === 'string' ? input : JSON.stringify(input)
    const response = await post('workflow', { agentId: 'alpha', developerSk: 'alpha-sk', accountId, question }, 'v2')
    assert.equal(response.code, 200)
    assert.match(response.reply, /^TRADEWIND_RESULT\n/)
    return JSON.parse(response.reply.split('\n')[1])
  }

  assert.deepEqual(await invoke('查询'), { protocol: 'tradewind-reminders-v1' })
  assert.deepEqual(await invoke('十分钟后提醒我开会'), { error: 'invalid_workflow_input' })
  assert.deepEqual(await invoke({ op: 'unknown' }), { error: 'unknown_operation' })
  assert.deepEqual(await invoke({ op: 'list', accountId: 'other' }), { error: 'account_mismatch' })
  assert.deepEqual(await invoke({ op: 'list' }, ''), { error: 'invalid_account_id' })
  assert.deepEqual(await invoke({ op: 'list' }), { items: [], nextCursor: '' })
  const schedule = { op: 'schedule', accountId: 'wearer', content: '归还图书', sendAt: new Date(Date.now() + 60_000).toISOString() }
  const prepared = await invoke({ op: 'prepare', operationId: 'book' })
  assert.deepEqual(await invoke({ op: 'prepare', operationId: 'book' }), prepared)
  assert.deepEqual(await invoke({ ...schedule, requestId: prepared.requestId, sendAt: '' }), { error: 'invalid_send_at' })
  const first = await invoke({ ...schedule, requestId: prepared.requestId })
  assert.equal(first.status, 'queued')
  assert.deepEqual(await invoke({ ...schedule, requestId: prepared.requestId }), first)
  const secondRequest = await invoke({ op: 'prepare', operationId: 'meeting' })
  const second = await invoke({ ...schedule, content: '参加会议', requestId: secondRequest.requestId })
  const page = await invoke({ op: 'list', limit: 1 }, JSON.stringify('wearer'))
  assert.equal(page.items.length, 1)
  assert.ok(page.nextCursor)
  assert.equal(page.items[0].accountId, 'wearer')
  assert.equal(page.items[0].canCancel, true)
  const last = await invoke({ op: 'list', limit: 1, cursor: page.nextCursor })
  assert.equal(last.nextCursor, '')
  assert.deepEqual(new Set([page.items[0].id, last.items[0].id]), new Set([first.id, second.id]))
  assert.deepEqual(await invoke({ op: 'list', cursor: page.nextCursor }, 'other'), { error: 'invalid_cursor' })
  assert.deepEqual(await invoke({ op: 'list' }, 'other'), { items: [], nextCursor: '' })
  assert.deepEqual(await invoke({ op: 'cancel', id: first.id }, 'other'), { error: 'reminder_not_found' })
  const cancelled = await invoke({ op: 'cancel', id: first.id })
  assert.deepEqual(cancelled, { id: first.id, status: 'cancelled', sendAt: first.sendAt })
  assert.deepEqual(await invoke({ op: 'cancel', id: first.id }), cancelled)
  await db.query("UPDATE notify_reminders SET status='sent' WHERE id=$1", [second.id])
  assert.deepEqual(await invoke({ op: 'cancel', id: second.id }), { error: 'cannot_cancel' })
  assert.equal((await invoke({ op: 'list', status: 'cancelled' })).items[0].canCancel, false)
  assert.equal((await db.query('SELECT id FROM notify_reminders')).rowCount, 2)
})

test('Lingzhu plugin scopes a single-use proof to its account and agent and accepts retries without duplicate reminders', async t => {
  const { checked, config, db, post, sent, tick } = await setup(t, 2)
  await assert.rejects(post('prepare', { ...proof, developerSk: undefined }), { code: 'invalid_input' })
  await assert.rejects(post('prepare', { ...proof, consent: false }), { code: 'consent_required' })
  await assert.rejects(post('prepare', { ...proof, code: 'different-user:wrong' }), { code: 'verification_failed' })
  await assert.rejects(post('prepare', { ...proof, developerSk: 'bogus', code: 'self:fake' }), { code: 'verification_failed' })
  for (const table of ['users', 'apps', 'notify_subscriptions', 'lingzhu_tickets']) {
    assert.equal((await db.query('SELECT 1 FROM ' + table)).rowCount, 0)
  }
  const [first, concurrent] = await Promise.all([post('prepare', proof), post('prepare', proof)])
  assert.equal(checked.filter(code => code === proof.code).length, 1)
  assert.deepEqual(first, concurrent)
  await assert.rejects(post('prepare', { ...proof, operationId: 'other-task' }), { code: 'proof_already_used' })
  const another = await post('prepare', { ...proof, code: 'self:code2', operationId: 'todo-2' })
  assert.notEqual(another.requestId, first.requestId)
  const request = { agentId: 'alpha', ticket: first.ticket, content: '喝水' }
  await assert.rejects(post('schedule', { ...request, agentId: 'beta' }), { code: 'invalid_ticket' })
  await assert.rejects(post('schedule', { ...request, ticket: first.requestId }), { code: 'invalid_ticket' })
  const results = await Promise.all([post('schedule', request), post('schedule', { ...request, accountId: 'other-user', requestId: 'forged' })])
  assert.deepEqual(results.map(x => x.code).sort(), [200, 200])
  assert.equal(results[0].requestId, first.requestId)
  assert.equal(results[0].id, results[1].id)
  assert.equal(results[0].status, 'queued')
  await assert.rejects(post('schedule', { ...request, content: '冲突' }), { code: 'idempotency_conflict' })
  assert.equal(await tick(), 1)
  assert.deepEqual(sent, [{ agent: 'alpha', account: 'self', id: results[0].id, content: request.content }])
  const future = { ...request, ticket: another.ticket, sendAt: '2099-01-02T13:00:00+08:00' }
  assert.equal((await post('schedule', future)).sendAt, '2099-01-02T05:00:00.000Z')
  assert.equal(await tick(), 0)
  const third = await post('prepare', { ...proof, accountId: 'second', code: 'second:code1' })
  assert.notEqual(third.requestId, first.requestId)
  await assert.rejects(post('schedule', { ...request, ticket: third.ticket }), { code: 'monthly_quota_exceeded' })
  assert.equal((await db.query('SELECT used FROM notify_quota')).rows[0].used, 2)
  config.plugin = false
  await assert.rejects(post('schedule', request), { code: 'not_found' })
})

test('fresh proofs can recover expired tickets for one operation; revoked and expired tickets cannot enqueue', async t => {
  const { db, post } = await setup(t)
  const first = await post('prepare', proof)
  const request = { agentId: 'alpha', ticket: first.ticket, content: '记得吃饭' }
  const { id } = await post('schedule', request)
  await db.query('UPDATE lingzhu_tickets SET expires_at=0')
  await assert.rejects(post('schedule', request), { code: 'invalid_ticket' })
  const renewed = await post('prepare', { ...proof, code: 'self:new-proof' })
  assert.notEqual(renewed.ticket, first.ticket)
  assert.equal(renewed.requestId, first.requestId)
  assert.equal((await post('schedule', { ...request, ticket: renewed.ticket })).id, id)
  await db.query('UPDATE notify_subscriptions SET token_hash=NULL')
  await assert.rejects(post('schedule', { ...request, ticket: renewed.ticket }), { code: 'invalid_ticket' })
  const { operationId, ...simple } = proof
  const manual = await post('prepare', { ...simple, code: 'self:manual' })
  assert.equal((await post('prepare', { ...simple, code: 'self:manual' })).ticket, manual.ticket)
  assert.equal((await post('schedule', { ...request, ticket: manual.ticket })).code, 200)
  await assert.rejects(post('schedule', { ...request, ticket: renewed.ticket }), { code: 'invalid_ticket' })
})


test('self-service credentials isolate applications, quotas, grants and encrypted SK even with identical agent IDs', async t => {
  const { config, db, post } = await setup(t, 1)
  const a = await post('prepare', proof)
  const b = await post('prepare', { ...proof, code: 'self:from-other-developer', developerSk: 'beta-sk' })
  const c = await post('prepare', { ...proof, code: 'self:from-other-agent', agentId: 'beta' })
  assert.equal(new Set([a.requestId, b.requestId, c.requestId]).size, 3)
  const { rows: apps } = await db.query('SELECT agent_id,owner_id,sk_cipher FROM apps ORDER BY created_seq')
  const vault = credentialVault(config.key)
  assert.deepEqual(apps.map(app => vault.open(app.sk_cipher)), ['alpha-sk', 'beta-sk', 'alpha-sk'])
  assert.notEqual(apps[0].sk_cipher, 'alpha-sk')
  assert.notEqual(apps[0].owner_id, apps[1].owner_id)
  assert.equal(apps[0].owner_id, apps[2].owner_id)
  const data = { agentId: 'alpha', content: '同名待办' }
  const first = await post('schedule', { ...data, ticket: a.ticket })
  const second = await post('schedule', { ...data, ticket: b.ticket })
  assert.notEqual(first.id, second.id)
  await assert.rejects(post('schedule', { ...data, ticket: c.ticket }), { code: 'invalid_ticket' })
  await assert.rejects(post('schedule', { ...data, agentId: 'beta', ticket: c.ticket }), { code: 'monthly_quota_exceeded' })
  assert.equal((await db.query('SELECT * FROM notify_quota')).rowCount, 2)
})

test('unverified agent IDs and SKs cannot expand rate-limit storage or exceed the provider-call budget', async t => {
  const { checked, db, post } = await setup(t)
  for (let i = 0; i < 60; i++) {
    await assert.rejects(post('prepare', { ...proof, agentId: 'unknown-' + i, developerSk: 'invalid-' + i,
      code: 'self:unverified-' + i }), { code: 'verification_failed' })
  }
  await assert.rejects(post('prepare', proof), { code: 'rate_limited' })
  assert.equal(checked.length, 60)
  assert.equal((await db.query('SELECT count(*)::int AS n FROM notify_limits')).rows[0].n, 2)
  assert.equal((await db.query('SELECT id FROM apps')).rowCount, 0)
})

test('concurrent self-service registrations respect the per-credential app cap while existing agents remain usable', async t => {
  const { db, post } = await setup(t)
  const results = await Promise.allSettled(['a', 'b', 'c', 'd', 'e'].map(agentId =>
    post('prepare', { ...proof, agentId, code: 'self:' + agentId })))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 3)
  for (const result of results.filter(result => result.status === 'rejected')) {
    assert.equal(result.reason.code, 'app_limit_exceeded')
    assert.equal(result.reason.status, 429)
  }
  const { rows } = await db.query('SELECT agent_id FROM apps')
  assert.equal(rows.length, 3)
  const known = { ...proof, agentId: rows[0].agent_id }
  const replay = await post('prepare', { ...known, code: 'self:' + known.agentId })
  const fresh = await post('prepare', { ...known, code: 'self:fresh' })
  assert.equal(replay.requestId, fresh.requestId)
  assert.equal((await post('prepare', { ...proof, agentId: 'fourth', developerSk: 'beta-sk', code: 'self:other-sk' })).code, 200)
  assert.equal((await db.query('SELECT * FROM apps')).rowCount, 4)
})

test('v2 issues a request ID before knowing the recipient or developer, with no registration or quota use', async t => {
  const { checked, db, post } = await setup(t)
  const getId = body => post('prepare', body, 'v2')
  const task = { agentId: 'agent-a', operationId: 'local-task' }
  const issued = await getId(task)
  assert.deepEqual(Object.keys(issued).sort(), ['code', 'requestId']) // code is the HTTP status added by the test harness
  assert.equal(issued.code, 200)
  assert.deepEqual(await getId({ ...task, consent: false }), issued)
  assert.notEqual((await getId({ ...task, agentId: 'agent-b' })).requestId, issued.requestId)
  assert.notEqual((await getId({ agentId: 'agent-a' })).requestId, (await getId({ agentId: 'agent-a' })).requestId)
  assert.notEqual((await getId({ agentId: 'agent-a', operationId: '' })).requestId, (await getId({ agentId: 'agent-a', operationId: '' })).requestId)
  assert.deepEqual(checked, [])
  for (const table of ['users', 'apps', 'notify_limits', 'lingzhu_tickets', 'notify_subscriptions', 'notify_reminders', 'notify_quota']) {
    assert.equal((await db.query('SELECT 1 FROM ' + table)).rowCount, 0)
  }
})

test('v2 uses a developer credential at delivery and schedules the same request exactly once', async t => {
  const { checked, db, post, sent, tick } = await setup(t, 1)
  const { requestId } = await post('prepare', { agentId: 'alpha', operationId: 'todo-2' }, 'v2')
  const data = { developerSk: 'alpha-sk', agentId: 'alpha', accountId: 'wearer', requestId, content: '休息一下' }
  const schedule = (changes = {}) => post('schedule', { ...data, ...changes }, 'v2')
  await assert.rejects(schedule({ developerSk: undefined }), { code: 'invalid_input' })
  await assert.rejects(schedule({ requestId: undefined }), { code: 'request_id_required' })
  await assert.rejects(schedule({ agentId: 'beta' }), { code: 'invalid_request_id' })
  await assert.rejects(schedule({ content: '' }), { code: 'invalid_content' })
  assert.equal((await db.query('SELECT id FROM users')).rowCount, 0)
  const responses = await Promise.all([schedule({ accountId: JSON.stringify(data.accountId) }), schedule({ sendAt: '' }), schedule()])
  assert.equal(new Set(responses.map(r => r.id)).size, 1)
  assert.equal(responses[0].status, 'queued')
  await assert.rejects(schedule({ accountId: 'other-user' }), { code: 'idempotency_conflict' })
  await assert.rejects(schedule({ content: 'other' }), { code: 'idempotency_conflict' })
  await assert.rejects(schedule({ route: 'pages/index' }), { code: 'idempotency_conflict' })
  const other = await schedule({ developerSk: 'beta-sk', accountId: 'other-user', route: 'pages/index', parameters: { task: 5 } })
  assert.notEqual(other.id, responses[0].id)
  assert.deepEqual(checked, [])
  assert.equal(await tick(), 2)
  assert.deepEqual(sent.map(x => x.account).sort(), ['other-user', 'wearer'])
  const { rows: quotas } = await db.query('SELECT used FROM notify_quota')
  assert.deepEqual(quotas.map(q => q.used), [1, 1])
  const fresh = await post('prepare', { agentId: 'alpha' }, 'v2')
  await assert.rejects(schedule({ requestId: fresh.requestId, accountId: 'unused' }), { code: 'monthly_quota_exceeded' })
  assert.equal((await db.query("SELECT id FROM notify_subscriptions WHERE account_id='unused'")).rowCount, 0)
  await db.query("UPDATE notify_subscriptions SET token_hash=NULL WHERE account_id='wearer'")
  await assert.rejects(schedule({ requestId: fresh.requestId }), { code: 'subscription_revoked' })
})

test('v2 rejects malformed account IDs before creating subscriptions or charging quota', async t => {
  const { db, post, list } = await setup(t)
  const agentId = 'alpha'
  const { requestId } = await post('prepare', { agentId }, 'v2')
  const invalid = ['', '""', '"broken', 'broken"', JSON.stringify(JSON.stringify('wearer')), 'one\ntwo']
  for (const accountId of invalid) {
    await assert.rejects(post('schedule', { agentId, developerSk: 'alpha-sk', requestId, accountId, content: 'test' }, 'v2'),
      { status: 400, code: 'invalid_account_id' })
    await assert.rejects(list({ accountId }), { status: 400, code: 'invalid_account_id' })
  }
  assert.equal((await db.query('SELECT 1 FROM notify_subscriptions')).rowCount, 0)
  assert.equal((await db.query('SELECT 1 FROM notify_quota')).rowCount, 0)
})

test('v2 reuses historical reminder IDs and queries both recipient encodings without duplicate deliveries', async t => {
  const { db, post, list, tick, sent } = await setup(t)
  const agentId = 'alpha'
  const accountId = 'Wearer-abc123'
  const quoted = JSON.stringify(accountId)
  const { requestId } = await post('prepare', { agentId }, 'v2')
  const data = { developerSk: 'alpha-sk', agentId, accountId, content: 'test', requestId }
  const schedule = (changes = {}) => post('schedule', { ...data, ...changes }, 'v2')
  const old = await schedule()
  // Reproduce the pre-fix subscription exactly as it remains in production.
  await db.query('UPDATE notify_subscriptions SET account_id=$1 WHERE account_id=$2', [quoted, accountId])
  assert.equal(await tick(), 1)
  assert.deepEqual(sent, [{ agent: agentId, account: accountId, id: old.id, content: data.content }])
  const freshId = (await post('prepare', { agentId }, 'v2')).requestId
  const fresh = await schedule({ requestId: freshId, accountId: quoted })
  const { rows: [stored] } = await db.query(`SELECT s.account_id FROM notify_reminders r
    JOIN notify_subscriptions s ON s.id=r.subscription_id WHERE r.id=$1`, [fresh.id])
  assert.equal(stored.account_id, accountId)

  for (const encoding of [accountId, quoted]) {
    const replay = await schedule({ accountId: encoding })
    assert.equal(replay.id, old.id)
    assert.equal(replay.status, 'sent')
    const first = await list({ accountId: encoding, limit: '1' })
    assert.equal(first.items.length, 1)
    assert.ok(first.nextCursor)
    const second = await list({ accountId: encoding, limit: '1', cursor: first.nextCursor })
    assert.equal(second.nextCursor, '')
    assert.deepEqual([...first.items, ...second.items].map(item => item.id).sort(), [old.id, fresh.id].sort())
    const otherEncoding = encoding === quoted ? accountId : quoted
    await assert.rejects(list({ accountId: otherEncoding, cursor: first.nextCursor }), { code: 'invalid_cursor' })
  }
  await assert.rejects(schedule({ accountId: 'another-user' }), { code: 'idempotency_conflict' })
  await assert.rejects(schedule({ content: 'different text' }), { code: 'idempotency_conflict' })
  assert.equal((await db.query('SELECT used FROM notify_quota')).rows[0].used, 2)
  assert.equal(await tick(), 1)
  assert.deepEqual(sent.map(({ account, id }) => [account, id]), [[accountId, old.id], [accountId, fresh.id]])
  assert.equal(await tick(), 0)

  const third = (await post('prepare', { agentId }, 'v2')).requestId
  await db.query('UPDATE notify_subscriptions SET token_hash=NULL WHERE account_id=$1', [quoted])
  await assert.rejects(schedule({ requestId: third }), { code: 'subscription_revoked' })
  assert.equal((await db.query('SELECT 1 FROM notify_reminders')).rowCount, 2)
})
