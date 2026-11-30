import { randomUUID } from 'node:crypto'
import pg from 'pg'

export async function createTestDatabase(t) {
  if (!process.env.TEST_DATABASE_URL) throw Error('Set TEST_DATABASE_URL to a PostgreSQL test database with permission to create schemas')
  const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 })
  const schema = 'test_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.TEST_DATABASE_URL)
  const options = url.searchParams.get('options') || ''
  url.searchParams.set('options', (options + ' -csearch_path=' + schema).trim())
  const databaseUrl = url.toString()
  const db = new pg.Pool({ connectionString: databaseUrl })

  t.after(async () => {
    try {
      await db.end()
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
    } finally {
      await admin.end()
    }
  })
  await admin.query('CREATE SCHEMA ' + schema)
  return { db, databaseUrl }
}
