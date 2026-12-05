import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { createVoiceAgentFactory, readVoiceConfig } from './agora-voice.mjs'
import { createVoiceSessions } from './voice-sessions.mjs'
import { createService, readConfig } from './server.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const route = '/v1/glance/voice/sessions'
const env = { AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32), AGORA_PIPELINE_ID: 'studio-test',
  AGORA_WHIP_BASE_URL: 'https://ap-webrtc-whip.ap.sd-rtn.com' }
const config = readVoiceConfig(env)
const ids = (owner = randomUUID(), key = randomUUID()) => ({ 'x-glance-install': owner, 'idempotency-key': key })
const auth = token => ({ authorization: 'Bearer ' + token })

test('HTTP reserve, genuine SDK REST join/leave and independent WHIP credential', async t => {
  const { databaseUrl } = await createTestDatabase(t)
  const requests = []
  const settings = readConfig({ ...env, DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: 'https://voice.test',
    CREDENTIAL_KEY: randomBytes(32).toString('base64') })
  const service = await createService(settings, { worker: false, fetchImpl: async (url, init) => {
    requests.push({ url: new URL(url), body: init.body ? JSON.parse(init.body) : null,
      headers: new Headers(init.headers) })
    return Response.json(new URL(url).pathname.endsWith('/join') ? { agent_id: 'test-agent' } : {})
  } })
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve))
  t.after(() => service.stop())
  const base = 'http://127.0.0.1:' + service.server.address().port + route
  const post = (path = '', headers = {}, body) => fetch(base + path, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  const preflight = await fetch(base, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-Glance-Install/)
  assert.equal((await post('', ids(), { tools: ['unknown'] })).status, 400)
  assert.equal((await post()).status, 400)
  const headers = ids()
  const result = await post('', headers, { tools: [] })
  assert.equal(result.status, 201)
  const info = await result.json()
  assert.equal((await post('', headers)).status, 200)
  assert.equal((await (await post('', headers)).json()).token, info.token)
  assert.deepEqual(requests, [])
  const [header, payload, signature] = info.whip.token.split('.')
  assert.equal(signature, createHmac('sha256', config.certificate).update(header + '.' + payload).digest('base64url'))
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { version: '1.0', appID: config.appId,
    streamID: info.whip.channel, exp: info.whip.tokenExpiresAt / 1000, action: 'pub', enableSubAuth: true })
  assert.ok(info.whip.tokenExpiresAt - Date.now() <= 90_000)
  assert.notEqual(info.whip.token, info.token)
  assert.ok(!JSON.stringify(info).includes(config.certificate))
  const action = (name, token = info.token) => post('/' + info.id + '/' + name, auth(token))
  assert.equal((await action('start', 'A'.repeat(43))).status, 404)
  const starts = await Promise.all([action('start'), action('start')])
  for (const reply of starts) assert.deepEqual(await reply.json(), { agent: 'running' })
  assert.equal(requests.length, 1)
  const join = requests[0]
  assert.match(join.url.pathname, /\/cn\/api\/conversational-ai-agent\/v2\/projects\/[0-9a-f]+\/join$/)
  assert.equal(join.body.pipeline_id, env.AGORA_PIPELINE_ID)
  assert.equal(join.body.properties.channel, info.whip.channel)
  assert.deepEqual(join.body.properties.remote_rtc_uids, [info.whip.uid])
  assert.notEqual(join.body.properties.agent_rtc_uid, info.whip.uid)
  assert.equal(join.body.properties.enable_string_uid, true)
  assert.equal(join.headers.get('authorization'), 'agora token=' + join.body.properties.token)
  assert.match(join.body.properties.token, /^007/)
  assert.ok((await (await action('renew')).json()).lease.expiresAt >= info.lease.expiresAt)
  assert.ok((await (await action('token')).json()).tokenExpiresAt >= info.whip.tokenExpiresAt)
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await action('stop')).json(), { stopped: true })
  assert.equal((await action('start')).status, 410)
  assert.equal((await post('', headers)).status, 410)
  assert.equal(requests.length, 2)
  assert.match(requests[1].url.pathname, /\/agents\/test-agent\/leave$/)
})

function harness(t, createAgent, enabled = true) {
  let now = Date.now()
  const service = createVoiceSessions(enabled ? config : null, { clock: () => now, createAgent })
  t.after(() => service.shutdown())
  async function request(path, headers = {}, method = 'POST') {
    let status, data
    const ctx = { req: { headers, method }, res: { setHeader() {} }, url: { pathname: route + path },
      json(code, value) { status = code; data = value } }
    try { await service.handle(ctx) }
    catch (err) { if (!err.status) throw err; status = err.status; data = { error: err.code } }
    return { status, data }
  }
  return { reserve: (owner, key) => request('', ids(owner, key)), advance: ms => { now += ms }, service,
    action: (info, action) => request('/' + info.id + '/' + action, auth(info.token)) }
}

test('voice is independently disabled when credentials are incomplete', async t => {
  for (const overrides of [{ AGORA_AREA: 'bad' }, { AGORA_PIPELINE_ID: '' }, { AGORA_APP_CERTIFICATE: 'secret' },
    { AGORA_WHIP_BASE_URL: '' }, { AGORA_WHIP_BASE_URL: 'https://name:secret@host.example' },
    { AGORA_AGENTS_API_BASE_URL: 'http://host.example' }]) {
    assert.equal(readVoiceConfig({ ...env, ...overrides }), null)
  }
  assert.deepEqual(await harness(t, null, false).reserve(), { status: 503, data: { error: 'voice_not_configured' } })
})

test('stop racing join waits, and losing a leave reply is recoverable', async t => {
  const join = Promise.withResolvers(), started = Promise.withResolvers()
  let stops = 0, starts = 0
  const h = harness(t, () => ({
    start() { starts++; started.resolve(); return join.promise },
    stop() { stops++; if (stops === 1) throw Error('provider private detail') },
  }))
  const { data } = await h.reserve()
  const starting = h.action(data, 'start')
  await started.promise
  const stopping = h.action(data, 'stop')
  assert.equal(stops, 0)
  join.resolve()
  assert.equal((await starting).status, 410)
  assert.deepEqual(await stopping, { status: 502, data: { error: 'voice_stop_pending' } })
  await h.service.sweep()
  assert.deepEqual(await h.action(data, 'stop'), { status: 200, data: { stopped: true } })
  assert.deepEqual({ starts, stops }, { starts: 1, stops: 2 })
})

test('missing/disconnected clients expire and renewal cannot extend the hard cutoff', async t => {
  let stops = 0
  const h = harness(t, () => ({ async start() {}, async stop() { stops++ } }))
  const a = (await h.reserve()).data, b = (await h.reserve()).data
  await h.action(a, 'start')
  for (let i = 0; i < 4; i++) {
    h.advance(70_000)
    assert.equal((await h.action(a, 'renew')).status, 200)
    await h.service.sweep()
  }
  assert.equal((await h.action(b, 'renew')).status, 410)
  assert.equal(stops, 0)
  h.advance(20_000)
  await h.service.sweep()
  assert.equal(stops, 1)
  assert.equal((await h.action(a, 'token')).status, 410)
})

test('reservations have concurrent, per-install and global rolling limits', async t => {
  const h = harness(t, null)
  const owner = randomUUID(), key = randomUUID()
  const first = await h.reserve(owner, key)
  assert.equal((await h.reserve(owner, key)).data.id, first.data.id)
  assert.equal((await h.reserve(owner)).data.error, 'voice_busy')
  const more = await Promise.all([h.reserve(), h.reserve(), h.reserve()])
  assert.equal((await h.reserve()).status, 429)
  for (const result of [first, ...more]) await h.action(result.data, 'stop')
  for (let i = 0; i < 4; i++) await h.action((await h.reserve(owner)).data, 'stop')
  assert.equal((await h.reserve(owner)).data.error, 'voice_quota_exceeded')
  for (let i = 8; i < 30; i++) {
    const result = await h.reserve()
    assert.equal(result.status, 201)
    await h.action(result.data, 'stop')
  }
  assert.equal((await h.reserve()).data.error, 'voice_quota_exceeded')
  h.advance(3_600_000)
  await h.service.sweep()
  assert.equal((await h.reserve(owner)).status, 201)
})

test('ambiguous cloud join is reconciled only in the allocated channel', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const id = randomUUID()
  const channel = 'glance-' + id
  const calls = []
  const factory = createVoiceAgentFactory(config, async (url, init) => {
    const path = new URL(url)
    calls.push(path.pathname.split('/').pop())
    if (path.pathname.endsWith('/join')) return Response.json({}, { status: 503 })
    if (init.method === 'GET') {
      assert.equal(path.searchParams.get('channel'), channel)
      return Response.json({ data: { list: [{ agent_id: 'late-agent', channel }, { agent_id: 'other', channel: 'different' }] } })
    }
    assert.ok(path.pathname.endsWith('/agents/late-agent/leave'))
    return Response.json({}, { status: 404 })
  })
  const agent = factory({ id, channel, uid: 'aiui-' + id, deadline: now + 300_000 })
  await assert.rejects(agent.start())
  await assert.rejects(agent.stop(), /reconciliation pending/)
  now += 60_001
  await agent.stop()
  await agent.stop()
  assert.deepEqual(calls, ['join', 'agents', 'leave', 'agents', 'leave'])
})

test('only a spoken turn can request a recent MP4 and its model credential is isolated', async t => {
  const { readFile } = await import('node:fs/promises')
  const mp4 = await readFile(new URL('./test-support/vision-order.mp4', import.meta.url))
  const { databaseUrl } = await createTestDatabase(t)
  let join, completion
  const settings = readConfig({ ...env, DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: 'https://voice.test',
    OMNI_HOST: 'ws-test.cn-beijing.maas.aliyuncs.com', DASHSCOPE_API_KEY: 'test-key',
    CREDENTIAL_KEY: randomBytes(32).toString('base64') })
  const service = await createService(settings, { worker: false, fetchImpl: async (url, init) => {
    if (String(url).endsWith('/join')) {
      join = JSON.parse(init.body)
      return Response.json({ agent_id: 'visual-agent' })
    }
    if (String(url) === settings.voice.vision.endpoint) {
      completion = JSON.parse(init.body)
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-key')
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({})
  } })
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve))
  t.after(() => service.stop())
  const base = 'http://127.0.0.1:' + service.server.address().port
  function post(path, headers, body) { return fetch(base + path, { method: 'POST', headers, body }) }
  const { id, token, vision, videoInput } = await (await post(route, { ...ids(), 'Content-Type': 'application/json' },
    JSON.stringify({ tools: [], vision: true }))).json()
  assert.deepEqual([vision, videoInput], [true, 'mp4'])
  const session = route + '/' + id
  assert.equal((await post(session + '/start', auth(token))).status, 200)
  const llm = join.properties.llm
  assert.notEqual(llm.api_key, token)
  const modelPath = new URL(llm.url).pathname
  assert.equal((await post(modelPath, auth(token))).status, 404)
  assert.equal((await post(session + '/demand', auth(llm.api_key))).status, 404)
  const ask = () => post(modelPath, { ...auth(llm.api_key), 'content-type': 'application/json' }, JSON.stringify({
    stream: true, messages: [{ role: 'user', content: '看到了什么变化？' }],
  }))
  await (await ask()).text()
  assert.equal(typeof completion.messages.at(-1).content, 'string')
  assert.match(completion.messages[0].content, /没有收到眼镜录像/)
  const waiting = post(session + '/demand', auth(token))
  const speaking = ask()
  const { requestId } = await (await waiting).json()
  assert.ok(requestId)
  const headers = { ...auth(token), 'content-type': 'video/mp4', 'x-vision-request': requestId,
    'x-clip-duration-ms': '4200', 'x-clip-age-ms': '200' }
  assert.equal((await post(session + '/clips', { ...headers, 'x-vision-request': randomUUID() }, mp4)).status, 410)
  assert.equal((await post(session + '/clips', headers, 'short')).status, 422)
  assert.equal((await post(session + '/clips', headers, mp4)).status, 200)
  assert.equal((await (await speaking).text()).trim(), 'data: [DONE]')
  const media = completion.messages.at(-1).content[1]
  assert.equal(media.type, 'video_url')
  assert.deepEqual(Buffer.from(media.video_url.url.split(',')[1], 'base64'), mp4)
  assert.equal((await post(session + '/clips', headers, mp4)).status, 200)
  const longPoll = post(session + '/demand', auth(token))
  assert.equal((await post(session + '/stop', auth(token))).status, 200)
  assert.equal((await longPoll).status, 410)
})
