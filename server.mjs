import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createPool, requireDatabaseUrl, withTransaction } from './database.mjs'
import { initConsole, handleConsole, readCookie, setCookie } from './console.mjs'
import { initNotify, handleNotify, tick, deliveries, usage } from './notify.mjs'
import { credentialVault, rokidProvider } from './provider.mjs'
import { demoProvider, handleDemo } from './demo.mjs'
import { listAdminQueue, listAdminUsage, enqueueAdminDebug } from './admin-queue.mjs'
import { initLingzhu, handleLingzhu } from './lingzhu.mjs'
import { createGlanceRelay } from './glance-relay.mjs'
import { readVoiceConfig } from './agora-voice.mjs'
import { createVoiceSessions } from './voice-sessions.mjs'

const root = dirname(fileURLToPath(import.meta.url))

export function readConfig(env = process.env, demo = false) {
  const port = Number(env.PORT || 4387)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw Error('Invalid PORT')
  const origin = demo ? 'http://127.0.0.1:' + port : env.PUBLIC_ORIGIN
  if (!demo) {
    if (!origin || !env.CREDENTIAL_KEY) throw Error('Configure PUBLIC_ORIGIN and CREDENTIAL_KEY')
    if (Boolean(env.WECHAT_APP_ID) !== Boolean(env.WECHAT_APP_SECRET)) {
      throw Error('Set both WECHAT_APP_ID and WECHAT_APP_SECRET to enable WeChat login')
    }
  }
  const databaseUrl = requireDatabaseUrl(env.DATABASE_URL)
  const base = new URL(origin)
  if (base.origin !== origin || (!demo && base.protocol !== 'https:')) throw Error('PUBLIC_ORIGIN must be an HTTPS origin without a path')
  const key = demo ? randomBytes(32) : Buffer.from(env.CREDENTIAL_KEY, 'base64')
  if (key.length !== 32) throw Error('CREDENTIAL_KEY must decode to 32 bytes')
  const glanceSecret = env.GLANCE_RELAY_ENABLED === 'true' ? env.OMNI_INTERNAL_SECRET || '' : ''
  if (env.GLANCE_RELAY_ENABLED === 'true' && !/^[\x21-\x7e]{24,256}$/.test(glanceSecret)) {
    throw Error('Set OMNI_INTERNAL_SECRET to 24–256 printable non-space ASCII characters for the Glance relay')
  }
  return {
    demo, origin, key, port, host: demo ? '127.0.0.1' : env.LISTEN_HOST || '127.0.0.1',
    wechatId: demo ? '' : env.WECHAT_APP_ID, wechatSecret: demo ? '' : env.WECHAT_APP_SECRET,
    databaseUrl, plugin: !demo, adminToken: env.ADMIN_TOKEN?.trim() || '', glanceSecret,
    voice: readVoiceConfig(env),
  }
}

function httpError(status, code) { return Object.assign(new Error(code), { status, code }) }

async function readBody(req) {
  const limit = 16 * 1024
  if (Number(req.headers['content-length']) > limit) throw httpError(413, 'request_too_large')
  const parts = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw httpError(413, 'request_too_large')
    parts.push(chunk)
  }
  return Buffer.concat(parts).toString('utf8')
}

async function readJSON(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw httpError(415, 'json_required')
  }
  const raw = await readBody(req)
  try { return JSON.parse(raw) }
  catch { throw httpError(400, 'invalid_json') }
}

const files = new Map([
  ['/', ['public/index.html', 'text/html']],
  ['/brand/tradewind-push.svg', ['public/brand/tradewind-push.svg', 'image/svg+xml']],
  ['/brand/tradewind-push.png', ['public/brand/tradewind-push.png', 'image/png']],
  ['/admin', ['public/admin.html', 'text/html']],
  ['/admin/', ['public/admin.html', 'text/html']],
  ['/admin.js', ['public/admin.js', 'text/javascript']],
  ['/admin.css', ['public/admin.css', 'text/css']],
  ['/app.js', ['public/app.js', 'text/javascript']],
  ['/style.css', ['public/style.css', 'text/css']],
  ['/sdk/notify.js', ['sdk/notify.js', 'text/javascript']],
  ['/demo', ['public/demo.html', 'text/html']],
  ['/demo.js', ['public/demo.js', 'text/javascript']],
])

const adminSessionSeconds = 3600

function matchesAdminToken(ctx, value) {
  const digest = token => createHash('sha256').update(token).digest()
  return Boolean(value && ctx.config.adminToken && timingSafeEqual(digest(value), digest(ctx.config.adminToken)))
}

function adminSessionDigest(ctx, token) {
  return createHmac('sha256', ctx.config.adminToken).update(token).digest('hex')
}

async function hasAdminAccess(ctx) {
  const authorization = ctx.req.headers.authorization
  if (authorization !== undefined) {
    return matchesAdminToken(ctx, /^Bearer ([^\s]+)$/i.exec(authorization)?.[1])
  }
  const session = readCookie(ctx, 'operator')
  if (!session) return false
  const result = await ctx.db.query('SELECT 1 FROM operator_sessions WHERE digest=$1 AND expires>now()',
    [adminSessionDigest(ctx, session)])
  return result.rowCount === 1
}

function operatorLoginPage(ctx, invalid = false) {
  const page = readFileSync(resolve(root, 'public/admin-login.html'), 'utf8')
  ctx.res.writeHead(invalid ? 401 : 200, { 'Content-Type': 'text/html; charset=utf-8' })
  ctx.res.end(page.replace('<!--error-->', invalid ? '<p class="error" role="alert">令牌无效，请重新输入。</p>' : ''))
}

async function handleOperatorSession(ctx) {
  const { config, req, res, db, url } = ctx
  const login = url.pathname === '/admin/login'
  if (login && req.method === 'GET') return operatorLoginPage(ctx)
  if (req.method !== 'POST') throw httpError(405, 'method_not_allowed')
  if (req.headers.origin !== config.origin) throw httpError(403, 'forbidden_origin')
  const previous = readCookie(ctx, 'operator')
  if (login) {
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
      throw httpError(415, 'form_required')
    }
    const value = new URLSearchParams(await readBody(req)).get('token')
    if (!matchesAdminToken(ctx, value?.trim())) return operatorLoginPage(ctx, true)
    const token = randomBytes(32).toString('base64url')
    await withTransaction(db, async client => {
      await client.query('DELETE FROM operator_sessions WHERE expires<=now() OR digest=$1', [adminSessionDigest(ctx, previous)])
      await client.query("INSERT INTO operator_sessions(digest,expires) VALUES($1,now()+$2*interval '1 second')",
        [adminSessionDigest(ctx, token), adminSessionSeconds])
    })
    setCookie(ctx, 'operator', token, adminSessionSeconds, 'Strict')
  } else {
    if (previous) await db.query('DELETE FROM operator_sessions WHERE digest=$1', [adminSessionDigest(ctx, previous)])
    setCookie(ctx, 'operator', '', 0, 'Strict')
  }
  res.writeHead(303, { Location: login ? '/admin' : '/' })
  res.end()
}

async function handleAdmin(ctx) {
  const { config, req, url } = ctx
  if (!config.adminToken) throw httpError(404, 'not_found')
  if (!await hasAdminAccess(ctx)) throw httpError(401, 'admin_unauthorized')
  if ((req.headers.origin !== undefined || (!req.headers.authorization && req.method !== 'GET')) &&
      req.headers.origin !== config.origin) throw httpError(403, 'forbidden_origin')
  if (url.pathname === '/api/admin/usage') {
    if (req.method !== 'GET') throw httpError(405, 'method_not_allowed')
    return ctx.json(200, await listAdminUsage(ctx))
  }
  if (url.pathname === '/api/admin/queue') {
    if (req.method !== 'GET') throw httpError(405, 'method_not_allowed')
    return ctx.json(200, await listAdminQueue(ctx))
  }
  const match = /^\/api\/admin\/queue\/([a-zA-Z0-9_-]+)\/debug$/.exec(url.pathname)
  if (!match) throw httpError(404, 'not_found')
  if (req.method !== 'POST') throw httpError(405, 'method_not_allowed')
  const { created, reminder } = await enqueueAdminDebug(ctx, match[1])
  return ctx.json(created ? 201 : 200, reminder)
}

export async function initializeStore(client, demo, vault) {
  // Serialize first startup across rolling deployments sharing the same schema.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('tradewind.init'), hashtext(current_schema()))")
  await client.query(`CREATE TABLE IF NOT EXISTS vault_check (
    id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL, sample TEXT
  )`)
  const mode = demo ? 'demo' : 'live'
  await client.query('INSERT INTO vault_check (id,mode,sample) VALUES (1,$1,$2) ON CONFLICT (id) DO NOTHING',
    [mode, demo ? null : vault.seal('aiui-notify')])
  const { rows: [stored] } = await client.query('SELECT mode,sample FROM vault_check WHERE id=1')
  if (stored.mode !== mode) throw Error('Use separate PostgreSQL databases for demo and live data')
  if (!demo) {
    try {
      if (vault.open(stored.sample) !== 'aiui-notify') throw Error()
    } catch {
      throw Error('CREDENTIAL_KEY does not match this database')
    }
  }
  await client.query(`CREATE TABLE IF NOT EXISTS operator_sessions (
    digest TEXT PRIMARY KEY, expires TIMESTAMPTZ NOT NULL
  )`)
  await initConsole(client)
  await initNotify(client)
}

export async function createService(config, { fetchImpl = fetch, worker = true } = {}) {
  const vault = credentialVault(config.key)
  const db = createPool(config.databaseUrl)
  try {
    await withTransaction(db, async client => {
      await initializeStore(client, config.demo, vault)
      if (config.plugin) await initLingzhu(client, config.plugin)
    })
  } catch (error) {
    await db.end()
    throw error
  }
  const provider = config.demo ? demoProvider() : rokidProvider(vault.open, fetchImpl)
  const voice = createVoiceSessions(config.voice, { fetchImpl })
  const glance = config.glanceSecret ? createGlanceRelay(config.glanceSecret, { fetchImpl, voice: config.voice && voice }) : null
  const shared = { db, config, provider, fetchImpl, ...vault,
    usage: owner => usage(db, owner), deliveries: owner => deliveries(db, owner) }

  const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (req, res) => {
    function json(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      if (config.demo && req.headers.host !== new URL(config.origin).host) throw httpError(403, 'loopback_only')
      const url = new URL(req.url, config.origin)
      if (url.pathname.startsWith('/v1/apps/')) {
        // Only device endpoints accept cross-origin requests. They ignore web sessions.
        res.setHeader('Access-Control-Allow-Origin', '*')
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' })
          return res.end()
        }
      }
      const ctx = { ...shared, req, res, url, json, body: () => readJSON(req) }
      if (url.pathname.startsWith('/v1/glance/voice/')) {
        await voice.handle(ctx)
        return
      }
      if (url.pathname.startsWith('/v1/glance/')) {
        if (!glance && url.pathname.startsWith('/v1/glance/video/')) {
          res.setHeader('Access-Control-Allow-Origin', '*')
          throw httpError(503, 'video_not_configured')
        }
        if (!glance) throw httpError(404, 'not_found')
        await glance.handle(ctx)
        return
      }
      if (req.method === 'GET' && url.pathname === '/healthz') {
        try { await db.query('SELECT 1') }
        catch { return json(503, { ok: false }) }
        return json(200, { ok: true })
      }
      if (url.pathname.startsWith('/api/admin/')) {
        await handleAdmin(ctx)
        return
      }
      if (url.pathname.startsWith('/admin')) {
        if (!config.adminToken) throw httpError(404, 'not_found')
        if (url.pathname === '/admin/login' || url.pathname === '/admin/logout') {
          res.setHeader('Referrer-Policy', 'same-origin')
          res.setHeader('X-Robots-Tag', 'noindex')
          await handleOperatorSession(ctx)
          return
        }
        if (!files.has(url.pathname) || !await hasAdminAccess(ctx)) throw httpError(404, 'not_found')
        res.setHeader('Referrer-Policy', 'same-origin')
      }
      if (await handleLingzhu(ctx) || await handleConsole(ctx) || await handleNotify(ctx) || await handleDemo(ctx)) return
      if (config.plugin && req.method === 'GET' &&
          ['/plugins/lingzhu/ai_plugin.json', '/plugins/lingzhu/openapi.yaml'].includes(url.pathname)) {
        const template = readFileSync(resolve(root, '.' + url.pathname), 'utf8')
        res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/yaml; charset=utf-8' })
        if (url.pathname.endsWith('.json')) {
          const manifest = JSON.parse(template)
          manifest.logo_url = config.origin + new URL(manifest.logo_url).pathname
          return res.end(JSON.stringify(manifest))
        }
        return res.end(template.replace(/^  - url: https:\/\/\S+$/m, () => '  - url: ' + config.origin))
      }
      const file = files.get(url.pathname)
      if (file && req.method === 'GET' && (config.demo || !url.pathname.startsWith('/demo'))) {
        const asset = readFileSync(resolve(root, file[0]))
        res.writeHead(200, { 'Content-Type': file[1].startsWith('image/') ? file[1] : file[1] + '; charset=utf-8' })
        res.end(asset)
      } else json(404, { error: 'not_found' })
    } catch (error) {
      if (!res.headersSent) json(error.status || 500, { error: error.status ? error.code : 'internal_error' })
      if (!error.status) console.error('Request failed:', error.name, error.code || 'internal_error')
    }
  })

  let pending
  const timer = worker && setInterval(() => {
    if (!pending) {
      pending = tick(shared).catch(() => console.error('Delivery worker iteration failed')).finally(() => { pending = null })
    }
  }, 1000)
  timer?.unref?.()
  return { server, tick: () => tick(shared), async stop() {
    clearInterval(timer)
    const voiceStopped = voice.shutdown()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await voiceStopped
    await pending
    await db.end()
  } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = readConfig(process.env, process.argv.includes('--demo'))
    const service = await createService(config)
    service.server.listen(config.port, config.host, () =>
      console.log('AIUI Notify ' + (config.demo ? '(local simulator) ' : '') + config.origin))
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => service.stop().catch(() => { process.exitCode = 1 }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
