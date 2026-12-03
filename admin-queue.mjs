import { randomUUID } from 'node:crypto'
import { withTransaction } from './database.mjs'
import { adminSendOnce, fail, messageContent, readObject } from './notify.mjs'

function readCursor(cursor, view) {
  if (cursor === null) return [null, null]
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) fail(400, 'invalid_cursor')
  let position
  try { position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) }
  catch { fail(400, 'invalid_cursor') }
  if (!Array.isArray(position) || position.length !== 3 || position[0] !== view ||
      !Number.isSafeInteger(position[1]) || typeof position[2] !== 'string' ||
      !position[2] || /[\x00-\x1f]/.test(position[2])) fail(400, 'invalid_cursor')
  return [position[1], position[2]]
}

export async function listAdminQueue(ctx) {
  const params = ctx.url.searchParams
  const view = params.get('view') ?? 'pending'
  if (!['pending', 'debug'].includes(view)) fail(400, 'invalid_view')
  const limit = params.get('limit') ?? '50'
  if (!/^(?:[1-9]\d?|100)$/.test(limit)) fail(400, 'invalid_limit')
  const [timestamp, id] = readCursor(params.get('cursor'), view)
  const pending = view === 'pending'
  const sortKey = pending ? 'r.send_at' : 'r.created_at'
  const direction = pending ? 'ASC' : 'DESC'
  const filter = pending
    ? "r.debug_source_id IS NULL AND r.status IN ('queued','sending')"
    : 'r.debug_source_id IS NOT NULL'
  const { rows } = await ctx.db.query(`
    SELECT r.id,a.id AS "appId",a.name AS "appName",a.agent_id AS "agentId",
      CASE WHEN length(s.account_id)>8 THEN left(s.account_id,3)||'…'||right(s.account_id,3)
        ELSE '••••' END AS "accountMask",
      r.content,r.status,r.send_at,r.next_at,r.attempts,r.debug_source_id AS "sourceId",
      ${sortKey} AS position
    FROM notify_reminders r JOIN apps a ON a.id=r.app_id
    JOIN notify_subscriptions s ON s.id=r.subscription_id AND s.app_id=r.app_id
    WHERE ${filter} AND ($1::bigint IS NULL OR (${sortKey},r.id)${pending ? '>' : '<'}($1,$2::text))
    ORDER BY ${sortKey} ${direction}, r.id ${direction} LIMIT $3`, [timestamp, id, Number(limit) + 1])
  let nextCursor = ''
  if (rows.length > Number(limit)) {
    rows.pop()
    const last = rows.at(-1)
    nextCursor = Buffer.from(JSON.stringify([view, Number(last.position), last.id])).toString('base64url')
  }
  const items = rows.map(({ send_at, next_at, position, ...row }) => ({
    ...row, sendAt: new Date(Number(send_at)).toISOString(),
    nextAt: row.status === 'queued' ? new Date(Number(next_at)).toISOString() : null,
  }))
  return { items, nextCursor }
}

export async function listAdminUsage(ctx) {
  const month = ctx.url.searchParams.get('month') ?? new Date().toISOString().slice(0, 7)
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) fail(400, 'invalid_month')
  const start = Date.parse(month + '-01T00:00:00Z')
  const end = new Date(start)
  end.setUTCMonth(end.getUTCMonth() + 1)

  const { rows: [summary] } = await ctx.db.query(`
    WITH app_usage AS (
      SELECT app_id,count(*)::float8 AS created
      FROM notify_reminders
      WHERE created_at >= $1 AND created_at < $2 AND debug_source_id IS NULL
      GROUP BY app_id
    ), most_active AS (
      SELECT a.id AS "appId",a.name AS "appName",a.agent_id AS "agentId",
        right(a.owner_id,8) AS "ownerSuffix",au.created,
        CASE WHEN starts_with(u.subject,'service:') THEN 'lingzhu'
          WHEN starts_with(u.subject,'demo:') THEN 'demo' ELSE 'console' END AS source
      FROM app_usage au JOIN apps a ON a.id=au.app_id JOIN users u ON u.id=a.owner_id
      ORDER BY au.created DESC,a.id LIMIT 20
    )
    SELECT coalesce(sum(used),0)::float8 AS created,count(*)::float8 AS developers,
      (SELECT count(*)::float8 FROM app_usage) AS apps,
      (SELECT coalesce(json_agg(m ORDER BY m.created DESC,m."appId"),'[]') FROM most_active m) AS "topApps"
    FROM notify_quota WHERE month=$3 AND used>0`, [start, end.getTime(), month])
  return { month, ...summary }
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i

export async function enqueueAdminDebug(ctx, sourceId) {
  const body = await readObject(ctx)
  if (typeof body.requestId !== 'string' || !uuid.test(body.requestId)) fail(400, 'invalid_request_id')
  const requestId = body.requestId.toLowerCase()
  const content = messageContent(body.content)
  return withTransaction(ctx.db, async client => {
    // Serialize identical operator actions across processes, including conflicting targets.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tradewind.admin.debug'),hashtext($1))", [requestId])
    const { rows: [previous] } = await client.query(`SELECT id,status,content,debug_source_id FROM notify_reminders
      WHERE debug_request_id=$1`, [requestId])
    if (previous) {
      if (previous.debug_source_id !== sourceId || previous.content !== content) fail(409, 'idempotency_conflict')
      return { created: false, reminder: { id: previous.id, status: previous.status } }
    }

    // Use the same lock order as unsubscribe/cancel: subscription first, then reminder.
    const { rows: [sub] } = await client.query(`SELECT s.id,s.app_id,s.token_hash IS NOT NULL AS active
      FROM notify_reminders r JOIN notify_subscriptions s ON s.id=r.subscription_id AND s.app_id=r.app_id
      WHERE r.id=$1 AND r.debug_source_id IS NULL FOR UPDATE OF s`, [sourceId])
    if (!sub) fail(404, 'source_not_found')
    if (!sub.active) fail(409, 'subscription_revoked')
    const { rows: [source] } = await client.query(`SELECT status,stop_retry FROM notify_reminders
      WHERE id=$1 FOR SHARE`, [sourceId])
    if (!source || source.stop_retry || !['queued','sending'].includes(source.status)) fail(409, 'source_inactive')

    const { rows: [reminder] } = await client.query(`INSERT INTO notify_reminders(
        id,app_id,subscription_id,debug_source_id,debug_request_id,requested_at,content,route,
        created_at,send_at,next_at,open_code,status,stop_retry)
      VALUES($1,$2,$3,$4,$5,'',$6,'',$7,$7,$7,'','queued',${adminSendOnce}) RETURNING id,status`,
    [randomUUID(), sub.app_id, sub.id, sourceId, requestId, content, Date.now()])
    return { created: true, reminder }
  })
}
