import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

const pairSeconds = 300
const deviceSeconds = 43_200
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

export function createGlanceRelay(secret, { fetchImpl = fetch, clock = Date.now } = {}) {
  const pairs = new Map() // Indexed by a human-readable, short-lived approval code.
  const proofs = new Map()
  const devices = new Map()
  const calls = new Map()
  const admissionsByIp = new Map()
  const sign = (scope, value) => createHmac('sha256', secret).update(scope + '/' + value).digest('hex')

  function sweep(now) {
    for (const [code, pair] of pairs) if (pair.until <= now) {
      pairs.delete(code)
      proofs.delete(pair.proof)
    }
    for (const [ip, quota] of admissionsByIp) if (quota.until <= now) admissionsByIp.delete(ip)
    for (const [owner, device] of devices) if (device.until <= now) devices.delete(owner)
    for (const [id, call] of calls) if (call.until <= now) calls.delete(id)
  }

  function beginPair(ctx) {
    const now = clock()
    sweep(now)
    // Trust the TCP peer only. Network-provided forwarding headers may be spoofed.
    const ip = ctx.req.socket.remoteAddress || 'unknown'
    const quota = admissionsByIp.get(ip) || { used: 0, until: expires(now, pairSeconds) }
    if (quota.used >= 10 || pairs.size >= 128 || devices.size >= 256) throw error(429, 'pair_limit')
    quota.used++
    admissionsByIp.set(ip, quota)
    let code
    do { code = String(randomInt(1_000_000)).padStart(6, '0') } while (pairs.has(code))
    const deviceCode = randomBytes(32).toString('base64url')
    const proof = sign('proof', deviceCode)
    const pair = { proof, until: expires(now, pairSeconds) }
    pairs.set(code, pair)
    proofs.set(proof, pair)
    return ctx.json(201, { userCode: code, deviceCode, expiresIn: pairSeconds })
  }

  async function approve(ctx) {
    requireMethod(ctx.req, 'POST')
    const code = (await ctx.body())?.code
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw error(400, 'invalid_pair_code')
    const now = clock()
    sweep(now)
    const pair = pairs.get(code)
    if (!pair) throw error(410, 'pair_expired')
    if (!pair.deviceToken) {
      if (devices.size >= 256) throw error(429, 'pair_limit')
      pair.deviceToken = randomBytes(32).toString('base64url')
      pair.deviceUntil = expires(now, deviceSeconds)
      devices.set(sign('owner', pair.deviceToken), { until: pair.deviceUntil, grants: new Map() })
    }
    return ctx.json(200, { approved: true })
  }

  function check(ctx) {
    const pair = proofs.get(sign('proof', bearer(ctx.req)))
    const now = clock()
    if (!pair || pair.until <= now) throw error(410, 'pair_expired')
    if (!pair.deviceToken) return ctx.json(202, { pending: true })
    return ctx.json(200, { deviceToken: pair.deviceToken, expiresIn: Math.ceil((pair.deviceUntil - now) / 1000) })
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

  async function createCall(ctx) {
    const owner = sign('owner', bearer(ctx.req))
    const device = devices.get(owner)
    if (!device || device.until <= clock()) throw error(401, 'device_unauthorized')
    const key = ctx.req.headers['idempotency-key']
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(key)) throw error(400, 'invalid_idempotency_key')
    if ((ctx.req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw error(415, 'json_required')
    const mime = mimeType(parseJson(await readInput(ctx.req, 4096))?.mimeType)
    const grant = sign('grant', owner + '/' + key)
    const now = clock()
    if (device.until <= now) throw error(401, 'device_unauthorized')
    for (const [id, attempt] of device.grants) if (attempt.at + hour <= now) device.grants.delete(id)
    const existing = device.grants.get(grant)
    if (existing?.call) {
      const call = existing.call
      if (call.closed || call.until <= now) throw error(410, 'call_expired')
      // The worker supplies the current sequence and rejects a call that timed out while idle.
    } else if (!existing && device.grants.size >= 5) {
      throw error(429, 'call_limit')
    }
    const ticket = existing || { at: now }
    device.grants.set(grant, ticket)
    if (!ticket.pending) {
      ticket.pending = forward('/calls', 'POST', {
        'Content-Type': 'application/json', 'X-Omni-Owner': owner, 'X-Omni-Grant': grant,
      }, JSON.stringify({ mimeType: mime })).then(result => {
        if (result.status === 200 || result.status === 201) {
          const { id, token, expiresIn } = result.data || {}
          if (!/^[A-Za-z0-9_-]{16,96}$/.test(id || '') || !/^[A-Za-z0-9_-]{32,128}$/.test(token || '') ||
              !Number.isInteger(expiresIn) || expiresIn < 0 || expiresIn > 300) throw error(502, 'invalid_call_receipt')
          if (!ticket.call) {
            sweep(clock())
            ticket.call = { hashedToken: digest(token), until: expires(clock(), expiresIn + 15), uploads: 0, polls: 0 }
            calls.set(id, ticket.call)
          }
        } else if (!ticket.call && result.status < 500) {
          device.grants.delete(grant)
        }
        return result
      }).finally(() => { ticket.pending = null })
    }
    const result = await ticket.pending
    return ctx.json(result.status, result.data)
  }

  async function useCall(ctx, match) {
    const [, id, seq, events] = match
    const req = ctx.req
    const token = bearer(req)
    const call = calls.get(id)
    if (!call || !timingSafeEqual(call.hashedToken, digest(token))) throw error(404, 'call_not_found')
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
      if (call.polls >= 2) throw error(429, 'poll_limit')
      path += '/events?after=' + after
      slot = 'polls'
    } else {
      requireMethod(req, 'DELETE')
      if (call.closed) { ctx.res.writeHead(204); return ctx.res.end() }
    }
    if (slot) call[slot]++
    try {
      const result = await forward(path, req.method, headers, slot === 'uploads' ? await readChunk(req) : undefined)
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
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key',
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
      return path === '/pair' ? beginPair(ctx) : check(ctx)
    }
    if (path === '/calls') {
      requireMethod(req, 'POST')
      return createCall(ctx)
    }
    const match = /^\/calls\/([a-zA-Z0-9_-]{16,96})(?:\/chunks\/(\d{1,12})|\/(events))?$/.exec(path)
    if (!match) throw error(404, 'not_found')
    return useCall(ctx, match)
  }
  return { handle, approve }
}
