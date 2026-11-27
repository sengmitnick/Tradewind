import { createNotifyClient } from '/sdk/notify.js'

const byId = (id) => document.getElementById(id)
const statuses = { queued: '等待发送', sending: '正在发送', sent: '模拟服务已受理', opened: '已打开', cancelled: '已取消', failed: '发送失败', uncertain: '投递结果未知' }
const errors = {
  subscription_required: '请先订阅通知。',
  invalid_subscription: '当前订阅已失效，请重新订阅。',
  notification_unavailable: '模拟通知发送失败，请再试一次。',
  monthly_quota_exceeded: '本月通知额度已用完。',
  rate_limited: '操作过于频繁，请稍后再试。',
  demo_session_required: '演示会话已结束，请返回控制台登录。',
  cannot_cancel: '这条提醒已经开始发送，无法取消。',
  invalid_open_code: '打开凭证已失效，请重新试送。',
  invalid_input: '请检查必填字段、页面路径和参数。',
  invalid_route: '请填写以 pages/ 开头的应用内页面路径。',
  invalid_content: '通知文案应包含 1 至 256 个字符。',
  invalid_parameters: '页面参数须为最多 2 KiB 的 JSON 对象，请使用业务字段。',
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
  const { subscribed } = state()
  byId('consent-state').textContent = subscribed ? '这个模拟账号已订阅，可创建提醒。' : '订阅后，可为当前模拟账号创建提醒。'
  byId('subscribe-action').hidden = Boolean(subscribed)
  byId('unsubscribe-action').hidden = !subscribed
  byId('composer').hidden = !subscribed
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
  const { subscribed } = state()
  for (const message of inbox) {
    const { reminderId, openCode } = message.params || {}
    if (!message.route) {
      list.append(row(message.content, '纯文本提醒'))
    } else if (reminderId) {
      const opened = records.some((record) => record.id === reminderId && record.status === 'opened')
      const open = subscribed && !opened ? async () => {
        await client.opened(reminderId, openCode)
        say('已模拟打开 ' + message.route + '，并记录回执。')
      } : null
      const { reminderId: _id, openCode: _code, ...parameters } = message.params
      const target = '应用页面 · ' + message.route + (opened ? ' · 已打开' : '')
      const detail = Object.keys(parameters).length ? target + ' · ' + JSON.stringify(parameters) : target
      list.append(row(message.content, detail, '模拟打开', open))
    }
  }
  if (!list.childElementCount) list.append(element('p', '暂无业务提醒。', 'empty'))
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
    if (['invalid_subscription', 'subscription_required'].includes(error.message)) {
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

function validRoute(value) {
  return /^pages\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(value) && value.length <= 180
}

byId('subscribe').addEventListener('click', () => act(async () => {
  await client.subscribe()
  saveState({ subscribed: true })
  say('订阅成功，可创建第一条业务提醒。')
}))
byId('unsubscribe').addEventListener('click', () => act(async () => {
  await client.unsubscribe()
  saveState({})
  say('已退订，尚未发送的提醒将取消。')
}))
byId('refresh').addEventListener('click', () => act(async () => { say('已刷新模拟收件箱。') }))
byId('reminder-form').addEventListener('submit', event => {
  event.preventDefault()
  const route = byId('reminder-route').value.trim()
  const content = byId('content').value.trim()
  if (route && !validRoute(route)) return say(errors.invalid_route)
  if (!content || content.length > 256) return say(errors.invalid_content)
  const reminder = { requestId: crypto.randomUUID(), content }
  if (route) reminder.route = route
  const raw = byId('parameters').value.trim()
  if (raw) {
    try {
      const parameters = JSON.parse(raw)
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return say(errors.invalid_parameters)
      if (Object.keys(parameters).length) {
        if (!route) return say('请填写接收页面参数的跳转页面。')
        reminder.parameters = parameters
      }
    } catch {
      return say('页面参数的 JSON 格式有误。')
    }
  }
  if (event.submitter?.id === 'schedule') {
    const time = new Date(byId('when').value)
    if (!Number.isFinite(time.getTime()) || time.getTime() <= Date.now()) return say('请选择将来的发送时间。')
    reminder.sendAt = time.toISOString()
  }
  return act(async () => {
    await client.remind(reminder)
    say(reminder.sendAt ? '已安排定时提醒。' : '已创建即时提醒，发送后会出现在收件箱。')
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
