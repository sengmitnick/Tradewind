import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { acceptClip, answerVisionTurn, pollDemand } from './vision-clips.mjs'
import { createVoiceAgentFactory, whipCredential } from './agora-voice.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const sessionsPath = '/v1/glance/voice/sessions'
const actionPath = /^\/v1\/glance\/voice\/sessions\/([a-f0-9-]{36})\/(start|stop|renew|token|demand|clips)$/
const hour = 3_600_000
const leaseMs = 90_000
const maxDurationMs = 300_000
const fail = (status, code) => Object.assign(new Error(code), { status, code })
const hash = input => createHash('sha256').update(input).digest()

export function createVoiceSessions(config, { fetchImpl = fetch, clock = Date.now,
  createAgent = config && createVoiceAgentFactory(config, fetchImpl) } = {}) {
  const records = new Map()
  let shuttingDown = false

  function lease(record) {
    return { expiresAt: record.expiry, renewAfterMs: Math.max(1, Math.floor((record.expiry - clock()) / 3)) }
  }

  function close(record) {
    record.closing = true
    record.wake?.()
    record.ended?.abort()
    if (record.stopped) return Promise.resolve()
    if (!record.stopWork) {
      record.stopWork = (async () => {
        try { await record.startWork } catch {}
        await record.agent?.stop()
        record.stopped = true
      })().finally(() => { record.stopWork = null })
    }
    return record.stopWork
  }

  async function sweep() {
    const jobs = []
    for (const [id, record] of records) {
      if (record.stopped && record.created + hour <= clock()) records.delete(id)
      else if (!record.stopped && (record.closing || record.expiry <= clock())) jobs.push(close(record))
    }
    await Promise.allSettled(jobs)
  }

  function requireOpen(record) {
    if (record.closing || record.expiry <= clock()) {
      void close(record).catch(() => {})
      throw fail(410, 'voice_session_ended')
    }
  }

  function reserve(req, mode) {
    if (shuttingDown) throw fail(503, 'voice_stopping')
    const install = req.headers['x-glance-install']
    const key = req.headers['idempotency-key']
    if (!uuid.test(install || '')) throw fail(400, 'invalid_install_id')
    if (!uuid.test(key || '')) throw fail(400, 'random_idempotency_key_required')
    const now = clock()
    const owner = hash(install.toLowerCase()).toString('hex')
    const grant = hash(mode + '/' + owner + '/' + key.toLowerCase()).toString('hex')
    let own = 0, total = 0, active = 0, ownerActive = false
    for (const record of records.values()) {
      if (record.created + hour > now) {
        if (record.grant === grant) { requireOpen(record); return { record, status: 200 } }
        total++
        if (record.owner === owner) own++
      }
      if (!record.stopped) {
        active++
        if (record.owner === owner) ownerActive = true
      }
    }
    if (active >= 4 || ownerActive) throw fail(429, 'voice_busy')
    if (own >= 5 || total >= 30) throw fail(429, 'voice_quota_exceeded')
    const id = randomUUID()
    const record = { id, mode, owner, grant, channel: 'glance-' + id, uid: 'aiui-' + id,
      capability: randomBytes(32).toString('base64url'), created: now, deadline: now + maxDurationMs,
      expiry: now + leaseMs, closing: false, stopped: false }
    if (mode === 'camera') {
      record.modelToken = randomBytes(32).toString('base64url')
      record.ended = new AbortController()
    }
    records.set(id, record)
    return { record, status: 201 }
  }

  function authorize(req, id, model = false) {
    const credential = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.headers.authorization || '')
    if (!credential) throw fail(401, 'invalid_token')
    const record = records.get(id)
    const expected = model ? record?.modelToken : record?.capability
    if (!expected || !timingSafeEqual(Buffer.from(expected), Buffer.from(credential[1]))) throw fail(404, 'voice_session_not_found')
    return record
  }

  // Keep short-lived WHIP credentials inside the hard session deadline.
  function whip(record) {
    return whipCredential(config, record.channel, Math.min(clock() + leaseMs, record.deadline))
  }

  function receipt(record) {
    return { id: record.id, token: record.capability, ...(record.mode === 'camera' ? { vision: true, videoInput: 'mp4' } : {}), lease: lease(record),
      whip: { baseURL: config.whip, channel: record.channel, uid: record.uid, ...whip(record) } }
  }

  // The relay worker is the sole RTC participant for this wearer. Its private
  // receipt authorizes only this reservation, using the same lease and teardown as voice.
  function reserveVideo(req) {
    if (!config) throw fail(503, 'video_not_configured')
    return receipt(reserve(req, 'video').record)
  }

  function cancelVideo(id) {
    const record = records.get(id)
    if (record?.mode !== 'video') return
    // An admission rejection from the worker must not consume an hourly slot.
    if (!record.startWork) records.delete(id)
    else void close(record).catch(() => {})
  }

  function closeVideo(id) {
    const record = records.get(id)
    if (record?.mode === 'video') void close(record).catch(() => {})
  }

  async function handle({ req, res, url, json, body }) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key, X-Glance-Install, X-Vision-Request, X-Clip-Age-Ms, X-Clip-Duration-Ms' })
      return res.end()
    }
    const callback = /^\/v1\/glance\/voice\/sessions\/([a-f0-9-]{36})\/llm\/chat\/completions$/.exec(url.pathname)
    if (callback && req.method === 'POST') {
      const record = authorize(req, callback[1], true)
      requireOpen(record)
      return answerVisionTurn({ req, res, record, config, fetchImpl, clock })
    }
    const create = url.pathname === sessionsPath
    const route = actionPath.exec(url.pathname)
    if (!create && !route) throw fail(404, 'not_found')
    if (req.method !== 'POST') throw fail(405, 'method_not_allowed')
    if (!config) throw fail(503, 'voice_not_configured')
    if (route && ['demand', 'clips'].includes(route[2])) {
      const record = authorize(req, route[1])
      requireOpen(record)
      if (record.mode !== 'camera') throw fail(409, 'vision_not_enabled')
      return route[2] === 'demand' ? pollDemand(record, res, json, clock) : acceptClip(record, req, json, clock)
    }
    let vision = false
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
      const data = await body()
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          Object.keys(data).some(k => !create || !['tools', 'vision'].includes(k)) ||
          ('vision' in data && typeof data.vision !== 'boolean') ||
          ('tools' in data && (!Array.isArray(data.tools) || data.tools.length))) throw fail(400, 'invalid_voice_request')
      vision = data.vision === true
    }
    if (create) {
      const { record, status } = reserve(req, vision && config.vision ? 'camera' : 'voice')
      return json(status, receipt(record))
    }
    const [, id, action] = route
    const record = authorize(req, id)
    if (action === 'stop') {
      try { await close(record) } catch { throw fail(502, 'voice_stop_pending') }
      return json(200, { stopped: true })
    }
    requireOpen(record)
    if (action === 'renew') {
      record.expiry = Math.min(clock() + leaseMs, record.deadline)
      return json(200, { lease: lease(record) })
    }
    if (action === 'token') return json(200, whip(record))
    if (!record.startWork) {
      record.startWork = Promise.resolve().then(() => {
        requireOpen(record)
        record.agent = createAgent(record)
        return record.agent.start()
      })
    }
    try { await record.startWork }
    catch { void close(record).catch(() => {}); throw fail(502, 'voice_start_failed') }
    requireOpen(record)
    return json(200, { agent: 'running' })
  }

  const timer = config && setInterval(() => { void sweep() }, 5000).unref()
  return { handle, sweep, reserveVideo, cancelVideo, closeVideo, async shutdown() {
    shuttingDown = true
    clearInterval(timer)
    await Promise.allSettled([...records.values()].filter(r => !r.stopped).map(close))
  } }
}
