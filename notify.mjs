import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { withTransaction } from './database.mjs'

const minute = 60_000
const hour = 60 * minute
const maxAttempts = 4
const leaseDuration = 2 * minute
// Stored stop_retry values: 0 = ordinary job, 1 = revoked, 2 = one-shot admin job.
// Older workers claim only value 0, including during rolling deploys or rollbacks.
export const adminSendOnce = 2

export function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function secret() {
  return randomBytes(32).toString('base64url')
}

export async function initNotify(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS notify_subscriptions (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id), account_id TEXT NOT NULL,
      token_hash TEXT UNIQUE, UNIQUE(app_id,account_id)
    );
    CREATE TABLE IF NOT EXISTS notify_reminders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id), subscription_id TEXT NOT NULL REFERENCES notify_subscriptions(id),
      request_id TEXT NOT NULL, requested_at TEXT NOT NULL,
      content TEXT NOT NULL, route TEXT NOT NULL, parameters TEXT NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL, send_at BIGINT NOT NULL, next_at BIGINT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      open_code TEXT NOT NULL, unknown_delivery INTEGER NOT NULL DEFAULT 0,
      lease TEXT, lease_until BIGINT, stop_retry INTEGER NOT NULL DEFAULT 0, UNIQUE(subscription_id,request_id)
    );
    ALTER TABLE notify_reminders
      ALTER COLUMN request_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS debug_source_id TEXT REFERENCES notify_reminders(id),
      ADD COLUMN IF NOT EXISTS debug_request_id UUID CHECK (
        (debug_request_id IS NULL AND debug_source_id IS NULL AND request_id IS NOT NULL) OR
        (debug_request_id IS NOT NULL AND debug_source_id IS NOT NULL AND request_id IS NULL AND stop_retry IN (1,${adminSendOnce}))
      );
    CREATE UNIQUE INDEX IF NOT EXISTS notify_debug_request ON notify_reminders(debug_request_id)
      WHERE debug_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS notify_admin_pending ON notify_reminders(send_at,id)
      WHERE debug_source_id IS NULL AND status IN ('queued','sending');
    CREATE INDEX IF NOT EXISTS notify_admin_debug ON notify_reminders(created_at,id)
      WHERE debug_source_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS notify_due ON notify_reminders(status,next_at);
    CREATE INDEX IF NOT EXISTS notify_lease ON notify_reminders(status,lease_until);
    CREATE INDEX IF NOT EXISTS notify_log ON notify_reminders(app_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS notify_quota (
      owner_id TEXT NOT NULL, month TEXT NOT NULL, used INTEGER NOT NULL,
      PRIMARY KEY(owner_id,month)
    );
    CREATE TABLE IF NOT EXISTS notify_limits (
      key TEXT PRIMARY KEY, expires_at BIGINT NOT NULL, hits INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notify_limits_expiry ON notify_limits(expires_at);
  `)
}

function monthOf(now) {
  return new Date(now).toISOString().slice(0, 7)
}

export async function usage(db, ownerId, limit) {
  const month = monthOf(Date.now())
  const { rows } = await db.query('SELECT used FROM notify_quota WHERE owner_id=$1 AND month=$2', [ownerId, month])
  return { used: rows[0]?.used ?? 0, limit, month }
}

export async function deliveries(db, ownerId) {
  const { rows } = await db.query(`
    SELECT r.id,r.app_id AS "appId",a.name AS "appName",r.status,r.send_at,r.attempts
    FROM notify_reminders r JOIN apps a ON a.id=r.app_id
    WHERE a.owner_id=$1 AND r.debug_source_id IS NULL ORDER BY r.created_at DESC,r.id DESC LIMIT 100
  `, [ownerId])
  return rows.map(({ send_at, ...row }) => ({ ...row, sendAt: new Date(Number(send_at)).toISOString() }))
}

async function consumeQuota(db, ownerId, limit, now) {
  if (!Number.isSafeInteger(limit) || limit < 1) fail(429, 'monthly_quota_exceeded')
  const { rowCount } = await db.query(`
    INSERT INTO notify_quota AS q(owner_id,month,used) VALUES ($1,$2,1)
    ON CONFLICT(owner_id,month) DO UPDATE SET used=q.used+1 WHERE q.used<$3
  `, [ownerId, monthOf(now), limit])
  if (!rowCount) fail(429, 'monthly_quota_exceeded')
}

export async function rateLimit(db, keyParts, max, duration) {
  const now = Date.now()
  const { rowCount } = await db.query(`
    INSERT INTO notify_limits AS l(key,expires_at,hits) VALUES ($1,$2,1)
    ON CONFLICT(key) DO UPDATE SET
      hits=CASE WHEN l.expires_at<=$3 THEN 1 ELSE l.hits+1 END,
      expires_at=CASE WHEN l.expires_at<=$3 THEN excluded.expires_at ELSE l.expires_at END
    WHERE l.expires_at<=$3 OR l.hits<$4
  `, [digest(JSON.stringify(keyParts)), now + duration, now, max])
  if (!rowCount) fail(429, 'rate_limited')
}

export function validated(value, max = 256) {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, 'invalid_input')
  }
  return value
}

export function normalizeLingzhuAccountId(value) {
  let accountId = value
  if (typeof value === 'string' && value.startsWith('"')) {
    try { accountId = JSON.parse(value) } catch { accountId = null }
  }
  if (typeof accountId !== 'string' || !accountId.trim() || accountId.trim() !== accountId ||
      accountId.length > 256 || /["\u0000-\u001f\u007f]/.test(accountId)) {
    throw Object.assign(new Error('Invalid Lingzhu account ID'), {
      status: 400, code: 'invalid_account_id', retryable: false, deliveryUnknown: false,
    })
  }
  return accountId
}

function pageRoute(value) {
  if (typeof value !== 'string' || value.length > 180 || !/^pages\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(value)) {
    fail(400, 'invalid_route')
  }
  return value
}

const reservedKeys = new Set(['reminderId', 'openCode', '__proto__', 'constructor', 'prototype'])

function canonicalParameters(input = {}) {
  if (!input || Array.isArray(input) || typeof input !== 'object') fail(400, 'invalid_parameters')
  function normalize(value, depth) {
    if (depth > 8) fail(400, 'invalid_parameters')
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value
    if (Array.isArray(value)) return value.map(item => normalize(item, depth + 1))
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) fail(400, 'invalid_parameters')
    const result = Object.create(null)
    for (const key of Object.keys(value).sort()) {
      if (reservedKeys.has(key)) fail(400, 'invalid_parameters')
      result[key] = normalize(value[key], depth + 1)
    }
    return result
  }
  const json = JSON.stringify(normalize(input, 0))
  if (Buffer.byteLength(json) > 2048) fail(400, 'invalid_parameters')
  return json
}

export function messageContent(value) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 256 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    fail(400, 'invalid_content')
  }
  return value
}

export async function readObject(ctx) {
  const value = await ctx.body()
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_input')
  return value
}

async function subscribe(ctx, app) {
  const { db, req, provider } = ctx
  const data = await readObject(ctx)
  const account = validated(data.accountId)
  const proof = validated(data.code, 4096)
  if (data.consent !== true) fail(400, 'consent_required')
  // Bound both calls to the proof provider and account-specific rate-limit rows.
  await withTransaction(db, async client => {
    await rateLimit(client, ['verify-ip', app.id, req.socket?.remoteAddress || 'unknown'], 60, minute)
    await rateLimit(client, ['verify-app', app.id], 300, minute)
    await rateLimit(client, ['verify-account', app.id, account], 6, hour)
  })
  await verifyAccount(provider, app, account, proof)

  const token = secret()
  await db.query(`
    INSERT INTO notify_subscriptions(id,app_id,account_id,token_hash) VALUES($1,$2,$3,$4)
    ON CONFLICT(app_id,account_id) DO UPDATE SET token_hash=excluded.token_hash
  `, [randomUUID(), app.id, account, digest(token)])
  ctx.json(200, { subscriptionToken: token })
}

export async function verifyAccount(provider, app, account, proof) {
  let verified
  try {
    verified = await provider.verify(app, account, proof)
  } catch {
    fail(502, 'verification_unavailable')
  }
  if (verified !== true) fail(403, 'verification_failed')
}

// Serialize token rotation, revocation, and reminder mutations for this subscription.
async function authenticated(client, req, app) {
  const header = req.headers.authorization
  const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)
  if (!match) fail(401, 'invalid_subscription')
  const { rows: [subscription] } = await client.query(
    'SELECT id FROM notify_subscriptions WHERE app_id=$1 AND token_hash=$2 FOR UPDATE',
    [app.id, digest(match[1])])
  if (!subscription) fail(401, 'invalid_subscription')
  return subscription
}

export function reminderSummary(row) {
  return { id: row.id, status: row.status, sendAt: new Date(Number(row.send_at)).toISOString() }
}

function scheduleTime(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) fail(400, 'invalid_send_at')
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) fail(400, 'invalid_send_at')
  return new Date(parsed).toISOString()
}

export async function enqueueReminder(ctx, app, data, authorize) {
  if (typeof data.requestId !== 'string' || !data.requestId.trim()) fail(400, 'request_id_required')
  const requestId = validated(data.requestId, 128)
  const requested = scheduleTime(data.sendAt)
  const route = data.route == null || data.route === '' ? '' : pageRoute(data.route)
  const content = messageContent(data.content)
  const parameters = canonicalParameters(data.parameters)
  if (!route && parameters !== '{}') fail(400, 'parameters_require_route')
  const { db } = ctx
  const now = Date.now()
  let created = false
  const row = await withTransaction(db, async client => {
    const subscription = await authorize(client)
    const { rows: [existing] } = await client.query(
      'SELECT * FROM notify_reminders WHERE subscription_id=$1 AND request_id=$2', [subscription.id, requestId])
    if (existing) {
      if (existing.requested_at !== requested || existing.route !== route ||
          existing.content !== content || existing.parameters !== parameters) fail(409, 'idempotency_conflict')
      return existing
    }
    await consumeQuota(client, app.owner_id, ctx.config.monthlyQuota, now)
    const id = randomUUID()
    const sendAt = requested ? Date.parse(requested) : now
    await client.query(`
      INSERT INTO notify_reminders(id,app_id,subscription_id,request_id,requested_at,content,route,created_at,send_at,next_at,open_code,parameters,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'queued')
    `, [id, app.id, subscription.id, requestId, requested, content, route, now, sendAt, Math.max(now, sendAt), route ? secret() : '', parameters])
    created = true
    return { id, status: 'queued', send_at: sendAt }
  })
  return { created, reminder: reminderSummary(row) }
}

async function createReminder(ctx, app) {
  const data = await readObject(ctx)
  const { created, reminder } = await enqueueReminder(ctx, app, data, client => authenticated(client, ctx.req, app))
  ctx.json(created ? 201 : 200, reminder)
}

async function changeReminder(ctx, app, id, action) {
  const receipt = action === 'opened' ? await readObject(ctx) : null
  const { db } = ctx
  const row = await withTransaction(db, async client => {
    const sub = await authenticated(client, ctx.req, app)
    const { rows: [row] } = await client.query(
      'SELECT * FROM notify_reminders WHERE id=$1 AND subscription_id=$2 AND app_id=$3 AND debug_source_id IS NULL FOR UPDATE', [id, sub.id, app.id])
    if (!row) fail(404, 'reminder_not_found')
    const status = action === 'cancel' ? 'cancelled' : 'opened'
    if (action === 'opened') {
      if (!row.route) fail(409, 'open_not_supported')
      const code = validated(receipt.openCode, 128)
      if (digest(code) !== digest(row.open_code)) fail(403, 'invalid_open_code')
      const openable = ['sent', 'sending', 'opened', 'uncertain'].includes(row.status)
        || (row.status === 'queued' && row.unknown_delivery === 1)
      if (!openable) fail(409, 'not_sent')
    }
    if (row.status === status) return row
    if (action === 'cancel' && row.status !== 'queued') fail(409, 'cannot_cancel')
    await client.query('UPDATE notify_reminders SET status=$1,lease=NULL,lease_until=NULL WHERE id=$2', [status, id])
    return { ...row, status }
  })
  ctx.json(200, reminderSummary(row))
}

async function unsubscribe(ctx, app) {
  const { db } = ctx
  await withTransaction(db, async client => {
    const sub = await authenticated(client, ctx.req, app)
    await client.query('UPDATE notify_subscriptions SET token_hash=NULL WHERE id=$1', [sub.id])
    // Read and transition each reminder while holding its row lock. A provider
    // failure can requeue a delivery concurrently with this unsubscribe.
    await client.query(`
      UPDATE notify_reminders SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
        stop_retry=1 WHERE subscription_id=$1 AND status IN ('queued','sending')
    `, [sub.id])
  })
  ctx.json(200, { unsubscribed: true })
}

export async function handleNotify(ctx) {
  const match = /^\/v1\/apps\/([^/]+)\/(subscriptions|unsubscribe|reminders(?:\/([^/]+)\/(cancel|opened))?)$/.exec(ctx.url.pathname)
  if (!match) return false
  if (ctx.req.method !== 'POST') fail(405, 'method_not_allowed')
  const { rows: [app] } = await ctx.db.query('SELECT * FROM apps WHERE id=$1', [match[1]])
  if (!app) fail(404, 'app_not_found')
  switch (match[2]) {
    case 'subscriptions': await subscribe(ctx, app); break
    case 'unsubscribe': await unsubscribe(ctx, app); break
    case 'reminders': await createReminder(ctx, app); break
    default: await changeReminder(ctx, app, match[3], match[4])
  }
  return true
}

// A lease can expire after the cloud accepted the send. Preserve that uncertainty
// while finalizing exhausted or revoked jobs, without blocking another worker.
async function recoverExpired(db, now) {
  await db.query(`
    WITH expired AS (
      SELECT r.id, (r.stop_retry=1 OR s.token_hash IS NULL) AS revoked
      FROM notify_reminders r JOIN notify_subscriptions s ON s.id=r.subscription_id
      WHERE r.status='sending' AND r.lease_until<=$1
        AND (r.debug_source_id IS NOT NULL OR r.attempts>=$2 OR r.stop_retry=1 OR s.token_hash IS NULL)
      FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE notify_reminders r SET status=CASE WHEN expired.revoked THEN 'cancelled' ELSE 'uncertain' END,
      unknown_delivery=1,lease=NULL,lease_until=NULL
    FROM expired WHERE r.id=expired.id
  `, [now, maxAttempts])
}

async function claim(db) {
  const now = Date.now()
  const { rows } = await db.query(`
    WITH due AS (
      SELECT r.id,s.account_id,row_to_json(a) AS app,
        starts_with(a.owner_id,'lingzhu_') AND starts_with(COALESCE(r.request_id,source.request_id),'tw2.') AS plugin_v2
      FROM notify_reminders r JOIN notify_subscriptions s ON s.id=r.subscription_id AND s.app_id=r.app_id
      JOIN apps a ON a.id=r.app_id
      LEFT JOIN notify_reminders source ON source.id=r.debug_source_id
      WHERE ((r.status='queued' AND r.next_at<=$1)
        OR (r.status='sending' AND r.debug_source_id IS NULL AND r.lease_until<=$1 AND r.attempts<$2))
        AND s.token_hash IS NOT NULL
        AND (r.stop_retry=0 OR (r.stop_retry=${adminSendOnce} AND r.debug_source_id IS NOT NULL AND r.status='queued'))
      ORDER BY r.next_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE notify_reminders r SET status='sending',attempts=r.attempts+1,lease=$3,lease_until=$4,
      unknown_delivery=CASE WHEN r.status='sending' THEN 1 ELSE r.unknown_delivery END
    FROM due WHERE r.id=due.id RETURNING r.*,due.account_id,due.app,due.plugin_v2
  `, [now, maxAttempts, randomUUID(), now + leaseDuration])
  return rows[0]
}

export async function tick(ctx) {
  const { db, provider } = ctx
  const now = Date.now()
  await db.query(`
    WITH expired AS (
      SELECT key FROM notify_limits WHERE expires_at<=$1 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM notify_limits l USING expired WHERE l.key=expired.key
  `, [now])
  await recoverExpired(db, now)
  let count = 0
  while (count < 20) {
    const row = await claim(db)
    if (!row) break
    count++
    try {
      const params = row.route ? { ...JSON.parse(row.parameters), reminderId: row.id, openCode: row.open_code } : {}
      // Existing plugin subscriptions can contain a JSON-encoded account ID.
      const accountId = row.plugin_v2 ? normalizeLingzhuAccountId(row.account_id) : row.account_id
      await provider.send(row.app, accountId, row.id, row.content, row.route, params)
    } catch (error) {
      const retry = row.debug_source_id === null && error?.retryable !== false && row.attempts < maxAttempts
      const unknown = row.unknown_delivery === 1 || error?.deliveryUnknown !== false
      const finalStatus = unknown ? 'uncertain' : 'failed'
      const status = retry ? 'queued' : finalStatus
      await db.query(`
        UPDATE notify_reminders SET status=CASE WHEN stop_retry=1 THEN 'cancelled' ELSE $1 END,
          unknown_delivery=$2,next_at=$3,lease=NULL,lease_until=NULL WHERE id=$4 AND lease=$5
      `, [status, Number(unknown), Date.now() + minute * 2 ** (row.attempts - 1), row.id, row.lease])
      continue
    }
    await db.query("UPDATE notify_reminders SET status='sent',lease=NULL,lease_until=NULL WHERE id=$1 AND lease=$2",
      [row.id, row.lease])
  }
  return count
}
