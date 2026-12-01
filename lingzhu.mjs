import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { withTransaction } from './database.mjs'
import { enqueueReminder, fail, rateLimit, readObject, validated, verifyAccount } from './notify.mjs'

const minute = 60_000
const ticketLifetime = 10 * minute
const hash = text => createHash('sha256').update(text).digest('hex')
function keyFor(key, purpose, ...fields) {
  return createHmac('sha256', key).update(JSON.stringify(['tradewind:lingzhu:v1', purpose, ...fields])).digest('base64url')
}

export async function initLingzhu(client, plugin) {
  if (!plugin) return
  await client.query(`
    CREATE TABLE IF NOT EXISTS lingzhu_tickets (
      proof_hash TEXT PRIMARY KEY, ticket_hash TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL REFERENCES notify_subscriptions(id),
      token_hash TEXT NOT NULL, expires_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lingzhu_tickets_expiry ON lingzhu_tickets(expires_at)
  `)
}

async function prepare(ctx, agentId, data) {
  const sk = validated(data.developerSk, 4096)
  const account = validated(data.accountId)
  const code = validated(data.code, 4096)
  if (data.consent !== true) fail(400, 'consent_required')
  const operation = data.operationId === undefined ? null : validated(data.operationId, 128)
  const key = ctx.config.key
  const ownerId = 'lingzhu_' + keyFor(key, 'owner', sk)
  const appId = 'app_' + keyFor(key, 'app', ownerId, agentId)
  const proofHash = keyFor(key, 'proof', appId, account, code)
  const ticket = keyFor(key, 'ticket', proofHash, operation)
  const requestId = keyFor(key, 'request', appId, account, operation === null ? ['proof', proofHash] : ['operation', operation])
  const ticketHash = hash(ticket)
  // Charge before calling Rokid, including rejected proofs. Retries only reissue the same ticket.
  await withTransaction(ctx.db, async client => {
    await rateLimit(client, ['lingzhu-prepare'], 300, minute)
    // Only the transport peer contributes to this limit; cap the number of rows for unverified callers.
    const peer = ctx.req.socket?.remoteAddress || 'unknown'
    const bucket = parseInt(hash(peer).slice(0, 4), 16) % 1024
    await rateLimit(client, ['lingzhu-peer', bucket], 60, minute)
  })
  // Coalesce retries of one single-use proof across processes. The upstream call is bounded by its timeout.
  await withTransaction(ctx.db, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('lingzhu.proof'), hashtext($1))", [proofHash])
    const now = Date.now()
    const { rows: [previous] } = await client.query(
      'SELECT ticket_hash,expires_at FROM lingzhu_tickets WHERE proof_hash=$1', [proofHash])
    if (previous && Number(previous.expires_at) > now) {
      if (previous.ticket_hash !== ticketHash) fail(409, 'proof_already_used')
      return
    }
    const cipher = ctx.seal(sk)
    await verifyAccount(ctx.provider, { id: appId, agent_id: agentId, sk_cipher: cipher }, account, code)
    // Only verified credentials reach storage. Distinct credentials can never overwrite each other.
    await client.query(`INSERT INTO users(id,subject,name) VALUES ($1,$2,'灵珠插件开发者')
      ON CONFLICT(id) DO NOTHING`, [ownerId, 'service:' + ownerId])
    await client.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [ownerId])
    const { rows: [apps] } = await client.query(`SELECT COUNT(*)::int AS total, BOOL_OR(id=$2) AS registered
      FROM apps WHERE owner_id=$1`, [ownerId, appId])
    if (!apps.registered) {
      if (apps.total >= ctx.config.maxApps) fail(429, 'app_limit_exceeded')
      await client.query(`INSERT INTO apps(id,owner_id,name,agent_id,sk_cipher)
        VALUES ($1,$2,'信风推送 · 灵珠',$3,$4)`, [appId, ownerId, agentId, cipher])
    }
    // A random, unexposed token hash marks an active plugin subscription. Keep an existing device
    // token (and all outstanding tickets) valid when preparing a second reminder for this person.
    const { rows: [sub] } = await client.query(`
      INSERT INTO notify_subscriptions AS s(id,app_id,account_id,token_hash) VALUES ($1,$2,$3,$4)
      ON CONFLICT(app_id,account_id) DO UPDATE SET token_hash=COALESCE(s.token_hash,excluded.token_hash)
      RETURNING id,token_hash`, [randomUUID(), appId, account, randomBytes(32).toString('hex')])
    await client.query('DELETE FROM lingzhu_tickets WHERE expires_at<=$1', [now])
    await client.query(`INSERT INTO lingzhu_tickets(proof_hash,ticket_hash,request_id,subscription_id,token_hash,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [proofHash, ticketHash, requestId, sub.id, sub.token_hash, now + ticketLifetime])
  })
  ctx.json(200, { ticket, requestId })
}

async function schedule(ctx, agentId, data) {
  if (typeof data.ticket !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(data.ticket)) fail(403, 'invalid_ticket')
  const ticketHash = hash(data.ticket)
  const { rows: [app] } = await ctx.db.query(`SELECT a.id,a.owner_id,t.request_id FROM lingzhu_tickets t
    JOIN notify_subscriptions s ON s.id=t.subscription_id
    JOIN apps a ON a.id=s.app_id
    WHERE t.ticket_hash=$1 AND a.agent_id=$2 AND s.token_hash=t.token_hash AND t.expires_at>$3`,
  [ticketHash, agentId, Date.now()])
  if (!app) fail(403, 'invalid_ticket')
  const payload = { requestId: app.request_id, content: data.content, sendAt: data.sendAt }
  const { reminder } = await enqueueReminder(ctx, app, payload, async client => {
    const { rows: [sub] } = await client.query(`SELECT s.id FROM notify_subscriptions s
      JOIN lingzhu_tickets t ON t.subscription_id=s.id
      WHERE t.ticket_hash=$1 AND s.app_id=$2 AND t.token_hash=s.token_hash AND t.expires_at>$3
      FOR UPDATE OF s`, [ticketHash, app.id, Date.now()])
    if (!sub) fail(403, 'invalid_ticket')
    return sub
  })
  ctx.json(200, { ...reminder, requestId: app.request_id })
}

export async function handleLingzhu(ctx) {
  const path = ctx.url.pathname
  if (path !== '/v1/lingzhu/prepare' && path !== '/v1/lingzhu/schedule') return false
  if (!ctx.config.plugin) fail(404, 'not_found')
  if (ctx.req.method !== 'POST') fail(405, 'method_not_allowed')
  const data = await readObject(ctx)
  const agentId = validated(data.agentId, 128)
  if (path === '/v1/lingzhu/prepare') await prepare(ctx, agentId, data)
  else await schedule(ctx, agentId, data)
  return true
}
