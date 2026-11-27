import { createNotifyClient } from '/sdk/notify.js'

const byId = (id) => document.getElementById(id)
const statuses = { queued: '等待发送', sending: '正在发送', sent: '模拟服务已受理', opened: '已打开', cancelled: '已取消', failed: '发送失败', uncertain: '投递结果未知' }
const errors = {
  subscription_required: '请先订阅并打开确认通知。',
  no_pending_consent: '当前标签页没有对应的订阅请求，请重新订阅。',
  invalid_subscription: '当前订阅已失效，请重新订阅。',
  invalid_challenge: '确认通知已失效，请重新订阅。',
  notification_unavailable: '模拟通知发送失败，请再试一次。',
  monthly_quota_exceeded: '本月通知额度已用完。',
  rate_limited: '操作过于频繁，请稍后再试。',
  demo_session_required: '演示会话已结束，请返回控制台登录。',
  cannot_cancel: '这条提醒已经开始发送，无法取消。',
  invalid_open_code: '打开凭证已失效，请重新试送。',
}
let app
let client
let busy = false
let refreshing = false
let version = 0

function uiKey() { return 'notify-demo-state/' + app.id }
function state() {
  try { return JSON.parse(sessionStorage.getItem(uiKey())) || {} } catch { return {} }
}
function saveState(next) { sessionStorage.setItem(uiKey(), JSON.stringify(next)) }
function say(text) { byId('feedback').textContent = text }

async function api(path, method = 'GET') {
  const response = await fetch(path, { method, cache: 'no-store' })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || 'request_failed')
  return result
}

function mock(appId, resource) {
  return api('/demo/apps/' + encodeURIComponent(appId) + '/' + resource, 'POST')
}

function renderControls() {
  const { subscribed, pending } = state()
  byId('consent-state').textContent = subscribed ? '这个模拟账号已订阅。'
    : pending ? '请在下方模拟收件箱打开确认通知，完成订阅。' : '订阅后，可为当前模拟账号创建提醒。'
  byId('subscribe-action').hidden = Boolean(subscribed)
  byId('subscribe').textContent = pending ? '重新获取确认通知' : '同意订阅并接收确认通知'
  byId('unsubscribe-action').hidden = !subscribed
  byId('composer').hidden = !subscribed
  byId('template').textContent = '通知文案 · ' + app.content
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function row(title, detail, actionLabel, callback) {
  const item = element('div', undefined, 'app-row')
  const description = element('div', undefined, 'app-info')
  description.append(element('h3', title), element('p', detail, 'note'))
  item.append(description)
  if (callback) {
    const button = element('button', actionLabel, 'button small')
    button.type = 'button'
    button.addEventListener('click', () => act(callback))
    item.append(button)
  }
  return item
}

function renderRecords(records) {
  const list = byId('history')
  list.replaceChildren()
  if (!records.length) list.append(element('p', '尚未创建提醒。', 'empty'))
  const { subscribed } = state()
  for (const record of records) {
    const cancel = record.status === 'queued' && subscribed ? async () => {
      await client.cancel(record.id)
      say('已取消这条提醒。')
    } : null
    list.append(row(statuses[record.status] || '等待更新', '计划发送 · ' +
      new Date(record.sendAt).toLocaleString('zh-CN'), '取消提醒', cancel))
  }
}

function renderInbox(inbox, records) {
  const list = byId('messages')
  list.replaceChildren()
  const { pending, subscribed } = state()
  for (const message of inbox) {
    const { challengeId, confirmationCode, reminderId, openCode } = message.params || {}
    if (challengeId && pending === challengeId) {
      list.append(row(message.content, '订阅确认 · ' + app.name, '打开并确认订阅', async () => {
        await client.confirm({ challengeId, confirmationCode })
        saveState({ subscribed: true })
        say('已在模拟眼镜中确认订阅。')
      }))
    } else if (reminderId) {
      const opened = records.some((record) => record.id === reminderId && record.status === 'opened')
      const open = subscribed && !opened ? async () => {
        await client.opened(reminderId, openCode)
        say('已模拟打开 ' + message.route + '，并记录回执。')
      } : null
      list.append(row(message.content, '应用页面 · ' + message.route + (opened ? ' · 已打开' : ''),
        '模拟打开', open))
    }
  }
  if (!list.childElementCount) list.append(element('p', '暂无待确认通知或提醒。', 'empty'))
}

async function refresh() {
  const generation = ++version
  const id = app.id
  const [dashboard, inbox] = await Promise.all([api('/api/console'), mock(id, 'inbox')])
  if (generation !== version || app.id !== id) return
  const updated = dashboard.apps.find((item) => item.id === id)
  if (!dashboard.user || !updated) throw new Error('demo_session_required')
  app = updated
  const records = dashboard.deliveries.filter((item) => item.appId === id)
  renderControls()
  renderInbox(inbox, records)
  renderRecords(records)
}

function lock(locked) {
  byId('app').disabled = locked
  for (const button of document.querySelectorAll('#workspace button')) button.disabled = locked
}

async function act(operation) {
  if (busy || !app) return
  busy = true
  version++
  lock(true)
  try {
    await operation()
    await refresh()
  } catch (error) {
    if (['invalid_challenge', 'invalid_subscription', 'subscription_required', 'no_pending_consent'].includes(error.message)) {
      saveState({})
      renderControls()
      try { await refresh() } catch { /* Show the original action error. */ }
    }
    say(errors[error.message] || '操作未完成，请刷新重试。')
  } finally {
    busy = false
    lock(false)
  }
}

function choose(all) {
  app = all.find((item) => item.id === byId('app').value)
  const id = app.id
  client = createNotifyClient({
    origin: location.origin, appId: id, storage: sessionStorage,
    getProfile: () => mock(id, 'profile'),
  })
  byId('messages').replaceChildren()
  byId('history').replaceChildren()
  say('')
  renderControls()
  return act(async () => {})
}

byId('subscribe').addEventListener('click', () => act(async () => {
  const { challengeId } = await client.subscribe()
  saveState({ pending: challengeId })
  say('确认通知已进入模拟收件箱。')
}))
byId('unsubscribe').addEventListener('click', () => act(async () => {
  await client.unsubscribe()
  saveState({})
  say('已退订，尚未发送的提醒将取消。')
}))
byId('refresh').addEventListener('click', () => act(async () => { say('已刷新模拟收件箱。') }))
byId('now').addEventListener('click', () => act(async () => {
  await client.remind({ requestId: crypto.randomUUID() })
  say('已创建即时提醒，发送后会出现在收件箱。')
}))
byId('schedule-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const time = new Date(byId('when').value)
  if (!Number.isFinite(time.getTime()) || time.getTime() <= Date.now()) {
    say('请选择将来的发送时间。')
    return
  }
  return act(async () => {
    await client.remind({ requestId: crypto.randomUUID(), sendAt: time.toISOString() })
    say('已安排定时提醒。')
  })
})

async function start() {
  const data = await api('/api/console')
  if (!data.demo || !data.user || !data.apps.length) {
    byId('gate').textContent = !data.user ? '请返回开发者控制台，登录本地演示账号。'
      : '请先到开发者控制台创建一个演示应用。'
    return
  }
  const params = new URLSearchParams(location.search)
  const selected = params.get('app') || params.get('appId')
  const select = byId('app')
  for (const item of data.apps) {
    const option = element('option', item.name)
    option.value = item.id
    select.append(option)
  }
  if (data.apps.some((item) => item.id === selected)) select.value = selected
  select.addEventListener('change', () => choose(data.apps))
  byId('gate').hidden = true
  byId('workspace').hidden = false
  await choose(data.apps)
  window.setInterval(async () => {
    if (document.hidden || busy || refreshing) return
    refreshing = true
    try { await refresh() } catch { /* Manual refresh also shows connection errors. */ }
    finally { refreshing = false }
  }, 3000)
}

start().catch(() => { byId('gate').textContent = '无法读取演示应用，请返回控制台后重试。' })
