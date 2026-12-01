import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { withTransaction } from './database.mjs'
import { enqueueReminder, fail, normalizeLingzhuAccountId, rateLimit, readObject, reminderSummary, validated, verifyAccount } from './notify.mjs'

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
    CREATE INDEX IF NOT EXISTS lingzhu_tickets_expiry ON lingzhu_tickets(expires_at);
    CREATE INDEX IF NOT EXISTS lingzhu_reminder_request ON notify_reminders(app_id,request_id);
    CREATE INDEX IF NOT EXISTS lingzhu_apps_by_agent ON apps(agent_id,owner_id)
  `)
}

async function limitPluginWrites(ctx) {
  await withTransaction(ctx.db, async client => {
    await rateLimit(client, ['lingzhu-prepare'], 300, minute)
    // Only the transport peer contributes to this limit; cap the number of rows for unverified callers.
    const peer = ctx.req.socket?.remoteAddress || 'unknown'
    const bucket = parseInt(hash(peer).slice(0, 4), 16) % 1024
    await rateLimit(client, ['lingzhu-peer', bucket], 60, minute)
  })
}

async function registerApp(client, ownerId, appId, agentId, cipher, maxApps) {
  await client.query(`INSERT INTO users(id,subject,name) VALUES ($1,$2,'灵珠插件开发者')
    ON CONFLICT(id) DO NOTHING`, [ownerId, 'service:' + ownerId])
  await client.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [ownerId])
  const { rows: [apps] } = await client.query(`SELECT COUNT(*)::int AS total, BOOL_OR(id=$2) AS registered
    FROM apps WHERE owner_id=$1`, [ownerId, appId])
  if (!apps.registered) {
    if (apps.total >= maxApps) fail(429, 'app_limit_exceeded')
    await client.query(`INSERT INTO apps(id,owner_id,name,agent_id,sk_cipher)
      VALUES ($1,$2,'信风推送 · 灵珠',$3,$4)`, [appId, ownerId, agentId, cipher])
  }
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
  await limitPluginWrites(ctx)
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
    await registerApp(client, ownerId, appId, agentId, cipher, ctx.config.maxApps)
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
  return { ticket, requestId }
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
  return { ...reminder, requestId: app.request_id }
}

// A request ID is an idempotency key only. The signature lets us issue IDs
// without creating database rows or requiring a recipient at this stage.
function issueRequestId(ctx, agentId, data) {
  const operation = data.operationId == null || data.operationId === '' ? randomUUID() : validated(data.operationId, 128)
  const seed = keyFor(ctx.config.key, 'v2-operation', agentId, operation)
  const signature = keyFor(ctx.config.key, 'v2-request', agentId, seed)
  return { requestId: 'tw2.' + seed + '.' + signature }
}

function checkRequestId(key, agentId, value) {
  if (value === undefined || value === '') fail(400, 'request_id_required')
  const parts = typeof value === 'string' && /^tw2\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(value)
  if (!parts) fail(400, 'invalid_request_id')
  const expected = keyFor(key, 'v2-request', agentId, parts[1])
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parts[2]))) fail(400, 'invalid_request_id')
}

async function scheduleWithRequestId(ctx, agentId, data) {
  checkRequestId(ctx.config.key, agentId, data.requestId)
  const sk = validated(data.developerSk, 4096)
  const account = normalizeLingzhuAccountId(data.accountId)
  const accountIds = [account, JSON.stringify(account)]
  await limitPluginWrites(ctx)
  const ownerId = 'lingzhu_' + keyFor(ctx.config.key, 'owner', sk)
  const appId = 'app_' + keyFor(ctx.config.key, 'app', ownerId, agentId)
  const app = { id: appId, owner_id: ownerId }
  // Register and enqueue in one transaction. Rokid checks the developer SK
  // when the worker delivers the message; queued is not a delivery receipt.
  const payload = { ...data, sendAt: data.sendAt === '' || data.sendAt === null ? undefined : data.sendAt }
  const { reminder } = await enqueueReminder(ctx, app, payload, async client => {
    await registerApp(client, ownerId, appId, agentId, ctx.seal(sk), ctx.config.maxApps)
    // registerApp holds the owner lock through commit, serializing first use
    // of an ID even when concurrent retries name different recipients.
    const { rows: [prior] } = await client.query(`
      SELECT s.account_id FROM notify_reminders r JOIN notify_subscriptions s ON s.id=r.subscription_id
      WHERE r.app_id=$1 AND r.request_id=$2 LIMIT 1`, [appId, data.requestId])
    if (prior && !accountIds.includes(prior.account_id)) fail(409, 'idempotency_conflict')
    if (!prior) {
      await client.query(`
        INSERT INTO notify_subscriptions(id,app_id,account_id,token_hash) VALUES ($1,$2,$3,$4)
        ON CONFLICT(app_id,account_id) DO NOTHING`, [randomUUID(), appId, account, randomBytes(32).toString('hex')])
    }
    const { rows: subscriptions } = await client.query(`
      SELECT id,account_id,token_hash FROM notify_subscriptions
      WHERE app_id=$1 AND account_id=ANY($2::text[]) ORDER BY id FOR UPDATE`, [appId, accountIds])
    // The original subscription owns the idempotency key, including on legacy retries.
    const sub = subscriptions.find(row => row.account_id === (prior?.account_id ?? account))
    if (!sub || subscriptions.some(row => !row.token_hash)) fail(403, 'subscription_revoked')
    return sub
  })
  return { ...reminder, requestId: data.requestId }
}

const tools = new Map([
  ['/v1/lingzhu/prepare', prepare],
  ['/v1/lingzhu/schedule', schedule],
  ['/v2/lingzhu/prepare', issueRequestId],
  ['/v2/lingzhu/schedule', scheduleWithRequestId],
  ['/v2/lingzhu/cancel', cancelReminder],
  ['/v2/lingzhu/workflow', invokeReminderWorkflow],
])

const reminderStatuses = new Set(['queued', 'sending', 'sent', 'opened', 'failed', 'uncertain', 'cancelled'])
const canCancelSql = "(r.status='queued' AND r.unknown_delivery=0)"

async function reminderScope(ctx, db, agentId, sk, accountId) {
  const ownerId = 'lingzhu_' + keyFor(ctx.config.key, 'owner', sk)
  const canonical = accountId === null ? null : normalizeLingzhuAccountId(accountId)
  const accountIds = canonical === null ? null : [canonical, JSON.stringify(canonical)]
  // Plugin registrations already have an SK-derived owner. Console registrations
  // predate the plugin, so match their encrypted credentials for this agent too.
  const { rows: candidates } = await db.query(`SELECT sk_cipher FROM apps
    WHERE agent_id=$1 AND (owner_id=$2 OR left(owner_id,8)<>'lingzhu_')`, [agentId, ownerId])
  const credentialHash = createHash('sha256').update(sk).digest()
  const ciphers = candidates.map(row => row.sk_cipher).filter(cipher =>
    timingSafeEqual(credentialHash, createHash('sha256').update(ctx.open(cipher)).digest()))
  return { ownerId, filters: [agentId, ciphers, accountId, ownerId, accountIds] }
}

// Both operations recheck the ciphertext in the data query to respect key rotation.
// Only v2 plugin rows accept the historical JSON-encoded alias for the recipient.
const scopedRemindersSql = `FROM apps a JOIN notify_reminders r ON r.app_id=a.id
  JOIN notify_subscriptions s ON s.id=r.subscription_id AND s.app_id=r.app_id
  WHERE r.debug_source_id IS NULL AND a.agent_id=$1 AND a.sk_cipher=ANY($2::text[])
    AND (a.owner_id=$4 OR left(a.owner_id,8)<>'lingzhu_')
    AND ($3::text IS NULL OR s.account_id=$3 OR
      (a.owner_id=$4 AND starts_with(r.request_id,'tw2.') AND s.account_id=ANY($5::text[])))`

async function cancelReminder(ctx, agentId, data) {
  const id = validated(data.id)
  const sk = validated(data.developerSk, 4096)
  if (data.accountId == null) fail(400, 'invalid_account_id')
  const reminder = await withTransaction(ctx.db, async client => {
    const { filters } = await reminderScope(ctx, client, agentId, sk, data.accountId)
    const { rows: [row] } = await client.query(`
      SELECT r.id,r.status,r.send_at,${canCancelSql} AS "canCancel"
      ${scopedRemindersSql} AND r.id=$6 FOR UPDATE OF r FOR SHARE OF a`, [...filters, id])
    if (!row) fail(404, 'reminder_not_found')
    if (row.status === 'cancelled') return row
    if (!row.canCancel) fail(409, 'cannot_cancel')
    await client.query("UPDATE notify_reminders SET status='cancelled',lease=NULL,lease_until=NULL WHERE id=$1", [id])
    return { ...row, status: 'cancelled' }
  })
  return reminderSummary(reminder)
}

async function listReminders(ctx) {
  const headers = ctx.req.headersDistinct
  const credentials = new Set([...(headers.developersk ?? []), ...(headers['x-developer-sk'] ?? [])])
  if (credentials.size > 1) fail(400, 'conflicting_developer_sk')
  const [sk] = credentials
  if (!sk) fail(401, 'developer_sk_required')
  validated(sk, 4096)
  const params = ctx.url.searchParams
  for (const name of ['agentId', 'accountId', 'status', 'limit', 'cursor']) {
    if (params.getAll(name).length > 1) fail(400, 'invalid_input')
  }
  if ([...params.keys()].some(name => /^(?:developerSk|x-developer-sk)$/i.test(name))) fail(400, 'credential_in_query')
  const agentId = validated(params.get('agentId'), 128)
  const accountId = params.get('accountId')
  return findReminders(ctx, agentId, sk, accountId, params)
}

async function findReminders(ctx, agentId, sk, accountId, params) {
  const status = params.get('status') || null
  if (status !== null && !reminderStatuses.has(status)) fail(400, 'invalid_status')
  const limitText = params.get('limit') ?? '50'
  if (!/^(?:[1-9]\d?|100)$/.test(limitText)) fail(400, 'invalid_limit')
  const limit = Number(limitText)
  const { ownerId, filters } = await reminderScope(ctx, ctx.db, agentId, sk, accountId)

  // Unfiltered requests keep the original signature so previously issued cursors remain valid.
  const cursorScope = [ownerId, agentId, accountId]
  if (status !== null) cursorScope.push(status)
  const sign = position => keyFor(ctx.config.key, 'list-cursor', ...cursorScope, position)
  let before = [null, null]
  if (params.has('cursor')) {
    const cursor = params.get('cursor')
    const match = /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/.exec(cursor)
    if (!match || !timingSafeEqual(Buffer.from(sign(match[1])), Buffer.from(match[2]))) fail(400, 'invalid_cursor')
    before = JSON.parse(Buffer.from(match[1], 'base64url').toString())
  }

  const { rows } = await ctx.db.query(`SELECT r.id,r.request_id AS "requestId",a.agent_id AS "agentId",
      s.account_id AS "accountId",a.owner_id=$4 AND starts_with(r.request_id,'tw2.') AS plugin_v2,
      r.content,r.status,r.created_at,r.send_at,${canCancelSql} AS "canCancel"
    ${scopedRemindersSql} AND ($6::text IS NULL OR r.status=$6)
      AND ($7::bigint IS NULL OR (r.created_at,r.id)<($7::bigint,$8::text))
    ORDER BY r.created_at DESC,r.id DESC LIMIT $9`,
  [...filters, status, ...before, limit + 1])
  let nextCursor = ''
  if (rows.length > limit) {
    rows.pop()
    const last = rows.at(-1)
    const position = Buffer.from(JSON.stringify([last.created_at, last.id])).toString('base64url')
    nextCursor = position + '.' + sign(position)
  }
  const items = rows.map(({ created_at, send_at, plugin_v2, ...item }) => {
    if (plugin_v2 && item.accountId.startsWith('"')) {
      // Keep malformed historical values inspectable when listing the whole agent.
      try { item.accountId = normalizeLingzhuAccountId(item.accountId) } catch {}
    }
    return { ...item, createdAt: new Date(Number(created_at)).toISOString(), sendAt: new Date(Number(send_at)).toISOString() }
  })
  return { items, nextCursor }
}

// The workflow binds credentials and the signed-in recipient outside USER_INPUT.
// A transport success lets the End node forward business errors through the same text stream.
async function invokeReminderWorkflow(ctx, agentId, { developerSk, accountId, question }) {
  const reply = value => ({ reply: 'TRADEWIND_RESULT\n' + JSON.stringify(value) })
  try {
    const account = normalizeLingzhuAccountId(accountId)
    const sk = validated(developerSk, 4096)
    if (question === '查询') return reply({ protocol: 'tradewind-reminders-v1' })
    if (typeof question !== 'string') fail(400, 'invalid_workflow_input')
    let input
    try { input = JSON.parse(question) } catch { fail(400, 'invalid_workflow_input') }
    if (!input || Array.isArray(input) || typeof input !== 'object') fail(400, 'invalid_workflow_input')
    if (input.accountId !== undefined && normalizeLingzhuAccountId(input.accountId) !== account) {
      fail(403, 'account_mismatch')
    }
    switch (input.op) {
      case 'prepare':
        return reply(issueRequestId(ctx, agentId, { operationId: validated(input.operationId, 128) }))
      case 'schedule': {
        // This AIUI protocol requires a time even though the generic plugin also allows immediate delivery.
        if (!input.sendAt || typeof input.sendAt !== 'string') fail(400, 'invalid_send_at')
        const { requestId, content, sendAt, route, parameters } = input
        return reply(await scheduleWithRequestId(ctx, agentId, { developerSk: sk, accountId: account, requestId, content, sendAt, route, parameters }))
      }
      case 'list': {
        const params = new URLSearchParams()
        if (input.limit !== undefined) {
          if (!Number.isInteger(input.limit)) fail(400, 'invalid_limit')
          params.set('limit', String(input.limit))
        }
        if (input.cursor !== undefined) params.set('cursor', validated(input.cursor, 2200))
        if (input.status !== undefined) params.set('status', validated(input.status, 32))
        return reply(await findReminders(ctx, agentId, sk, account, params))
      }
      case 'cancel':
        return reply(await cancelReminder(ctx, agentId, { developerSk: sk, accountId: account, id: input.id }))
      default:
        fail(400, 'unknown_operation')
    }
  } catch (error) {
    if (error.status >= 400 && error.status < 500) return reply({ error: error.code })
    throw error
  }
}

export async function handleLingzhu(ctx) {
  if (ctx.url.pathname === '/v2/lingzhu/reminders') {
    if (!ctx.config.plugin) fail(404, 'not_found')
    if (ctx.req.method !== 'GET') fail(405, 'method_not_allowed')
    ctx.json(200, await listReminders(ctx))
    return true
  }
  const tool = tools.get(ctx.url.pathname)
  if (!tool) return false
  if (!ctx.config.plugin) fail(404, 'not_found')
  if (ctx.req.method !== 'POST') fail(405, 'method_not_allowed')
  const data = await readObject(ctx)
  const agentId = validated(data.agentId, 128)
  ctx.json(200, await tool(ctx, agentId, data))
  return true
}
