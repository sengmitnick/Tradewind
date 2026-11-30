// Offline upgrade of a stopped v0.1/v0.2 live database. This script is excluded from the Web image.
import { DatabaseSync } from 'node:sqlite'
import { createPool, withTransaction } from '../database.mjs'
import { initializeStore } from '../server.mjs'
import { credentialVault } from '../provider.mjs'

const tables = {
  users: 'id subject name',
  sessions: 'digest owner_id expires',
  oauth_states: 'digest browser_digest expires',
  apps: 'id owner_id name agent_id sk_cipher',
  notify_subscriptions: 'id app_id account_id token_hash',
  notify_reminders: 'id app_id subscription_id request_id requested_at content route parameters created_at send_at next_at status attempts open_code unknown_delivery lease lease_until stop_retry',
  notify_quota: 'owner_id month used',
  notify_limits: 'key expires_at hits',
}

async function importSnapshot(client, source) {
  await client.query('LOCK TABLE ' + Object.keys(tables).join(',') + ' IN ACCESS EXCLUSIVE MODE')
  for (const [table, fields] of Object.entries(tables)) {
    if ((await client.query('SELECT 1 FROM ' + table + ' LIMIT 1')).rowCount) {
      throw Error('Import requires an empty PostgreSQL destination')
    }
    const columns = fields.split(' ')
    // v0.1 reminders predate per-notification page parameters.
    const hasParameters = table !== 'notify_reminders' ||
      source.prepare('PRAGMA table_info(notify_reminders)').all().some(column => column.name === 'parameters')
    const select = columns.map(c => c === 'parameters' && !hasParameters ? "'{}' AS parameters" : c)
    const insert = 'INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' +
      columns.map((_, i) => '$' + (i + 1)).join(',') + ')'
    for (const row of source.prepare('SELECT ' + select.join(',') + ' FROM ' + table + ' ORDER BY rowid').iterate()) {
      await client.query(insert, columns.map(c => row[c]))
    }
  }
}

async function main() {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/import-sqlite.mjs /path/to/notify.sqlite')
  const vault = credentialVault(Buffer.from(process.env.CREDENTIAL_KEY || '', 'base64'))
  const pool = createPool(process.env.DATABASE_URL)
  const source = new DatabaseSync(process.argv[2], { readOnly: true })
  try {
    source.exec('BEGIN')
    try {
      const sample = source.prepare('SELECT sample FROM vault_check WHERE id=1').get()?.sample
      if (vault.open(sample) !== 'aiui-notify') throw Error()
    } catch { throw Error('Source must be a live Tradewind database matching CREDENTIAL_KEY') }
    await withTransaction(pool, async client => {
      await initializeStore(client, false, vault)
      await importSnapshot(client, source)
    })
    console.log('Tradewind import completed.')
  } finally {
    source.close()
    await pool.end()
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
