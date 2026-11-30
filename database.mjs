import { Pool } from 'pg'

export function requireDatabaseUrl(databaseUrl) {
  if (!URL.canParse(databaseUrl) || !['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) {
    throw Error('Configure DATABASE_URL with a PostgreSQL connection URL')
  }
  return databaseUrl
}

export function createPool(databaseUrl) {
  const pool = new Pool({ connectionString: requireDatabaseUrl(databaseUrl), connectionTimeoutMillis: 5000 })
  pool.on('error', error => console.error('Idle PostgreSQL connection failed:', error.code || error.name))
  return pool
}

export async function withTransaction(pool, action) {
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await action(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally {
    client.release(discard)
  }
}
