import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export function credentialVault(key) {
  if (key.length !== 32) throw new Error('CREDENTIAL_KEY must contain 32 base64-encoded bytes')
  return {
    seal(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return [iv, cipher.getAuthTag(), data].map(b => b.toString('base64url')).join('.')
    },
    open(value) {
      const [iv, tag, data] = value.split('.').map(s => Buffer.from(s, 'base64url'))
      const cipher = createDecipheriv('aes-256-gcm', key, iv)
      cipher.setAuthTag(tag)
      return Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8')
    },
  }
}

function upstreamError(retryable, deliveryUnknown = false) {
  return Object.assign(new Error('Rokid request failed'), { status: 502, code: 'rokid_unavailable', retryable, deliveryUnknown })
}

export function rokidProvider(open, fetchImpl = fetch) {
  async function post(path, payload, headers = {}) {
    let response
    try {
      response = await fetchImpl('https://rcs.rokid.com' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(8000),
      })
    } catch { throw upstreamError(true, true) }
    if (!response.ok) throw upstreamError([408, 429].includes(response.status) || response.status >= 500, response.status >= 500)
    let result
    try { result = await response.json() } catch { throw upstreamError(true, true) }
    if (typeof result?.code !== 'number') throw upstreamError(true, true)
    if (result.code !== 1) throw upstreamError(false)
    return result.data
  }
  return {
    async verify(app, accountId, code) {
      const data = await post('/metis/openApi/v1/checkAccountCode', {
        accountId, code, developerSk: open(app.sk_cipher),
      })
      return data?.checkResult === true
    },
    async send(app, accountId, messageId, content, route, params) {
      const message = { agent_id: app.agent_id, content }
      if (route) message.tool = { name: route, parameters: { type: 'object', properties: params } }
      const data = await post('/metis/callback/message', {
        message_id: messageId, account_id: accountId, message,
      }, { Authorization: 'Bearer ' + open(app.sk_cipher) })
      if (typeof data?.success !== 'boolean') throw upstreamError(true, true)
      if (!data.success) throw upstreamError(false)
    },
  }
}
