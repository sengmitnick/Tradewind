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
    const url = endpoint + '/' + path
    const options = { method: 'POST', headers, body: JSON.stringify(payload) }
    const creating = path === 'reminders'
    for (let attempt = 0; ; attempt++) {
      const controller = creating ? new AbortController() : null
      const timeout = controller && setTimeout(() => controller.abort(), 10000)
      try {
        const response = await fetchImpl(url, controller ? { ...options, signal: controller.signal } : options)
        if (!response.ok) {
          const data = await response.json().catch(() => null)
          const error = new Error(data?.error || 'notify_request_failed')
          error.status = response.status
          error.retryAfter = response.headers?.get('Retry-After')
          throw error
        }
        const result = await response.json()
        if (creating && !result?.id) throw new Error('reminder_response_incomplete')
        return result
      } catch (cause) {
        if (!creating) throw cause
        const transient = !cause?.status || [408, 502, 503, 504].includes(cause.status)
        if (attempt > 0 || !transient || cause?.retryAfter) {
          const error = new Error(cause?.message || 'notify_request_failed')
          Object.assign(error, { requestId: payload.requestId, status: cause?.status, retryAfter: cause?.retryAfter })
          throw error
        }
      } finally {
        if (controller) clearTimeout(timeout)
      }
      // Keep the same account, token, request key and serialized payload on replay.
      await new Promise(resolve => setTimeout(resolve, 300))
    }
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
      if (typeof result.subscriptionToken !== 'string' || !result.subscriptionToken) {
        throw new Error('subscription_token_missing')
      }
      storage.setItem(key(accountId, 'token'), result.subscriptionToken)
      return { subscribed: true }
    },
    // Supply a persisted key to resume a business action across calls or restarts.
    async remind({ content, route, parameters, sendAt, requestId = crypto.randomUUID() }) {
      return (await authorized('reminders', { content, route, parameters, sendAt, requestId })).result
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
