import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

const legacyProofSeconds = 300
const legacyDeviceSeconds = 43_200
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const hour = 3_600_000
const chunkBytes = 2 * 1024 * 1024
const sidecarOrigin = 'http://127.0.0.1:18770'
const error = (status, code) => Object.assign(new Error(code), { status, code })
const digest = value => createHash('sha256').update(value).digest()
const expires = (now, seconds) => now + seconds * 1000

function bearer(req) {
  const match = /^Bearer ([a-zA-Z0-9_-]{32,128})$/i.exec(req.headers.authorization || '')
  if (!match) throw error(401, 'invalid_token')
  return match[1]
}

function requireMethod(req, method) {
  if (req.method !== method) throw error(405, 'method_not_allowed')
}

function mimeType(value) {
  if (typeof value !== 'string' || value.length > 128 ||
      !/^video\/mp4(?:\s*;\s*codecs\s*=\s*["a-zA-Z0-9,. _-]+)?$/i.test(value)) throw error(415, 'mp4_required')
  return 'video/mp4'
}

async function readLimited(stream, limit) {
  const parts = []
  let size = 0
  // Let the HTTP server send a 413 even for a chunked request exceeding its limit.
  const chunks = stream.iterator ? stream.iterator({ destroyOnReturn: false }) : stream
  for await (const chunk of chunks) {
    size += chunk.length
    if (size > limit) throw error(413, 'request_too_large')
    parts.push(chunk)
  }
  return Buffer.concat(parts, size)
}

function parseJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')) }
  catch { throw error(400, 'invalid_json') }
}

async function readInput(req, limit) {
  if ((req.headers['content-encoding'] || 'identity') !== 'identity') throw error(415, 'encoding_unsupported')
  if (Number(req.headers['content-length']) > limit) throw error(413, 'request_too_large')
  return readLimited(req, limit)
}

async function readChunk(req) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type === 'application/json') {
    const input = parseJson(await readInput(req, Math.ceil(chunkBytes / 3) * 4 + 1024))
    mimeType(input?.mimeType)
    const value = input.data
    if (typeof value !== 'string' || !value || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
      throw error(400, 'invalid_base64')
    }
    const data = Buffer.from(value, 'base64')
    if (data.length > chunkBytes) throw error(413, 'request_too_large')
    return data
  }
  if (type !== 'application/octet-stream') mimeType(req.headers['content-type'])
  const data = await readInput(req, chunkBytes)
  if (!data.length) throw error(400, 'empty_chunk')
  return data
}

export function createGlanceRelay(secret, { fetchImpl = fetch, clock = Date.now, voice } = {}) {
  const tickets = new Map()
  const calls = new Map()
  const sign = (scope, value) => createHmac('sha256', secret).update(scope + '/' + value).digest('hex')

  function sweep(now) {
    for (const [grant, ticket] of tickets) if (ticket.at + hour <= now) tickets.delete(grant)
    for (const [id, call] of calls) if (call.until <= now) calls.delete(id)
  }

  // Version 0.1.7 polls once with a proof, then uses the returned device bearer for 12 hours.
  // Both values are signed so restarting the gateway needs no pending approval records.
  function legacyToken(kind, payload) {
    return payload + '-' + sign('legacy-' + kind, payload)
  }

  function readLegacy(token, kind, ttl, status, code) {
    const match = /^(\d{1,12}-[0-9a-f]{32})-([0-9a-f]{64})$/.exec(token)
    if (!match || !timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(sign('legacy-' + kind, match[1]), 'hex'))) {
      throw error(status, code)
    }
    const issued = Number(match[1].split('-')[0])
    const age = Math.floor(clock() / 1000) - issued
    if (age < 0 || age >= ttl) throw error(status, code)
    return { payload: match[1], age }
  }

  function beginLegacy(ctx) {
    const payload = Math.floor(clock() / 1000) + '-' + randomBytes(16).toString('hex')
    return ctx.json(201, {
      deviceCode: legacyToken('proof', payload), userCode: String(randomInt(1_000_000)).padStart(6, '0'),
      expiresIn: legacyProofSeconds,
    })
  }

  function checkLegacy(ctx) {
    const { payload, age } = readLegacy(bearer(ctx.req), 'proof', legacyProofSeconds, 410, 'pair_expired')
    return ctx.json(200, { deviceToken: legacyToken('device', payload), expiresIn: legacyDeviceSeconds - age })
  }

  function callOwner(req, key) {
    if (req.headers.authorization !== undefined) {
      const { payload } = readLegacy(bearer(req), 'device', legacyDeviceSeconds, 401, 'device_unauthorized')
      return sign('legacy-owner', payload)
    }
    const install = req.headers['x-glance-install']
    if (install !== undefined) {
      if (typeof install !== 'string' || !uuidV4.test(install)) throw error(400, 'invalid_install_id')
      return sign('install', install.toLowerCase())
    }
    // Minimal clients can supply just an unpredictable key. Their retries share a call,
    // while clients behind the same reverse proxy keep separate call credentials.
    if (!uuidV4.test(key)) throw error(400, 'random_idempotency_key_required')
    return sign('anonymous', key)
  }

  async function forward(path, method, headers, body) {
    try {
      const response = await fetchImpl(sidecarOrigin + path, {
        method, headers: { ...headers, 'X-Omni-Internal': secret }, body,
        redirect: 'error', signal: AbortSignal.timeout(12_000),
      })
      const data = response.status === 204 ? null : parseJson(await readLimited(response.body, 192 * 1024))
      return { status: response.status, data }
    } catch (err) {
      throw error(err.name === 'TimeoutError' ? 504 : 503, 'relay_unavailable')
    }
  }

  async function createCall(ctx, video) {
    const key = ctx.req.headers['idempotency-key']
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(key)) throw error(400, 'invalid_idempotency_key')
    if ((ctx.req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw error(415, 'json_required')
    const mime = mimeType(parseJson(await readInput(ctx.req, 4096))?.mimeType)
    const owner = callOwner(ctx.req, key)
    const grant = sign(video ? 'video-grant' : 'grant', owner + '/' + key)
    const now = clock()
    sweep(now)
    const existing = tickets.get(grant)
    if (existing?.call) {
      const call = existing.call
      if (call.closed || call.until <= now) throw error(410, 'call_expired')
      // The worker supplies the current sequence and rejects a call that timed out while idle.
    } else if (!existing && (tickets.size >= 30 || [...tickets.values()].filter(ticket => ticket.owner === owner).length >= 5)) {
      throw error(429, 'call_limit')
    }
    // Reserve before the asynchronous sidecar request. Ambiguous timeouts can be retried
    // with the same key without opening another slot or charging the quota twice.
    const ticket = existing || { at: now, owner }
    if (!ticket.pending) {
      const admission = { mimeType: mime }
      if (video) {
        const agora = voice.reserveVideo(ctx.req)
        Object.assign(admission, { provider: 'shengwang', agora })
      }
      tickets.set(grant, ticket)
      ticket.pending = forward('/calls', 'POST', {
        'Content-Type': 'application/json', 'X-Omni-Owner': owner, 'X-Omni-Grant': grant,
      }, JSON.stringify(admission)).then(async result => {
        if (result.status === 200 || result.status === 201) {
          const { id, token, expiresIn, nextSeq } = result.data || {}
          if (!/^[A-Za-z0-9_-]{16,96}$/.test(id || '') || !/^[A-Za-z0-9_-]{32,128}$/.test(token || '') ||
              !Number.isInteger(expiresIn) || expiresIn < 0 || expiresIn > 300) throw error(502, 'invalid_call_receipt')
          if (video && (result.data.provider !== 'shengwang' || !Number.isSafeInteger(nextSeq) || nextSeq < 0)) {
            if (!ticket.call) {
              await forward('/calls/' + id, 'DELETE', { Authorization: 'Bearer ' + token }).catch(() => {})
              voice.cancelVideo(admission.agora.id)
              tickets.delete(grant)
            }
            throw error(502, 'invalid_call_receipt')
          }
          if (!ticket.call) {
            ticket.call = { video, controlId: admission.agora?.id, hashedToken: digest(token),
              until: expires(clock(), expiresIn + 15), uploads: 0, polls: 0 }
            calls.set(id, ticket.call)
          }
          if (video) return { status: result.status, data: { id, token, expiresIn, nextSeq } }
        } else if (!ticket.call && (!video || (result.status >= 400 && result.status < 500))) {
          if (video) voice.cancelVideo(admission.agora.id)
          tickets.delete(grant)
        }
        if (video && result.status >= 400) return { status: result.status, data: { error: 'video_admission_failed' } }
        return result
      }).finally(() => { ticket.pending = null })
    }
    const result = await ticket.pending
    return ctx.json(result.status, result.data)
  }

  async function useCall(ctx, match, video) {
    const [, id, seq, events] = match
    const req = ctx.req
    const token = bearer(req)
    const call = calls.get(id)
    if (!call || call.video !== video || !timingSafeEqual(call.hashedToken, digest(token))) throw error(404, 'call_not_found')
    if (call.until <= clock()) throw error(410, 'call_expired')
    let path = '/calls/' + id
    const headers = { Authorization: 'Bearer ' + token }
    let slot
    if (seq !== undefined) {
      requireMethod(req, 'POST')
      if (call.closed) throw error(410, 'call_expired')
      if (call.uploads) throw error(429, 'chunk_in_progress')
      path += '/chunks/' + seq
      headers['Content-Type'] = 'video/mp4'
      slot = 'uploads'
    } else if (events) {
      requireMethod(req, 'GET')
      const after = ctx.url.searchParams.get('after') ?? '0'
      if (!/^\d{1,12}$/.test(after)) throw error(400, 'invalid_cursor')
      const wait = ctx.url.searchParams.getAll('wait')
      if (wait.length && (wait.length !== 1 || wait[0] !== '0')) throw error(400, 'invalid_wait')
      if (call.polls >= 2) throw error(429, 'poll_limit')
      path += '/events?after=' + after + (wait.length ? '&wait=0' : '')
      slot = 'polls'
    } else {
      requireMethod(req, 'DELETE')
      if (call.closed) { ctx.res.writeHead(204); return ctx.res.end() }
    }
    if (slot) call[slot]++
    try {
      const result = await forward(path, req.method, headers, slot === 'uploads' ? await readChunk(req) : undefined)
      if (video && ((req.method === 'DELETE' && [204, 404, 410].includes(result.status)) ||
          (events && result.data?.closed === true))) voice.closeVideo(call.controlId)
      if (result.status === 204) {
        call.closed = true
        ctx.res.writeHead(204)
        return ctx.res.end()
      }
      return ctx.json(result.status, result.data)
    } finally { if (slot) call[slot]-- }
  }

  async function handle(ctx) {
    const { req, res, url } = ctx
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key, X-Glance-Install',
        'Access-Control-Max-Age': '600',
      })
      return res.end()
    }
    const path = url.pathname.slice('/v1/glance'.length)
    if (path === '/pair' || path === '/pair/check') {
      requireMethod(req, 'POST')
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
        const body = (await readInput(req, 128)).toString('utf8').trim()
        if (body && !/^\{\s*\}$/.test(body)) throw error(400, 'empty_body_required')
      }
      return path === '/pair' ? beginLegacy(ctx) : checkLegacy(ctx)
    }
    const video = path === '/video/sessions' || path.startsWith('/video/sessions/')
    if (video && !voice) throw error(503, 'video_not_configured')
    const callPath = video ? '/calls' + path.slice('/video/sessions'.length) : path
    if (callPath === '/calls') {
      requireMethod(req, 'POST')
      return createCall(ctx, video)
    }
    const match = /^\/calls\/([a-zA-Z0-9_-]{16,96})(?:\/chunks\/(\d{1,12})|\/(events))?$/.exec(callPath)
    if (!match) throw error(404, 'not_found')
    return useCall(ctx, match, video)
  }
  return { handle }
}
