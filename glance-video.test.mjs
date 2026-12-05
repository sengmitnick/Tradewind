import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { createService, readConfig } from './server.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const videoPath = '/v1/glance/video/sessions'
const legacyPath = '/v1/glance/calls'
const controlPath = '/v1/glance/voice/sessions/'
const sidecar = 'http://127.0.0.1:18770'
const secret = 'test-worker-secret-1234567890'
const agoraEnv = { AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32),
  AGORA_PIPELINE_ID: 'studio-pipeline', AGORA_AREA: 'CN', AGORA_WHIP_BASE_URL: 'https://test-whip.example' }

async function fixture(t, fetchImpl, env = {}) {
  const { databaseUrl } = await createTestDatabase(t)
  const config = readConfig({ PUBLIC_ORIGIN: 'https://glance.test', CREDENTIAL_KEY: randomBytes(32).toString('base64'),
    DATABASE_URL: databaseUrl, OMNI_INTERNAL_SECRET: secret, GLANCE_RELAY_ENABLED: 'true', ...agoraEnv, ...env })
  const service = await createService(config, { fetchImpl, worker: false })
  await new Promise(r => service.server.listen(0, '127.0.0.1', r))
  t.after(() => service.stop())
  return (path, { method = 'POST', token, ids, body, headers = {} } = {}) =>
    fetch('http://127.0.0.1:' + service.server.address().port + path, {
      method, headers: { ...ids, ...headers, ...(token && { authorization: 'Bearer ' + token }),
        ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body),
    })
}

function identifiers() {
  return { 'x-glance-install': randomUUID(), 'idempotency-key': randomUUID() }
}

function makeReceipt() {
  return { id: randomBytes(24).toString('base64url'), token: randomBytes(32).toString('hex'), nextSeq: 0, expiresIn: 300 }
}

test('explicit Shengwang video sessions work with no Bailian credentials and expose only worker capabilities', async t => {
  const receipt = makeReceipt(), ids = identifiers()
  const inputs = [], providers = [], media = []
  let control
  const request = await fixture(t, async (url, init) => {
    const target = new URL(url)
    if (target.origin !== sidecar) {
      assert.match(target.hostname, /\.sd-rtn\.com$/)
      providers.push({ path: target.pathname, data: init.body ? JSON.parse(init.body) : null })
      return Response.json(target.pathname.endsWith('/join') ? { agent_id: 'visual-agent' } : {})
    }
    assert.equal(init.headers['X-Omni-Internal'], secret)
    if (target.pathname === '/calls') {
      const input = JSON.parse(init.body)
      inputs.push(input)
      assert.equal(input.provider, 'shengwang')
      assert.equal(input.mimeType, 'video/mp4')
      assert.equal(input.agora.whip.baseURL, agoraEnv.AGORA_WHIP_BASE_URL)
      assert.ok(!init.body.includes(agoraEnv.AGORA_APP_CERTIFICATE))
      control = input.agora
      return Response.json({ ...receipt, provider: 'shengwang', agora: control }, { status: inputs.length === 1 ? 201 : 200 })
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + receipt.token)
    media.push(target.pathname + target.search)
    if (target.pathname.endsWith('/chunks/0')) {
      assert.equal(init.body.toString(), 'mp4')
      return Response.json({ nextSeq: 1 })
    }
    if (target.pathname.endsWith('/events')) return Response.json({ cursor: 1, events: [{ id: 1, type: 'audio', data: 'AQI=' }], more: false, closed: false })
    assert.equal(init.method, 'DELETE')
    return new Response(null, { status: 204 })
  })
  const preflight = await request(videoPath, { method: 'OPTIONS' })
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Idempotency-Key/)
  for (const status of [201, 200]) {
    const created = await request(videoPath, { ids, body: { mimeType: 'video/mp4', provider: 'other', agora: 'untrusted' } })
    assert.equal(created.status, status)
    assert.deepEqual(await created.json(), receipt)
  }
  assert.deepEqual(providers, [])
  assert.equal(inputs[0].agora.id, inputs[1].agora.id)
  assert.equal(inputs[0].agora.token, inputs[1].agora.token)
  const controlRoute = controlPath + control.id + '/'
  assert.equal((await request(controlRoute + 'start', { token: receipt.token })).status, 401)
  const running = await request(controlRoute + 'start', { token: control.token })
  assert.deepEqual(await running.json(), { agent: 'running' })
  assert.ok(providers[0].path.endsWith('/join'))
  const join = providers[0].data
  assert.equal(join.pipeline_id, agoraEnv.AGORA_PIPELINE_ID)
  assert.deepEqual(join.properties.remote_rtc_uids, [control.whip.uid])
  assert.equal(join.properties.channel, control.whip.channel)
  assert.deepEqual(join.properties.llm.input_modalities, ['text', 'image'])
  assert.deepEqual(join.properties.llm.params, { model: 'qwen3.6-plus', enable_thinking: false })
  assert.match(join.properties.llm.system_messages[0].content, /画面/)
  assert.equal((await request(controlRoute + 'renew', { token: control.token })).status, 200)
  const call = videoPath + '/' + receipt.id
  assert.equal((await request(legacyPath + '/' + receipt.id, { token: receipt.token, method: 'DELETE' })).status, 404)
  assert.equal((await request(call, { token: control.token, method: 'DELETE' })).status, 404)
  assert.equal((await request(call + '/chunks/0', { token: receipt.token, body: { mimeType: 'video/mp4', data: 'bXA0' } })).status, 200)
  const events = await request(call + '/events?after=0&wait=0', { method: 'GET', token: receipt.token })
  assert.equal((await events.json()).events[0].type, 'audio')
  assert.equal((await request(call, { method: 'DELETE', token: receipt.token })).status, 204)
  assert.equal((await request(controlRoute + 'stop', { token: control.token })).status, 200)
  assert.deepEqual(providers.map(p => p.path.split('/').at(-1)), ['join', 'leave'])
  assert.equal(media.length, 3)
})

test('failed worker admission does not leak a video reservation, accept a wrong provider or consume its quota', async t => {
  const receipt = makeReceipt(), ids = identifiers()
  let mode = 'old', dismissals = 0, admissions = 0
  const request = await fixture(t, async (url, init) => {
    assert.equal(new URL(url).origin, sidecar)
    if (init.method === 'DELETE') { dismissals++; return new Response(null, { status: 204 }) }
    admissions++
    if (mode === 'full') return Response.json({ error: 'capacity details' }, { status: 429 })
    return Response.json(mode === 'old' ? receipt : { ...receipt, provider: 'shengwang' }, { status: 201 })
  })
  const create = () => request(videoPath, { ids, body: { mimeType: 'video/mp4' } })
  assert.equal((await create()).status, 502)
  assert.equal(dismissals, 1)
  mode = 'full'
  for (let i = 0; i < 6; i++) {
    ids['idempotency-key'] = randomUUID()
    const result = await create()
    assert.equal(result.status, 429)
    assert.deepEqual(await result.json(), { error: 'video_admission_failed' })
  }
  mode = 'ready'
  assert.equal((await create()).status, 201)
  assert.equal(admissions, 8)
})

test('an unavailable visual service never routes a request to Bailian', async t => {
  const request = await fixture(t, () => { throw Error('unexpected provider request') }, { AGORA_PIPELINE_ID: '' })
  const result = await request(videoPath, { ids: identifiers(), body: { mimeType: 'video/mp4' } })
  assert.equal(result.status, 503)
  assert.deepEqual(await result.json(), { error: 'video_not_configured' })
})

test('hanging up before the first media chunk releases the visual agent slot without a cloud join', async t => {
  let reservation
  const request = await fixture(t, async (url, init) => {
    assert.equal(new URL(url).origin, sidecar)
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    reservation = JSON.parse(init.body).agora
    return Response.json({ ...makeReceipt(), provider: 'shengwang' }, { status: 201 })
  })
  const ids = identifiers()
  const create = () => request(videoPath, { ids, body: { mimeType: 'video/mp4' } })
  const receipt = await (await create()).json()
  assert.equal((await request(videoPath + '/' + receipt.id, { token: receipt.token, method: 'DELETE' })).status, 204)
  const lateStart = await request(controlPath + reservation.id + '/start', { token: reservation.token })
  assert.equal(lateStart.status, 410)
  ids['idempotency-key'] = randomUUID()
  assert.equal((await create()).status, 201)
})
