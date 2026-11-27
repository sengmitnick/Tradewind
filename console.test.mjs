import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { currentUser, handleConsole, initConsole } from './console.mjs'

function fixture(t, extra = {}, db = new DatabaseSync(':memory:')) {
  initConsole(db)
  t.after(() => db.close())
  const config = {
    origin: 'https://notify.example', monthlyQuota: 100, maxApps: 3, demo: false,
    wechatId: 'wx-application-id', wechatSecret: 'wx-secret', ...extra,
  }
  const openids = new Map([['code-a', 'user-a'], ['code-b', 'user-b']])
  const calls = []
  async function fetchImpl(url) {
    assert.equal(url.origin, 'https://api.weixin.qq.com')
    calls.push(url)
    if (url.pathname === '/sns/oauth2/access_token') {
      const id = openids.get(url.searchParams.get('code'))
      assert.equal(url.searchParams.get('secret'), config.wechatSecret)
      return Response.json(id ? { openid: id, access_token: 'token-' + id } : { errcode: 40029 })
    }
    assert.equal(url.pathname, '/sns/userinfo')
    const id = url.searchParams.get('openid')
    assert.equal(url.searchParams.get('access_token'), 'token-' + id)
    return Response.json({ openid: id, nickname: '开发者 ' + id })
  }
  function browser() {
    const jar = new Map()
    return async function call(method, path, body, headers = {}) {
      const cookies = []
      const reply = { headers: {}, cookies }
      const res = {
        writeHead(status, headers) { reply.status = status; Object.assign(reply.headers, headers) },
        setHeader(key, value) { reply.headers[key] = value },
        appendHeader(key, value) { assert.equal(key, 'Set-Cookie'); cookies.push(value) },
        end() {},
      }
      const req = { method, headers: {
        origin: new URL(config.origin).origin,
        cookie: [...jar.entries()].map(([key, value]) => key + '=' + value).join('; '), ...headers,
      } }
      const ctx = {
        db, req, res, config, fetchImpl,
        url: new URL(path, config.origin), body: async () => body,
        json(status, payload) { reply.status = status; reply.payload = payload },
        seal: (plain) => createHash('sha256').update(plain).digest('hex'),
        usage: () => ({ used: 0, limit: 100, month: '2026-11' }), deliveries: () => [],
      }
      reply.user = currentUser(ctx)
      reply.handled = await handleConsole(ctx)
      for (const entry of cookies) {
        const [key, value] = entry.split(';')[0].split('=')
        if (value) jar.set(key, value)
        else jar.delete(key)
      }
      return reply
    }
  }
  return { db, browser, calls, config }
}

async function oauth(call, code) {
  const start = await call('GET', '/auth/wechat')
  assert.equal(start.status, 303)
  const qr = new URL(start.headers.Location)
  assert.equal(qr.origin, 'https://open.weixin.qq.com')
  assert.equal(qr.searchParams.get('scope'), 'snsapi_login')
  assert.equal(qr.searchParams.get('redirect_uri'), 'https://notify.example/auth/wechat/callback')
  assert.equal(qr.searchParams.has('secret'), false)
  const state = qr.searchParams.get('state')
  const path = '/auth/wechat/callback?state=' + state + '&code=' + code
  const callback = await call('GET', path)
  assert.equal(callback.status, 303)
  return { state, start, callback, path }
}

const example = {
  name: '课程练习', agentId: 'agent-course', sk: 'replace-me-in-production',
}

test('OAuth state must originate from the same browser, expires and is single-use', async (t) => {
  const { browser, calls, db } = fixture(t)
  const user = browser()
  const other = browser()
  const start = await user('GET', '/auth/wechat')
  const state = new URL(start.headers.Location).searchParams.get('state')
  const path = '/auth/wechat/callback?code=code-a&state=' + state
  const rawCookie = start.cookies[0].split(';')[0]
  assert.match(start.cookies[0], /HttpOnly; SameSite=Lax; Max-Age=600; Secure/)
  assert.equal((await other('GET', path)).status, 400)
  assert.equal(calls.length, 0)
  const callback = await user('GET', path)
  assert.equal(callback.status, 303)
  assert.equal(callback.headers.Location, '/')
  assert.equal((await user('GET', path, undefined, { cookie: rawCookie })).status, 400)
  assert.equal(calls.length, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM oauth_states').get().n, 0)
  const nextStart = await user('GET', '/auth/wechat')
  const nextState = new URL(nextStart.headers.Location).searchParams.get('state')
  db.exec('UPDATE oauth_states SET expires=0')
  assert.equal((await user('GET', path.replace(state, nextState))).status, 400)
  assert.equal(calls.length, 2)
})

test('provider failures create no session and cannot replay the callback', async (t) => {
  const { browser, db } = fixture(t)
  const call = browser()
  const start = await call('GET', '/auth/wechat')
  const state = new URL(start.headers.Location).searchParams.get('state')
  const path = '/auth/wechat/callback?code=bad-code&state=' + state
  const failed = await call('GET', path)
  assert.equal(failed.status, 502)
  assert.doesNotMatch(JSON.stringify(failed.payload), /bad-code|wx-secret/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0)
  assert.equal((await call('GET', path)).status, 400)
})

test('developer sessions isolate apps and credentials and returning login retains ownership', async (t) => {
  const { db, browser } = fixture(t, { maxApps: 1 })
  const a = browser()
  const b = browser()
  assert.equal((await a('GET', '/api/console')).payload.user, null)
  assert.equal((await a('POST', '/api/apps', example)).status, 401)
  await oauth(a, 'code-a')
  await oauth(b, 'code-b')
  for (const origin of [undefined, 'https://another.example', 'null']) {
    assert.equal((await a('POST', '/api/apps', example, { origin })).status, 403)
  }
  for (const agentId of [undefined, '', '   ']) {
    assert.equal((await a('POST', '/api/apps', { ...example, agentId })).status, 400)
  }
  assert.equal((await a('POST', '/api/apps', { ...example, sk: '' })).status, 400)
  assert.deepEqual(db.prepare('PRAGMA table_info(apps)').all().map(column => column.name),
    ['id', 'owner_id', 'name', 'agent_id', 'sk_cipher'])
  const created = await a('POST', '/api/apps', example)
  assert.equal(created.status, 201)
  assert.deepEqual(Object.keys(created.payload.app).sort(), ['agentId', 'id', 'name'])
  const id = created.payload.app.id
  const oldCipher = db.prepare('SELECT sk_cipher FROM apps WHERE id=?').get(id).sk_cipher
  assert.notEqual(oldCipher, example.sk)
  const dashboard = await a('GET', '/api/console')
  assert.equal(dashboard.payload.apps.length, 1)
  assert.doesNotMatch(JSON.stringify(dashboard.payload), new RegExp(oldCipher + '|' + example.sk))
  assert.equal((await b('GET', '/api/console')).payload.apps.length, 0)
  assert.equal((await b('POST', '/api/apps/' + id, { name: 'other' })).status, 404)
  const sibling = await b('POST', '/api/apps', example)
  assert.equal(sibling.status, 201)
  assert.notEqual(sibling.payload.app.id, id)
  assert.equal((await b('GET', '/api/console')).payload.apps.length, 1)
  assert.equal((await a('GET', '/api/console')).payload.apps.length, 1)
  assert.equal((await a('POST', '/api/apps', { ...example, agentId: 'another' })).status, 429)
  assert.equal((await a('POST', '/api/apps/' + id, { agentId: 'other' })).status, 400)
  assert.equal((await a('POST', '/api/apps/' + id, { name: '复习', sk: '' })).status, 200)
  assert.equal(db.prepare('SELECT sk_cipher FROM apps WHERE id=?').get(id).sk_cipher, oldCipher)
  const update = await a('POST', '/api/apps/' + id, { sk: 'rotated-key' })
  assert.equal(update.status, 200)
  assert.equal(update.payload.app.id, id)
  assert.notEqual(db.prepare('SELECT sk_cipher FROM apps WHERE id=?').get(id).sk_cipher, oldCipher)
  assert.equal((await a('POST', '/auth/logout', {}, { origin: 'https://another.example' })).status, 403)
  assert.equal((await a('POST', '/auth/logout')).status, 200)
  assert.equal((await a('GET', '/api/console')).payload.user, null)
  await oauth(a, 'code-a')
  assert.equal((await a('GET', '/api/console')).payload.apps[0].id, id)
})

test('demo login requires explicit local deployment and stores only simulated credentials', async (t) => {
  const real = fixture(t).browser()
  assert.equal((await real('POST', '/auth/demo')).status, 404)
  const publicDemo = fixture(t, { demo: true }).browser()
  assert.equal((await publicDemo('POST', '/auth/demo')).status, 404)
  const local = fixture(t, { demo: true, origin: 'http://127.0.0.1:2345' })
  const a = local.browser()
  assert.equal((await a('GET', '/auth/wechat')).status, 503)
  assert.equal((await a('POST', '/auth/demo')).status, 200)
  const dashboard = await a('GET', '/api/console')
  assert.equal(dashboard.payload.demo, true)
  assert.equal((await a('POST', '/api/apps', example)).status, 201)
  assert.equal(local.db.prepare('SELECT sk_cipher FROM apps').get().sk_cipher,
    createHash('sha256').update('demo-only').digest('hex'))
  const b = local.browser()
  await b('POST', '/auth/demo')
  assert.equal((await b('GET', '/api/console')).payload.apps.length, 0)
})

test('existing v0.1 database keeps its credentials, application snapshots, sessions and queued messages', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users (id TEXT PRIMARY KEY,subject TEXT NOT NULL UNIQUE,name TEXT NOT NULL);
    CREATE TABLE sessions (digest TEXT PRIMARY KEY,owner_id TEXT NOT NULL REFERENCES users(id),expires INTEGER NOT NULL);
    CREATE TABLE apps (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      sk_cipher TEXT NOT NULL,
      route TEXT NOT NULL,
      content TEXT NOT NULL,
      UNIQUE(owner_id, agent_id)
    );
    CREATE TABLE notify_reminders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
      request_id TEXT NOT NULL, requested_at TEXT NOT NULL,
      content TEXT NOT NULL, route TEXT NOT NULL,
      created_at INTEGER NOT NULL, send_at INTEGER NOT NULL, next_at INTEGER NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      open_code TEXT NOT NULL, unknown_delivery INTEGER NOT NULL DEFAULT 0,
      lease TEXT, lease_until INTEGER, stop_retry INTEGER NOT NULL DEFAULT 0, UNIQUE(subscription_id,request_id)
    );
    INSERT INTO users VALUES ('existing-user','wechat:wx:existing','历史开发者');
    INSERT INTO apps VALUES ('existing-app','existing-user','旧应用','agent-old','existing-cipher','pages/home','旧设置');
    INSERT INTO notify_reminders
      (id,app_id,subscription_id,request_id,requested_at,content,route,created_at,send_at,next_at,status,open_code)
      VALUES ('old-reminder','existing-app','old-sub','old-request','','已排期的历史提醒','pages/yesterday',1,2,3,'queued','receipt-code');
  `)
  const session = 'A'.repeat(43)
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(session).digest('hex'),
    'existing-user', Math.floor(Date.now() / 1000) + 3600)
  const jobBefore = db.prepare('SELECT * FROM notify_reminders').get()
  const call = fixture(t, {}, db).browser()
  const cookie = { cookie: '__Host-aiui_session=' + session }
  const dashboard = await call('GET', '/api/console', undefined, cookie)
  assert.equal(dashboard.payload.user.name, '历史开发者')
  assert.deepEqual({ ...dashboard.payload.apps[0] }, { id: 'existing-app', name: '旧应用', agentId: 'agent-old' })
  const saved = await call('POST', '/api/apps/existing-app', {
    name: '已更新', route: 'pages/replaced', content: '过时字段',
  }, cookie)
  assert.deepEqual(saved.payload.app, { id: 'existing-app', name: '已更新', agentId: 'agent-old' })
  const previous = db.prepare('SELECT * FROM apps WHERE id=?').get('existing-app')
  assert.equal(previous.sk_cipher, 'existing-cipher')
  assert.equal(previous.route, 'pages/home')
  assert.equal(previous.content, '旧设置')
  const added = await call('POST', '/api/apps', example, cookie)
  assert.equal(added.status, 201)
  assert.deepEqual({ ...db.prepare('SELECT route,content FROM apps WHERE id=?').get(added.payload.app.id) },
    { route: '', content: '' })
  initConsole(db)
  assert.deepEqual(db.prepare('SELECT * FROM notify_reminders').get(), jobBefore)
  assert.equal((await call('GET', '/api/console', undefined, cookie)).payload.apps.length, 2)
})
