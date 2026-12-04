import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createGlanceRelay } from './glance-relay.mjs'
import { createService, readConfig } from './server.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const secret = 'local-test-internal-secret-123456'
const admin = 'test-operator'
const origin = 'https://glance.test'

async function fixture(t, enabled = true) {
  const { databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ DATABASE_URL: databaseUrl, CREDENTIAL_KEY: randomBytes(32).toString('base64'),
    PUBLIC_ORIGIN: origin, ADMIN_TOKEN: admin, GLANCE_RELAY_ENABLED: String(enabled), OMNI_INTERNAL_SECRET: secret })
  const grants = new Map()
  const received = []
  async function fetchImpl(url, { method, body, headers }) {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:18770')
    assert.equal(headers['X-Omni-Internal'], secret)
    const { pathname, search } = new URL(url)
    received.push({ pathname, search, method, body, headers })
    if (pathname === '/calls') {
      assert.deepEqual(JSON.parse(body), { mimeType: 'video/mp4' })
      const grant = headers['X-Omni-Grant']
      assert.match(grant, /^[0-9a-f]{64}$/)
      if (grants.has(grant)) return Response.json(grants.get(grant))
      const receipt = { id: randomBytes(24).toString('base64url'), token: randomBytes(32).toString('hex'), expiresIn: 300, nextSeq: 0 }
      grants.set(grant, receipt)
      return Response.json(receipt, { status: 201 })
    }
    if (method === 'DELETE') return new Response(null, { status: 204 })
    if (pathname.endsWith('/events')) return Response.json({ events: [], cursor: 0, closed: false, more: false })
    if (body[0] === 0) return Response.json({ error: 'invalid_fragment', nextSeq: 0 }, { status: 422 })
    return Response.json({ nextSeq: 1 })
  }
  const service = await createService(config, { fetchImpl, worker: false })
  await new Promise(r => service.server.listen(0, '127.0.0.1', r))
  t.after(() => service.stop())
  const base = 'http://127.0.0.1:' + service.server.address().port
  const route = (path, { method = 'POST', token, body, headers = {} } = {}) => fetch(base + path, {
    method, headers: { ...(token && { Authorization: 'Bearer ' + token }), ...headers }, body,
  })
  function approve(code, token = admin, from = origin) {
    return route('/api/admin/glance/pair', { token, headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  }
  async function pair() {
    const result = await route('/v1/glance/pair')
    assert.equal(result.status, 201)
    return result.json()
  }
  const check = token => route('/v1/glance/pair/check', { token })
  async function device() {
    const { deviceCode, userCode } = await pair()
    assert.equal((await approve(userCode)).status, 200)
    const approved = await check(deviceCode)
    assert.equal(approved.status, 200)
    return (await approved.json()).deviceToken
  }
  function call(token, key, mimeType = 'video/mp4') {
    return route('/v1/glance/calls', { token, headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimeType }) })
  }
  return { route, pair, check, call, approve, device, received, grants }
}

test('operator-only pairing, idempotent device proof, isolated CORS and enabled admin form', async t => {
  const { route, pair, approve, check } = await fixture(t)
  const { deviceCode, userCode, expiresIn } = await pair()
  assert.match(userCode, /^\d{6}$/)
  assert.equal(expiresIn, 300)
  assert.equal((await check(deviceCode)).status, 202)
  assert.equal((await approve(userCode, '')).status, 401)
  assert.equal((await approve(userCode, admin, 'https://other.test')).status, 403)
  const approved = await approve(userCode)
  assert.equal(approved.status, 200)
  assert.equal(approved.headers.get('Access-Control-Allow-Origin'), null)
  assert.equal((await approve(userCode)).status, 200)
  const preflight = await route('/v1/glance/calls', { method: 'OPTIONS' })
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*')
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Idempotency-Key/)
  const first = await (await check(deviceCode)).json()
  assert.equal(first.expiresIn, 43200)
  assert.equal((await (await check(deviceCode)).json()).deviceToken, first.deviceToken)
  assert.equal((await check('x'.repeat(43))).status, 410)
  const page = await route('/admin', { method: 'GET', token: admin })
  assert.match(await page.text(), /id="glance-pair" aria-labelledby=/)
})

test('feature disabled leaves existing admin intact and isolates relay endpoints', async t => {
  const { route, approve } = await fixture(t, false)
  assert.equal((await route('/v1/glance/pair')).status, 404)
  assert.equal((await approve('000000')).status, 404)
  const page = await route('/admin', { method: 'GET', token: admin })
  assert.match(await page.text(), /id="glance-pair" hidden/)
})

test('five accepted starts per device per hour, retries preserve grant and only scoped bearer can use call', async t => {
  const { route, device, call, received, grants } = await fixture(t)
  const token = await device()
  const other = await device()
  assert.equal((await call(token, 'key', 'video/webm')).status, 415)
  assert.equal((await call('x'.repeat(43), 'key')).status, 401)
  const two = await Promise.all([call(token, 'key'), call(token, 'key')])
  const a = await two[0].json()
  assert.deepEqual(await two[1].json(), a)
  assert.equal(grants.size, 1)
  const otherCall = await (await call(other, 'key')).json()
  assert.notEqual(otherCall.id, a.id)
  const root = '/v1/glance/calls/' + a.id
  const chunk = (contentType, body, bearer = a.token) => route(root + '/chunks/0', {
    token: bearer, headers: { 'Content-Type': contentType, 'X-Omni-Internal': 'spoof' }, body,
  })
  assert.equal((await chunk('video/mp4', '111', otherCall.token)).status, 404)
  assert.equal((await chunk('video/mp4', '111', token)).status, 404)
  assert.equal((await chunk('audio/wav', '111')).status, 415)
  assert.equal((await chunk('video/mp4', Buffer.alloc(2 * 1024 * 1024 + 1))).status, 413)
  assert.equal((await chunk('application/json', JSON.stringify({ mimeType: 'video/mp4', data: '!!!!' }))).status, 400)
  const bytes = Buffer.from([250, 1, 2, 3, 255])
  assert.equal((await chunk('application/json', JSON.stringify({ mimeType: 'video/mp4', data: bytes.toString('base64') }))).status, 200)
  assert.deepEqual(received.at(-1).body, bytes)
  assert.equal((await chunk('application/octet-stream', bytes)).status, 200)
  const invalid = await chunk('video/mp4', Buffer.from([0, 1]))
  assert.equal(invalid.status, 422)
  assert.equal((await invalid.json()).nextSeq, 0)
  const events = await route(root + '/events?after=10', { method: 'GET', token: a.token })
  assert.equal(events.status, 200)
  assert.equal(received.at(-1).search, '?after=10')
  assert.equal((await route(root + '/events?after=-1', { method: 'GET', token: a.token })).status, 400)
  assert.equal((await route(root, { method: 'DELETE', token: a.token })).status, 204)
  assert.equal((await route(root, { method: 'DELETE', token: a.token })).status, 204)
  assert.equal((await call(token, 'key')).status, 410)
  for (let i = 2; i <= 5; i++) assert.equal((await call(token, 'key' + i)).status, 201)
  assert.equal((await call(token, 'key6')).status, 429)
})

test('pairing expires and throttles anonymous initiations by socket address', async () => {
  let now = 100_000
  const api = createGlanceRelay(secret, { clock: () => now })
  const headers = {}
  const req = { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers }
  const ctx = { req, url: new URL('https://local/v1/glance/pair'), res: { setHeader() {} }, json: (status, data) => ({ status, data }) }
  const { data } = await api.handle(ctx)
  const codes = new Set([data.userCode])
  for (let i = 1; i < 10; i++) codes.add((await api.handle(ctx)).data.userCode)
  assert.equal(codes.size, 10)
  headers['x-forwarded-for'] = '192.0.2.1'
  await assert.rejects(api.handle(ctx), { status: 429 })
  ctx.url.pathname += '/check'
  headers.authorization = 'Bearer ' + data.deviceCode
  now += 300_000
  await assert.rejects(api.handle(ctx), { status: 410 })
  await assert.rejects(api.approve({ ...ctx, body: async () => ({ code: data.userCode }) }), { status: 410 })
})
