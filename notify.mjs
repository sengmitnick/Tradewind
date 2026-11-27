import { createHash, randomBytes, randomUUID } from 'node:crypto'

const minute = 60_000
const hour = 60 * minute
const maxAttempts = 4
const leaseDuration = 2 * minute

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function secret() {
  return randomBytes(32).toString('base64url')
}

// No awaits inside the transaction, including the quota and lease operations.
function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function initNotify(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notify_challenges (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, account_id TEXT NOT NULL,
      code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      UNIQUE(app_id,account_id)
    );
    CREATE TABLE IF NOT EXISTS notify_subscriptions (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, account_id TEXT NOT NULL,
      token_hash TEXT UNIQUE, UNIQUE(app_id,account_id)
    );
    CREATE TABLE IF NOT EXISTS notify_reminders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
      request_id TEXT NOT NULL, requested_at TEXT NOT NULL,
      content TEXT NOT NULL, route TEXT NOT NULL,
      created_at INTEGER NOT NULL, send_at INTEGER NOT NULL, next_at INTEGER NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      open_code TEXT NOT NULL, unknown_delivery INTEGER NOT NULL DEFAULT 0,
      lease TEXT, lease_until INTEGER, stop_retry INTEGER NOT NULL DEFAULT 0, UNIQUE(subscription_id,request_id)
    );
    CREATE INDEX IF NOT EXISTS notify_due ON notify_reminders(status,next_at);
    CREATE INDEX IF NOT EXISTS notify_lease ON notify_reminders(status,lease_until);
    CREATE INDEX IF NOT EXISTS notify_log ON notify_reminders(app_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS notify_quota (
      owner_id TEXT NOT NULL, month TEXT NOT NULL, used INTEGER NOT NULL,
      PRIMARY KEY(owner_id,month)
    );
    CREATE TABLE IF NOT EXISTS notify_limits (
      key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, hits INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notify_limits_expiry ON notify_limits(expires_at);
    CREATE INDEX IF NOT EXISTS notify_challenge_expiry ON notify_challenges(expires_at)
  `)
  transaction(db, () => {
    const columns = db.prepare('PRAGMA table_info(notify_reminders)').all().map(c => c.name)
    if (!columns.includes('open_code')) {
      db.exec('ALTER TABLE notify_reminders ADD COLUMN open_code TEXT')
      db.exec('UPDATE notify_reminders SET open_code=lower(hex(randomblob(32)))')
    }
    if (!columns.includes('unknown_delivery')) db.exec('ALTER TABLE notify_reminders ADD COLUMN unknown_delivery INTEGER NOT NULL DEFAULT 0')
    if (!columns.includes('stop_retry')) db.exec('ALTER TABLE notify_reminders ADD COLUMN stop_retry INTEGER NOT NULL DEFAULT 0')
  })
}

function monthOf(now) {
  return new Date(now).toISOString().slice(0, 7)
}

export function usage(db, ownerId, limit) {
  const month = monthOf(Date.now())
  const row = db.prepare('SELECT used FROM notify_quota WHERE owner_id=? AND month=?').get(ownerId, month)
  return { used: row?.used ?? 0, limit, month }
}

export function deliveries(db, ownerId) {
  return db.prepare(`
    SELECT r.id,r.app_id AS appId,a.name AS appName,r.status,r.send_at,r.attempts
    FROM notify_reminders r JOIN apps a ON a.id=r.app_id
    WHERE a.owner_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT 100
  `).all(ownerId).map(({ send_at, ...row }) => ({ ...row, sendAt: new Date(send_at).toISOString() }))
}

function consumeQuota(db, ownerId, limit, now) {
  if (!Number.isSafeInteger(limit) || limit < 1) fail(429, 'monthly_quota_exceeded')
  const result = db.prepare(`
    INSERT INTO notify_quota(owner_id,month,used) VALUES (?,?,1)
    ON CONFLICT(owner_id,month) DO UPDATE SET used=used+1 WHERE used<?
  `).run(ownerId, monthOf(now), limit)
  if (!result.changes) fail(429, 'monthly_quota_exceeded')
}

function rateLimit(db, keyParts, max, duration) {
  const now = Date.now()
  const row = db.prepare(`
    INSERT INTO notify_limits(key,expires_at,hits) VALUES (?,?,1)
    ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN expires_at<=? THEN 1 ELSE hits+1 END,
      expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END
    WHERE expires_at<=? OR hits<?
  `).run(digest(JSON.stringify(keyParts)), now + duration, now, now, now, max)
  if (!row.changes) fail(429, 'rate_limited')
}

function validated(value, max = 256) {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, 'invalid_input')
  }
  return value
}

async function readObject(ctx) {
  const value = await ctx.body()
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_input')
  return value
}

async function subscribe(ctx, app) {
  const { db, req, config, provider } = ctx
  const data = await readObject(ctx)
  const account = validated(data.accountId)
  const proof = validated(data.code, 4096)
  if (data.consent !== true) fail(400, 'consent_required')
  // Bound both calls to the proof provider and account-specific rate-limit rows.
  transaction(db, () => {
    rateLimit(db, ['verify-ip', app.id, req.socket?.remoteAddress || 'unknown'], 60, minute)
    rateLimit(db, ['verify-app', app.id], 300, minute)
    rateLimit(db, ['verify-account', app.id, account], 6, hour)
  })
  let verified
  try {
    verified = await provider.verify(app, account, proof)
  } catch {
    fail(502, 'verification_unavailable')
  }
  if (verified !== true) fail(403, 'verification_failed')

  const confirmationCode = secret()
  const now = Date.now()
  let created = false
  const challengeId = transaction(db, () => {
    const active = db.prepare('SELECT id FROM notify_challenges WHERE app_id=? AND account_id=? AND expires_at>?')
      .get(app.id, account, now)
    if (active) return active.id
    rateLimit(db, ['bind', app.id, account], 3, hour)
    consumeQuota(db, app.owner_id, config.monthlyQuota, now)
    const id = randomUUID()
    db.prepare(`
      INSERT INTO notify_challenges(id,app_id,account_id,code_hash,expires_at) VALUES(?,?,?,?,?)
      ON CONFLICT(app_id,account_id) DO UPDATE SET id=excluded.id,code_hash=excluded.code_hash,expires_at=excluded.expires_at
    `).run(id, app.id, account, digest(confirmationCode), now + 10 * minute)
    created = true
    return id
  })

  if (created) {
    try {
      await provider.send(app, account, challengeId, '请打开应用，确认是否订阅通知。', app.route, { challengeId, confirmationCode })
    } catch (error) {
      // Creation consumed quota. If an upstream response was lost, the code may still reach the device.
      if (error?.deliveryUnknown === false) {
        db.prepare('DELETE FROM notify_challenges WHERE id=?').run(challengeId)
        fail(502, 'notification_unavailable')
      }
    }
  }
  ctx.json(202, { challengeId })
}

async function confirm(ctx, app) {
  const data = await readObject(ctx)
  const id = validated(data.challengeId, 128)
  const code = validated(data.confirmationCode, 128)
  const token = secret()
  const { db } = ctx
  rateLimit(db, ['confirm-ip', app.id, ctx.req.socket?.remoteAddress || 'unknown'], 120, minute)
  transaction(db, () => {
    const challenge = db.prepare(`
      DELETE FROM notify_challenges WHERE id=? AND app_id=? AND code_hash=? AND expires_at>? RETURNING account_id
    `).get(id, app.id, digest(code), Date.now())
    if (!challenge) fail(403, 'invalid_challenge')
    db.prepare(`
      INSERT INTO notify_subscriptions(id,app_id,account_id,token_hash) VALUES(?,?,?,?)
      ON CONFLICT(app_id,account_id) DO UPDATE SET token_hash=excluded.token_hash
    `).run(randomUUID(), app.id, challenge.account_id, digest(token))
  })
  ctx.json(200, { subscriptionToken: token })
}

function authenticated(ctx, app) {
  const header = ctx.req.headers.authorization
  const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)
  const subscription = match && ctx.db.prepare('SELECT * FROM notify_subscriptions WHERE app_id=? AND token_hash=?')
    .get(app.id, digest(match[1]))
  if (!subscription) fail(401, 'invalid_subscription')
  return subscription
}

function summary(row) {
  return { id: row.id, status: row.status, sendAt: new Date(row.send_at).toISOString() }
}

function scheduleTime(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) fail(400, 'invalid_send_at')
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) fail(400, 'invalid_send_at')
  return new Date(parsed).toISOString()
}

async function createReminder(ctx, app) {
  const data = await readObject(ctx)
  const requestId = validated(data.requestId, 128)
  const requested = scheduleTime(data.sendAt)
  const { db } = ctx
  const now = Date.now()
  let created = false
  const row = transaction(db, () => {
    const subscription = authenticated(ctx, app)
    const existing = db.prepare('SELECT * FROM notify_reminders WHERE subscription_id=? AND request_id=?')
      .get(subscription.id, requestId)
    if (existing) {
      if (existing.requested_at !== requested) fail(409, 'idempotency_conflict')
      return existing
    }
    consumeQuota(db, app.owner_id, ctx.config.monthlyQuota, now)
    const id = randomUUID()
    const sendAt = requested ? Date.parse(requested) : now
    db.prepare(`
      INSERT INTO notify_reminders(id,app_id,subscription_id,request_id,requested_at,content,route,created_at,send_at,next_at,open_code,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'queued')
    `).run(id, app.id, subscription.id, requestId, requested, app.content, app.route, now, sendAt, Math.max(now, sendAt), secret())
    created = true
    return { id, status: 'queued', send_at: sendAt }
  })
  ctx.json(created ? 201 : 200, summary(row))
}

async function changeReminder(ctx, app, id, action) {
  const code = action === 'opened' ? validated((await readObject(ctx)).openCode, 128) : null
  const { db } = ctx
  const row = transaction(db, () => {
    const sub = authenticated(ctx, app)
    const row = db.prepare('SELECT * FROM notify_reminders WHERE id=? AND subscription_id=? AND app_id=?')
      .get(id, sub.id, app.id)
    if (!row) fail(404, 'reminder_not_found')
    const status = action === 'cancel' ? 'cancelled' : 'opened'
    if (action === 'opened') {
      if (digest(code) !== digest(row.open_code)) fail(403, 'invalid_open_code')
      const openable = ['sent', 'sending', 'opened', 'uncertain'].includes(row.status)
        || (row.status === 'queued' && row.unknown_delivery === 1)
      if (!openable) fail(409, 'not_sent')
    }
    if (row.status === status) return row
    if (action === 'cancel' && row.status !== 'queued') fail(409, 'cannot_cancel')
    db.prepare('UPDATE notify_reminders SET status=?,lease=NULL,lease_until=NULL WHERE id=?').run(status, id)
    return { ...row, status }
  })
  ctx.json(200, summary(row))
}

function unsubscribe(ctx, app) {
  const { db } = ctx
  transaction(db, () => {
    const sub = authenticated(ctx, app)
    db.prepare('UPDATE notify_subscriptions SET token_hash=NULL WHERE id=?').run(sub.id)
    db.prepare("UPDATE notify_reminders SET status='cancelled' WHERE subscription_id=? AND status='queued'").run(sub.id)
    // Keep an in-flight attempt observable; revocation also stops it retrying after a later re-enrollment.
    db.prepare("UPDATE notify_reminders SET stop_retry=1 WHERE subscription_id=? AND status='sending'").run(sub.id)
    db.prepare('DELETE FROM notify_challenges WHERE app_id=? AND account_id=?').run(app.id, sub.account_id)
  })
  ctx.json(200, { unsubscribed: true })
}

export async function handleNotify(ctx) {
  const match = /^\/v1\/apps\/([^/]+)\/(subscriptions|confirm|unsubscribe|reminders(?:\/([^/]+)\/(cancel|opened))?)$/.exec(ctx.url.pathname)
  if (!match) return false
  if (ctx.req.method !== 'POST') fail(405, 'method_not_allowed')
  const app = ctx.db.prepare('SELECT * FROM apps WHERE id=?').get(match[1])
  if (!app) fail(404, 'app_not_found')
  switch (match[2]) {
    case 'subscriptions': await subscribe(ctx, app); break
    case 'confirm': await confirm(ctx, app); break
    case 'unsubscribe': unsubscribe(ctx, app); break
    case 'reminders': await createReminder(ctx, app); break
    default: await changeReminder(ctx, app, match[3], match[4])
  }
  return true
}

function claim(db) {
  return transaction(db, () => {
    const now = Date.now()
    // Expired leases can represent cloud-accepted requests whose response was lost.
    // Reclaim them using the original reminder ID for every delivery attempt.
    db.prepare(`
      UPDATE notify_reminders SET status=CASE WHEN stop_retry=1 THEN 'cancelled' ELSE 'uncertain' END,
        unknown_delivery=1,lease=NULL,lease_until=NULL
      WHERE status='sending' AND lease_until<=? AND attempts>=?
    `).run(now, maxAttempts)
    db.prepare(`
      UPDATE notify_reminders SET status='cancelled',lease=NULL,lease_until=NULL
      WHERE ((status='queued' AND next_at<=?) OR (status='sending' AND lease_until<=?))
        AND (stop_retry=1 OR subscription_id IN (SELECT id FROM notify_subscriptions WHERE token_hash IS NULL))
    `).run(now, now)
    const row = db.prepare(`
      SELECT r.*,s.account_id FROM notify_reminders r
      JOIN notify_subscriptions s ON s.id=r.subscription_id AND s.app_id=r.app_id
      JOIN apps a ON a.id=r.app_id
      WHERE ((r.status='queued' AND r.next_at<=?) OR (r.status='sending' AND r.lease_until<=?))
        AND s.token_hash IS NOT NULL
      ORDER BY r.next_at,r.id LIMIT 1
    `).get(now, now)
    if (!row) return null
    const lease = randomUUID()
    if (row.status === 'sending') row.unknown_delivery = 1
    db.prepare("UPDATE notify_reminders SET status='sending',attempts=attempts+1,lease=?,lease_until=?,unknown_delivery=? WHERE id=?")
      .run(lease, now + leaseDuration, row.unknown_delivery, row.id)
    return { row, lease, app: db.prepare('SELECT * FROM apps WHERE id=?').get(row.app_id) }
  })
}

export async function tick(ctx) {
  const { db, provider } = ctx
  db.prepare('DELETE FROM notify_limits WHERE expires_at<=?').run(Date.now())
  db.prepare('DELETE FROM notify_challenges WHERE expires_at<=?').run(Date.now())
  let count = 0
  while (count < 20) {
    const job = claim(db)
    if (!job) break
    const { row, lease, app } = job
    count++
    try {
      await provider.send(app, row.account_id, row.id, row.content, row.route, { reminderId: row.id, openCode: row.open_code })
    } catch (error) {
      const retry = error?.retryable !== false && row.attempts + 1 < maxAttempts
      const unknown = row.unknown_delivery === 1 || error?.deliveryUnknown !== false
      const finalStatus = unknown ? 'uncertain' : 'failed'
      const status = retry ? 'queued' : finalStatus
      db.prepare(`
        UPDATE notify_reminders SET status=CASE WHEN stop_retry=1 THEN 'cancelled' ELSE ? END,
          unknown_delivery=?,next_at=?,lease=NULL,lease_until=NULL WHERE id=? AND lease=?
      `).run(status, Number(unknown), Date.now() + minute * 2 ** row.attempts, row.id, lease)
      continue
    }
    db.prepare("UPDATE notify_reminders SET status='sent',lease=NULL,lease_until=NULL WHERE id=? AND lease=?")
      .run(row.id, lease)
  }
  return count
}
