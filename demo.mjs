import { randomBytes } from 'node:crypto'
import { currentUser } from './console.mjs'

// Loopback-only device simulator. Its one-time codes and inbox never enter the
// production database. A developer session may inspect only its own application.
export function demoProvider() {
  const codes = new Map()
  const messages = new Map()
  return {
    profile(appId, accountId) {
      const code = randomBytes(24).toString('hex')
      codes.set(appId, { accountId, code, expires: Date.now() + 300_000 })
      return { accountId, code }
    },
    async verify(app, accountId, code) {
      const p = codes.get(app.id)
      if (!p || p.expires <= Date.now() || p.accountId !== accountId || p.code !== code) return false
      codes.delete(app.id)
      return true
    },
    async send(app, accountId, messageId, content, route, params) {
      const inbox = messages.get(app.id) || []
      if (!inbox.some(m => m.messageId === messageId)) {
        inbox.unshift({ accountId, messageId, content, route, params })
        messages.set(app.id, inbox.slice(0, 10))
      }
    },
    inbox(appId) { return messages.get(appId) || [] },
  }
}

export function handleDemo(ctx) {
  if (!ctx.config.demo) return false
  const m = /^\/demo\/apps\/([a-zA-Z0-9_-]+)\/(profile|inbox)$/.exec(ctx.url.pathname)
  if (!m) return false
  if (ctx.req.method !== 'POST' || ctx.req.headers.origin !== ctx.config.origin) {
    ctx.json(403, { error: 'demo_origin_required' })
    return true
  }
  const user = currentUser(ctx)
  if (!user || !ctx.db.prepare('SELECT 1 FROM apps WHERE id=? AND owner_id=?').get(m[1], user.id)) {
    ctx.json(403, { error: 'demo_session_required' })
    return true
  }
  ctx.json(200, m[2] === 'inbox' ? ctx.provider.inbox(m[1]) : ctx.provider.profile(m[1], 'sim_' + user.id))
  return true
}
