import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { credentialVault } from './provider.mjs'
import { createTestDatabase } from './test-support/postgres.mjs'

const run = promisify(execFile)
const importer = fileURLToPath(new URL('./scripts/import-sqlite.mjs', import.meta.url))

test('offline import preserves v0.1 credentials and pending work, and rolls back a failed import', async t => {
  const { db, databaseUrl } = await createTestDatabase(t)
  const directory = await mkdtemp(join(tmpdir(), 'tradewind-import-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'notify.sqlite')
  const source = new DatabaseSync(file)
  const key = randomBytes(32)
  const vault = credentialVault(key)
  const sk = vault.seal('test-rokid-sk')
  try {
    source.exec(`
      CREATE TABLE vault_check (id INTEGER PRIMARY KEY, sample TEXT);
      CREATE TABLE users (id,subject,name);
      CREATE TABLE sessions (digest,owner_id,expires);
      CREATE TABLE oauth_states (digest,browser_digest,expires);
      CREATE TABLE apps (id,owner_id,name,agent_id,sk_cipher,route,content);
      CREATE TABLE notify_subscriptions (id,app_id,account_id,token_hash);
      CREATE TABLE notify_reminders (id,app_id,subscription_id,request_id,requested_at,content,route,
        created_at,send_at,next_at,status,attempts,open_code,unknown_delivery,lease,lease_until,stop_retry);
      CREATE TABLE notify_quota (owner_id,month,used);
      CREATE TABLE notify_limits (key,expires_at,hits);
      INSERT INTO users VALUES ('user','wechat:wx:owner','历史开发者');
      INSERT INTO sessions VALUES ('session-hash','user',1900000000);
      INSERT INTO notify_subscriptions VALUES ('sub','app','device','token-hash');
      INSERT INTO notify_reminders VALUES ('reminder','app','sub','request-id','','提醒文案','pages/detail',
        1700000000000,1900000000000,1900000000000,'queued',0,'receipt',0,NULL,NULL,0);
      INSERT INTO notify_quota VALUES ('user','2026-11',13);
      INSERT INTO notify_limits VALUES ('limit-key',1900000000000,2);
    `)
    source.prepare('INSERT INTO vault_check VALUES(1,?)').run(vault.seal('aiui-notify'))
    source.prepare("INSERT INTO apps VALUES ('app','user','旧应用','agent',?,'pages/settings','旧模板')").run(sk)
  } finally {
    source.close()
  }
  function importWith(credentialKey) {
    return run(process.execPath, [importer, file], {
      env: { ...process.env, DATABASE_URL: databaseUrl, CREDENTIAL_KEY: credentialKey.toString('base64') },
    })
  }
  await assert.rejects(importWith(randomBytes(32)), /matching CREDENTIAL_KEY/)
  assert.equal((await db.query("SELECT to_regclass('users') AS table_name")).rows[0].table_name, null)

  // Force the last table to reject an insert after the other rows have been copied.
  await db.query('CREATE TABLE notify_limits (key TEXT PRIMARY KEY,expires_at BIGINT,hits INTEGER CHECK(hits < 2))')
  await assert.rejects(importWith(key), /notify_limits_hits_check/)
  assert.equal((await db.query("SELECT to_regclass('users') AS table_name")).rows[0].table_name, null)
  await db.query('DROP TABLE notify_limits')
  await importWith(key)
  await assert.rejects(importWith(key), /empty PostgreSQL destination/)
  const { rows: [app] } = await db.query(`SELECT u.subject,a.agent_id,a.sk_cipher FROM users u
    JOIN apps a ON a.owner_id=u.id JOIN sessions s ON s.owner_id=u.id WHERE s.digest='session-hash'`)
  assert.equal(app.subject, 'wechat:wx:owner')
  assert.equal(app.agent_id, 'agent')
  assert.equal(app.sk_cipher, sk)
  assert.equal(vault.open(app.sk_cipher), 'test-rokid-sk')
  const reminders = await db.query(`SELECT r.id,r.subscription_id,s.token_hash,r.request_id,r.content,
    r.route,r.parameters,r.status,r.send_at::text,r.open_code FROM notify_reminders r
    JOIN notify_subscriptions s ON s.id=r.subscription_id`)
  assert.deepEqual(reminders.rows, [{
    id: 'reminder', subscription_id: 'sub', token_hash: 'token-hash', request_id: 'request-id',
    content: '提醒文案', route: 'pages/detail', parameters: '{}', status: 'queued',
    send_at: '1900000000000', open_code: 'receipt',
  }])
  assert.deepEqual((await db.query('SELECT * FROM notify_quota')).rows, [{ owner_id: 'user', month: '2026-11', used: 13 }])
  assert.equal((await db.query('SELECT hits FROM notify_limits')).rows[0].hits, 2)
})
