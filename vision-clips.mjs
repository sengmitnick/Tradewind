import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const clipLimit = 2 * 1024 * 1024
const fail = (status, code) => Object.assign(new Error(code), { status, code })

export async function readBytes(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw fail(413, 'request_too_large')
  let size = 0
  const parts = []
  for await (const part of req) {
    size += part.length
    if (size > limit) throw fail(413, 'request_too_large')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

// Read bounded ISO BMFF headers. The camera must produce a self-contained
// MP4 file with a video track and a usable movie timeline.
function boxes(data, begin, end) {
  const result = []
  for (let pos = begin; pos + 8 <= end;) {
    let size = data.readUInt32BE(pos), header = 8
    if (size === 1) {
      if (pos + 16 > end) return []
      size = Number(data.readBigUInt64BE(pos + 8)); header = 16
    } else if (!size) size = end - pos
    if (size < header || size > end - pos || result.length >= 256) return []
    result.push({ type: data.toString('ascii', pos + 4, pos + 8), begin: pos + header, end: pos + size })
    pos += size
  }
  return result
}
function movieDuration(bytes) {
  const top = boxes(bytes, 0, bytes.length)
  const children = box => box ? boxes(bytes, box.begin, box.end) : []
  if (!top.some(b => b.type === 'ftyp') || !top.some(b => b.type === 'mdat' && b.end - b.begin > 16)) return 0
  const movie = children(top.find(b => b.type === 'moov'))
  const header = movie.find(b => b.type === 'mvhd')
  if (!header) return 0
  const v1 = bytes[header.begin] === 1, time = header.begin + (v1 ? 20 : 12)
  if (time + (v1 ? 12 : 8) > header.end) return 0
  const duration = v1 ? Number(bytes.readBigUInt64BE(time + 4)) : bytes.readUInt32BE(time + 4)
  const video = movie.some(track => {
    if (track.type !== 'trak') return false
    const media = children(children(track).find(b => b.type === 'mdia'))
    const handler = media.find(b => b.type === 'hdlr')
    if (!handler || handler.begin + 12 > handler.end || bytes.toString('ascii', handler.begin + 8, handler.begin + 12) !== 'vide') return false
    const info = children(media.find(b => b.type === 'minf'))
    const table = children(info.find(b => b.type === 'stbl'))
    const description = table.find(b => b.type === 'stsd')
    return description && boxes(bytes, description.begin + 8, description.end).some(b => ['avc1', 'avc3', 'vp09'].includes(b.type))
  })
  return video ? 1000 * duration / bytes.readUInt32BE(time) : 0
}
async function readClip(req) {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
  let bytes
  if (type === 'video/mp4') bytes = await readBytes(req, clipLimit)
  else if (type === 'application/json') {
    const raw = await readBytes(req, 4 * Math.ceil(clipLimit / 3) + 32)
    let encoded
    try { encoded = JSON.parse(raw).mp4 } catch {}
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw fail(400, 'invalid_mp4')
    bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw fail(400, 'invalid_mp4')
  } else throw fail(415, 'mp4_required')
  if (bytes.length > clipLimit) throw fail(413, 'request_too_large')
  const duration = movieDuration(bytes)
  if (!Number.isFinite(duration) || duration < 1800 || duration > 4800) throw fail(422, 'invalid_video_clip')
  return { bytes, duration }
}

function waitForChange(record, res, timeout) {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      if (record.wake === done) record.wake = null
      res.off('close', done)
      resolve()
    }
    const timer = setTimeout(done, timeout)
    res.once('close', done)
    record.wake = done
  })
}
export async function pollDemand(record, res, json, clock) {
  if (record.wake) throw fail(409, 'poll_already_active')
  record.polledAt = clock()
  if (!record.pending || record.pending.delivered) await waitForChange(record, res, 4000)
  if (res.destroyed) return
  if (record.closing || record.expiry <= clock()) throw fail(410, 'voice_session_ended')
  const turn = record.pending
  if (turn && !turn.delivered && turn.deadline > clock()) {
    turn.delivered = true
    return json(200, { requestId: turn.id })
  }
  return json(200, { requestId: null })
}

export async function acceptClip(record, req, json, clock) {
  const id = req.headers['x-vision-request']
  if (record.lastAccepted === id && id) return json(200, { requestId: id, accepted: true })
  const turn = record.pending, received = clock()
  if (!turn || !turn.delivered || id !== turn.id || turn.deadline <= received) throw fail(410, 'vision_request_ended')
  const rawAge = req.headers['x-clip-age-ms'], rawDuration = req.headers['x-clip-duration-ms']
  if (!/^\d{1,4}$/.test(rawAge || '') || Number(rawAge) > 4000 || !/^\d{4}$/.test(rawDuration || '')) throw fail(422, 'invalid_clip_time')
  const clip = await readClip(req)
  if (Math.abs(clip.duration - Number(rawDuration)) > 750) throw fail(422, 'invalid_clip_time')
  if (record.pending !== turn || clock() >= turn.deadline || record.closing) throw fail(410, 'vision_request_ended')
  record.lastAccepted = id
  turn.resolve({ ...clip, ageMs: Number(rawAge) + clock() - received })
  return json(200, { requestId: id, accepted: true })
}
function requestClip(record, clock, signal) {
  if (!record.polledAt || clock() - record.polledAt > 9000 || record.pending || signal.aborted) return Promise.resolve(null)
  return new Promise(resolve => {
    const finish = (value = null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      record.pending = null
      resolve(value)
    }
    const onAbort = () => finish()
    const timer = setTimeout(onAbort, 7000)
    signal.addEventListener('abort', onAbort, { once: true })
    record.pending = { id: randomUUID(), delivered: false, deadline: clock() + 7000, resolve: finish }
    record.wake?.()
  })
}
export async function answerVisionTurn({ req, res, record, config, fetchImpl, clock }) {
  let body
  try { body = JSON.parse((await readBytes(req, 128 * 1024)).toString()) } catch (error) {
    if (error.status) throw error
    throw fail(400, 'invalid_model_request')
  }
  if (record.closing || record.expiry <= clock()) throw fail(410, 'voice_session_ended')
  if (!Array.isArray(body?.messages) || body.messages.length < 1 || body.messages.length > 128) {
    throw fail(400, 'invalid_model_messages')
  }
  // Retain the RTC engine's text history. The only visual source is the
  // authenticated camera for this exact session.
  const messages = body.messages.filter(m => ['system', 'user', 'assistant'].includes(m?.role)).map(m => ({
    role: m.role, content: typeof m.content === 'string' ? m.content :
      Array.isArray(m.content) ? m.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '',
  }))
  const question = messages.findLast(m => m.role === 'user')
  if (!question) throw fail(400, 'missing_user_turn')
  const abort = new AbortController()
  const onClose = () => abort.abort()
  res.once('close', onClose)
  const signal = AbortSignal.any([abort.signal, record.ended.signal, AbortSignal.timeout(28_000)])
  const stream = body.stream === true
  try {
    const clip = await requestClip(record, clock, signal)
    const context = clip ?
      '本轮附有眼镜最近录制的短视频，时长约' + (clip.duration / 1000).toFixed(1) + '秒。它在' + (clip.ageMs / 1000).toFixed(1) + '秒前结束。按画面回答，不外推录像结束后的情形。' :
      '本轮没有收到眼镜录像。用户问当前环境或刚才的动作时，直接说明本次没有收到录像。不要从历史对话猜测。'
    messages.unshift({ role: 'system', content: context })
    if (clip) question.content = [{ type: 'text', text: question.content },
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + clip.bytes.toString('base64') }, fps: 4 }]
    const upstream = await fetchImpl(config.vision.endpoint, { method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + config.vision.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.6-plus', messages, stream, enable_thinking: false, max_tokens: 320 }) })
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel()
      throw fail(502, 'vision_model_unavailable')
    }
    res.writeHead(200, { 'Content-Type': stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    await pipeline(Readable.fromWeb(upstream.body), res, { signal })
  } catch {
    if (!res.headersSent && !res.destroyed) throw fail(502, 'vision_model_unavailable')
    if (!res.destroyed) res.destroy()
  } finally {
    res.off('close', onClose)
  }
}
