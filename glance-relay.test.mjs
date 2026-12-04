import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Readable } from 'node:stream'
import { createGlanceRelay } from './glance-relay.mjs'
import { createService, readConfig } from './server.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const secret = 'local-test-internal-secret-123456'
const admin = 'test-operator'
const origin = 'https://glance.test'

async function fixture(t, { enabled = true, adminToken = admin } = {}) {
  const { databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ DATABASE_URL: databaseUrl, CREDENTIAL_KEY: randomBytes(32).toString('base64'),
    PUBLIC_ORIGIN: origin, ADMIN_TOKEN: adminToken, GLANCE_RELAY_ENABLED: String(enabled), OMNI_INTERNAL_SECRET: secret })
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
  async function pair() {
    const result = await route('/v1/glance/pair')
    assert.equal(result.status, 201)
    return result.json()
  }
  const check = token => route('/v1/glance/pair/check', { token })
  function call(key, { install, token, mimeType = 'video/mp4', headers } = {}) {
    return route('/v1/glance/calls', { token, headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json',
      ...(install && { 'X-Glance-Install': install }), ...headers }, body: JSON.stringify({ mimeType }) })
  }
  return { route, pair, check, call, received, grants }
}

test('legacy devices receive a bearer on their first poll without any operator access', async t => {
  const { pair, check, call } = await fixture(t, { adminToken: '' })
  const { deviceCode, userCode, expiresIn } = await pair()
  assert.match(userCode, /^\d{6}$/)
  assert.equal(expiresIn, 300)
  const first = await check(deviceCode)
  assert.equal(first.status, 200)
  const { deviceToken, expiresIn: ttl } = await first.json()
  assert.ok(ttl >= 43199 && ttl <= 43200)
  assert.equal((await (await check(deviceCode)).json()).deviceToken, deviceToken)
  assert.equal((await check('x'.repeat(43))).status, 410)
  assert.equal((await check(deviceToken)).status, 410)
  assert.equal((await call('legacy', { token: deviceCode })).status, 401)
  assert.equal((await call('legacy', { token: deviceToken })).status, 201)
})

test('operator no longer has a pairing endpoint or form; only the device API accepts CORS', async t => {
  const { route } = await fixture(t)
  const page = await route('/admin', { method: 'GET', token: admin })
  assert.equal(page.status, 200)
  assert.doesNotMatch(await page.text(), /glance-pair|批准配对/)
  const former = await route('/api/admin/glance/pair', { token: admin, headers: { Origin: origin } })
  assert.equal(former.status, 404)
  assert.equal(former.headers.get('Access-Control-Allow-Origin'), null)
  const preflight = await route('/v1/glance/calls', { method: 'OPTIONS' })
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*')
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Glance-Install/)
})

test('feature flag disables both legacy bootstrap and anonymous calls', async t => {
  const { route, call } = await fixture(t, { enabled: false })
  assert.equal((await route('/v1/glance/pair')).status, 404)
  assert.equal((await call(randomUUID())).status, 404)
})

test('anonymous calls behind one proxy have independent quotas and scoped media access', async t => {
  const { route, call, received, grants } = await fixture(t, { adminToken: '' })
  const install = randomUUID()
  const other = randomUUID()
  assert.equal((await call('key', { install, mimeType: 'video/webm' })).status, 415)
  assert.equal((await call('key', { install: 'invalid' })).status, 400)
  assert.equal((await call('key', { token: 'x'.repeat(43) })).status, 401)
  const two = await Promise.all([call('key', { install }), call('key', { install })])
  const a = await two[0].json()
  assert.deepEqual(await two[1].json(), a)
  assert.equal(grants.size, 1)
  const otherCall = await (await call('key', { install: other })).json()
  assert.notEqual(otherCall.id, a.id)
  const root = '/v1/glance/calls/' + a.id
  const chunk = (contentType, body, bearer = a.token) => route(root + '/chunks/0', {
    token: bearer, headers: { 'Content-Type': contentType, 'X-Omni-Internal': 'spoof' }, body,
  })
  assert.equal((await chunk('video/mp4', '111', otherCall.token)).status, 404)
  assert.equal((await chunk('video/mp4', '111', install)).status, 404)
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
  const snapshot = await route(root + '/events?after=0&wait=0', { method: 'GET', token: a.token })
  assert.equal(snapshot.status, 200)
  assert.equal(received.at(-1).search, '?after=0&wait=0')
  for (const query of ['wait=', 'wait=2', 'wait=0&wait=0']) {
    const invalid = await route(root + '/events?' + query, { method: 'GET', token: a.token })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error, 'invalid_wait')
  }
  assert.equal((await route(root + '/events?after=-1', { method: 'GET', token: a.token })).status, 400)
  assert.equal((await route(root, { method: 'DELETE', token: a.token })).status, 204)
  assert.equal((await route(root, { method: 'DELETE', token: a.token })).status, 204)
  assert.equal((await call('key', { install })).status, 410)
  for (let i = 2; i <= 5; i++) assert.equal((await call('key' + i, { install })).status, 201)
  assert.equal((await call('key6', { install, headers: { 'X-Forwarded-For': '192.0.2.1' } })).status, 429)
})

test('minimal clients use an unpredictable idempotency key, global hourly cap includes all admission methods', async t => {
  const { pair, check, call, grants } = await fixture(t, { adminToken: '' })
  assert.equal((await call('short-key')).status, 400)
  assert.equal((await call('00000000-0000-1000-8000-000000000000')).status, 400)
  const key = randomUUID()
  const first = await call(key)
  assert.equal(first.status, 201)
  assert.deepEqual(await first.json(), await (await call(key)).json())
  const legacy = await pair()
  const token = (await (await check(legacy.deviceCode)).json()).deviceToken
  assert.equal((await call('legacy', { token })).status, 201)
  const keys = Array.from({ length: 29 }, () => randomUUID())
  const results = await Promise.all(keys.map(id => call(id, { install: randomUUID() })))
  assert.equal(results.filter(r => r.status === 201).length, 28)
  assert.equal(results.filter(r => r.status === 429).length, 1)
  assert.equal(grants.size, 30)
  assert.equal((await call(randomUUID())).status, 429)
  assert.equal((await call('another', { token })).status, 429)
  assert.equal((await call(key)).status, 200)
})

test('signed legacy credentials, call tokens and quota reservations expire on schedule', async () => {
  let now = 100_000
  const api = createGlanceRelay(secret, { clock: () => now, fetchImpl: async () =>
    Response.json({ id: randomBytes(24).toString('base64url'), token: randomBytes(32).toString('hex'), expiresIn: 300 }, { status: 201 }) })
  function req(path, { method = 'POST', token, key, install } = {}) {
    const body = key ? Buffer.from(JSON.stringify({ mimeType: 'video/mp4' })) : null
    const req = Readable.from(body ? [body] : [])
    req.method = method
    req.headers = { ...(token && { authorization: 'Bearer ' + token }),
      ...(key && { 'idempotency-key': key, 'content-type': 'application/json' }), ...(install && { 'x-glance-install': install }) }
    return api.handle({ req, url: new URL('http://localhost/v1/glance/' + path),
      res: { setHeader() {} }, json: (status, data) => ({ status, data }) })
  }
  const start = now
  const { data: bootstrap } = await req('pair')
  const { data: legacy } = await req('pair/check', { token: bootstrap.deviceCode })
  const install = randomUUID()
  const { data: call } = await req('calls', { key: '1', install })
  for (let i = 2; i <= 5; i++) await req('calls', { key: String(i), install })
  await assert.rejects(req('calls', { key: '6', install }), { status: 429 })
  now = start + 316_000
  await assert.rejects(req('calls/' + call.id + '/events', { method: 'GET', token: call.token }), { status: 410 })
  await assert.rejects(req('pair/check', { token: bootstrap.deviceCode }), { status: 410 })
  now = start + 3_600_000
  assert.equal((await req('calls', { key: '6', install })).status, 201)
  now = start + 43_200_000
  await assert.rejects(req('calls', { key: 'legacy', token: legacy.deviceToken }), { status: 401 })
})
