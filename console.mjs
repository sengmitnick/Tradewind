import { createHash, randomBytes, randomUUID } from 'node:crypto'

const stateLifetime = 600
const sessionLifetime = 7 * 24 * 3600
const appColumns = 'id, name, agent_id AS agentId, route, content'

export function initConsole(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
    CREATE TABLE IF NOT EXISTS oauth_states (
      digest TEXT PRIMARY KEY,
      browser_digest TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_states(expires);
    CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      sk_cipher TEXT NOT NULL,
      route TEXT NOT NULL,
      content TEXT NOT NULL,
      UNIQUE(owner_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS apps_owner ON apps(owner_id);
  `)
}

const now = () => Math.floor(Date.now() / 1000)
const secret = () => randomBytes(32).toString('base64url')
const hash = (v) => createHash('sha256').update(v).digest('hex')
const field = (v) => typeof v === 'string' ? v.trim() : ''

function send(ctx, status, payload) {
  ctx.res.setHeader('Cache-Control', 'no-store')
  ctx.json(status, payload)
  return true
}

function redirect(ctx, to) {
  ctx.res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  ctx.res.end()
  return true
}

function cookieName(ctx, key) {
  const secure = new URL(ctx.config.origin).protocol === 'https:'
  return (secure ? '__Host-aiui_' : 'aiui_') + key
}

function readCookie(ctx, key) {
  const prefix = cookieName(ctx, key) + '='
  const parts = (ctx.req.headers.cookie || '').split(';').map((x) => x.trim())
  const matches = parts.filter((x) => x.startsWith(prefix))
  if (matches.length !== 1) return ''
  const token = matches[0].slice(prefix.length)
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : ''
}

function setCookie(ctx, key, value, seconds) {
  const name = cookieName(ctx, key)
  const secure = name.startsWith('__Host-') ? '; Secure' : ''
  ctx.res.appendHeader('Set-Cookie',
    name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + seconds + secure)
}

export function currentUser(ctx) {
  const token = readCookie(ctx, 'session')
  if (!token) return null
  return ctx.db.prepare(`SELECT u.id, u.name FROM users u JOIN sessions s ON s.owner_id=u.id
    WHERE s.digest=? AND s.expires>?`).get(hash(token), now())
}

function startSession(ctx, subject, name) {
  const { db } = ctx
  const previousToken = readCookie(ctx, 'session')
  db.prepare('DELETE FROM sessions WHERE expires <= ? OR digest = ?').run(now(), hash(previousToken))
  const user = db.prepare(`INSERT INTO users(id,subject,name) VALUES(?,?,?)
    ON CONFLICT(subject) DO UPDATE SET name=excluded.name RETURNING id`).get(randomUUID(), subject, name)
  const token = secret()
  db.prepare('INSERT INTO sessions(digest,owner_id,expires) VALUES(?,?,?)')
    .run(hash(token), user.id, now() + sessionLifetime)
  setCookie(ctx, 'session', token, sessionLifetime)
}

function localDemo(ctx) {
  const host = new URL(ctx.config.origin).hostname
  return ctx.config.demo === true && ['localhost', '127.0.0.1', '[::1]'].includes(host)
}

function startWechat(ctx) {
  if (!ctx.config.wechatId || !ctx.config.wechatSecret || ctx.config.demo) {
    return send(ctx, 503, { error: '微信登录尚未配置' })
  }
  const state = randomBytes(24).toString('hex').slice(0, 43)
  const binding = secret()
  const { db } = ctx
  db.prepare('DELETE FROM oauth_states WHERE expires <= ? OR browser_digest = ?')
    .run(now(), hash(readCookie(ctx, 'oauth')))
  db.prepare('INSERT INTO oauth_states(digest,browser_digest,expires) VALUES(?,?,?)')
    .run(hash(state), hash(binding), now() + stateLifetime)
  setCookie(ctx, 'oauth', binding, stateLifetime)
  const target = new URL('https://open.weixin.qq.com/connect/qrconnect')
  target.search = new URLSearchParams({
    appid: ctx.config.wechatId,
    redirect_uri: new URL('/auth/wechat/callback', ctx.config.origin).href,
    response_type: 'code',
    scope: 'snsapi_login',
    state,
  }).toString()
  target.hash = 'wechat_redirect'
  return redirect(ctx, target.href)
}

async function wechatJSON(ctx, path, params) {
  const target = new URL(path, 'https://api.weixin.qq.com')
  target.search = new URLSearchParams(params).toString()
  const response = await ctx.fetchImpl(target, {
    signal: AbortSignal.timeout(8000), redirect: 'error', headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error('wechat_unavailable')
  const data = await response.json()
  if (!data || typeof data !== 'object' || data.errcode) throw new Error('wechat_rejected')
  return data
}

async function finishWechat(ctx) {
  const { config, db, url } = ctx
  if (!config.wechatId || !config.wechatSecret || config.demo) {
    return send(ctx, 503, { error: '微信登录尚未配置' })
  }
  const state = url.searchParams.get('state') || ''
  const binding = readCookie(ctx, 'oauth')
  if (!binding || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return send(ctx, 400, { error: '登录请求无效，请重新扫码' })
  }
  const consumed = db.prepare(`DELETE FROM oauth_states WHERE digest=? AND browser_digest=? AND expires>?
    RETURNING digest`).get(hash(state), hash(binding), now())
  if (!consumed) return send(ctx, 400, { error: '登录请求已失效，请重新扫码' })
  setCookie(ctx, 'oauth', '', 0)
  const code = field(url.searchParams.get('code'))
  if (!code || code.length > 256) return send(ctx, 400, { error: '微信授权未完成' })
  let openid
  let name
  try {
    const auth = await wechatJSON(ctx, '/sns/oauth2/access_token', {
      appid: config.wechatId, secret: config.wechatSecret, code, grant_type: 'authorization_code',
    })
    openid = field(auth.openid)
    if (!openid || !field(auth.access_token)) throw new Error('wechat_identity_missing')
    const profile = await wechatJSON(ctx, '/sns/userinfo', {
      access_token: auth.access_token, openid, lang: 'zh_CN',
    })
    if (profile.openid !== openid) throw new Error('wechat_identity_mismatch')
    name = field(profile.nickname).slice(0, 80) || '微信开发者'
  } catch {
    return send(ctx, 502, { error: '微信登录失败，请重新扫码' })
  }
  startSession(ctx, 'wechat:' + config.wechatId + ':' + openid, name)
  return redirect(ctx, '/')
}

function getConsole(ctx, user) {
  const { db, config } = ctx
  const capabilities = {
    demo: localDemo(ctx), maxApps: config.maxApps,
    wechatReady: Boolean(!config.demo && config.wechatId && config.wechatSecret),
  }
  if (!user) {
    return send(ctx, 200, {
      user: null, ...capabilities, apps: [],
      usage: { used: 0, limit: config.monthlyQuota, month: null }, deliveries: [],
    })
  }
  return send(ctx, 200, {
    user: { name: user.name }, ...capabilities,
    apps: db.prepare('SELECT ' + appColumns + ' FROM apps WHERE owner_id=? ORDER BY rowid DESC').all(user.id),
    usage: ctx.usage(user.id), deliveries: ctx.deliveries(user.id),
  })
}

function updateApp(ctx, user, id, input) {
  const { db } = ctx
  const existing = id && db.prepare('SELECT * FROM apps WHERE id=? AND owner_id=?').get(id, user.id)
  if (id && !existing) return [404, { error: '应用不存在' }]
  const name = field(input.name ?? existing?.name)
  const route = field(input.route ?? existing?.route)
  const content = field(input.content ?? existing?.content)
  const agentId = field(input.agentId ?? existing?.agent_id)
  const sk = field(input.sk)
  if (!name || name.length > 80 || !content || content.length > 256 ||
      (!agentId || agentId.length > 128 || /[\s\x00-\x1f\x7f]/u.test(agentId)) ||
      route.length > 180 || !/^pages\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(route)) {
    return [400, { error: '请检查应用名称、智能体 ID、页面路径和通知文案' }]
  }
  if (id && agentId !== existing.agent_id) return [400, { error: '已接入应用不能更改智能体 ID' }]
  if ((!sk && !id && !localDemo(ctx)) || sk.length > 4096) {
    return [400, { error: '请输入有效的 Rokid SK' }]
  }
  const appId = id || 'app_' + randomUUID().replaceAll('-', '')
  if (!id) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM apps WHERE owner_id=?').get(user.id)
    if (n >= ctx.config.maxApps) return [429, { error: '已达到应用数量上限' }]
    if (db.prepare('SELECT 1 FROM apps WHERE owner_id=? AND agent_id=?').get(user.id, agentId)) {
      return [409, { error: '该智能体 ID 已接入' }]
    }
    const cipher = ctx.seal(localDemo(ctx) ? 'demo-only' : sk)
    db.prepare('INSERT INTO apps(id,owner_id,name,agent_id,sk_cipher,route,content) VALUES(?,?,?,?,?,?,?)')
      .run(appId, user.id, name, agentId, cipher, route, content)
  } else {
    const cipher = sk ? ctx.seal(localDemo(ctx) ? 'demo-only' : sk) : null
    db.prepare(`UPDATE apps SET name=?,sk_cipher=COALESCE(?, sk_cipher),route=?,content=?
      WHERE id=? AND owner_id=?`).run(name, cipher, route, content, id, user.id)
  }
  return [id ? 200 : 201, { app: { id: appId, name, agentId, route, content } }]
}

async function saveApp(ctx, user, id) {
  const input = await ctx.body()
  if (!input || Array.isArray(input) || typeof input !== 'object') {
    return send(ctx, 400, { error: '应用资料格式错误' })
  }
  // Owner checks, limits and partial update reads must share the same write transaction.
  const { db } = ctx
  db.exec('BEGIN IMMEDIATE')
  let result
  try {
    result = updateApp(ctx, user, id, input)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return send(ctx, ...result)
}

export async function handleConsole(ctx) {
  const path = ctx.url.pathname
  const method = ctx.req.method
  if (method === 'GET' && path === '/auth/wechat') return startWechat(ctx)
  if (method === 'GET' && path === '/auth/wechat/callback') return finishWechat(ctx)
  if (method === 'GET' && path === '/api/console') return getConsole(ctx, currentUser(ctx))
  const appMatch = /^\/api\/apps(?:\/([A-Za-z0-9_-]+))?$/.exec(path)
  if (method !== 'POST' || (!appMatch && path !== '/auth/demo' && path !== '/auth/logout')) return false
  if (ctx.req.headers.origin !== new URL(ctx.config.origin).origin) {
    return send(ctx, 403, { error: '请从开发者控制台发起操作' })
  }
  if (path === '/auth/demo') {
    if (!localDemo(ctx)) return send(ctx, 404, { error: '演示登录未启用' })
    if (!currentUser(ctx)) startSession(ctx, 'demo:' + randomUUID(), '演示开发者')
    return send(ctx, 200, { ok: true })
  }
  if (path === '/auth/logout') {
    ctx.db.prepare('DELETE FROM sessions WHERE digest=?').run(hash(readCookie(ctx, 'session')))
    setCookie(ctx, 'session', '', 0)
    return send(ctx, 200, { ok: true })
  }
  const user = currentUser(ctx)
  if (!user) return send(ctx, 401, { error: '请先登录' })
  return saveApp(ctx, user, appMatch[1])
}
