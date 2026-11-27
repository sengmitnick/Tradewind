// Copy into the AIUI project's lib directory. Pass the current Rokid profile and
// a persistent getItem/setItem/removeItem adapter (see README).
export function createNotifyClient({ origin, appId, storage, getProfile, fetchImpl = fetch }) {
  const endpoint = origin.replace(/\/$/, '') + '/v1/apps/' + encodeURIComponent(appId)
  async function profile() {
    const raw = await getProfile()
    const value = raw?.data || raw
    if (!value?.accountId) throw new Error(value?.notification || 'rokid_account_required')
    return value
  }
  function key(accountId, kind) {
    return ['aiui-notify', endpoint, accountId, kind].map(encodeURIComponent).join('/')
  }
  async function post(path, payload, token) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    const response = await fetchImpl(endpoint + '/' + path, {
      method: 'POST', headers, body: JSON.stringify(payload),
    })
    const result = await response.json()
    if (!response.ok) {
      throw Object.assign(new Error(result.error || 'notify_request_failed'), { status: response.status })
    }
    return result
  }
  async function authorized(path, input = {}) {
    const { accountId } = await profile()
    const tokenKey = key(accountId, 'token')
    const token = storage.getItem(tokenKey)
    if (!token) throw new Error('subscription_required')
    const result = await post(path, input, token)
    return { result, tokenKey, token }
  }
  return {
    async subscribe() {
      const { accountId, code, notification } = await profile()
      if (notification || !code) throw new Error(notification || 'rokid_authorization_required')
      const result = await post('subscriptions', { accountId, code, consent: true })
      storage.setItem(key(accountId, 'challenge'), result.challengeId)
      return result
    },
    async confirm({ challengeId, confirmationCode }) {
      const { accountId } = await profile()
      const challengeKey = key(accountId, 'challenge')
      if (!challengeId || storage.getItem(challengeKey) !== challengeId) throw new Error('no_pending_consent')
      const result = await post('confirm', { challengeId, confirmationCode })
      storage.setItem(key(accountId, 'token'), result.subscriptionToken)
      storage.removeItem(challengeKey)
      return { subscribed: true }
    },
    async remind({ requestId, sendAt }) {
      return (await authorized('reminders', { requestId, sendAt })).result
    },
    async cancel(id) {
      return (await authorized('reminders/' + encodeURIComponent(id) + '/cancel')).result
    },
    async opened(id, openCode) {
      return (await authorized('reminders/' + encodeURIComponent(id) + '/opened', { openCode })).result
    },
    async unsubscribe() {
      const { result, tokenKey, token } = await authorized('unsubscribe')
      if (storage.getItem(tokenKey) === token) storage.removeItem(tokenKey)
      return result
    },
  }
}
