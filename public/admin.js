'use strict'

const byId = id => document.getElementById(id)
const rows = byId('rows')
const composer = byId('composer')
const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const statusNames = {
  queued: '等待投递', sending: '投递中', sent: '云端已受理', opened: '用户已打开',
  cancelled: '已取消', failed: '投递失败', uncertain: '受理待确认',
}
const messages = {
  admin_unauthorized: '管理员令牌无效，请重新输入。',
  forbidden_origin: '请求来源不匹配，请从服务的正式地址打开管理后台。',
  source_not_found: '来源预约已不存在，请刷新队列。',
  source_inactive: '原预约已离开待投递队列，请刷新后选择其他记录。',
  subscription_revoked: '目标账号已退订，无法发送调试通知。',
  invalid_content: '请输入 1 至 256 字的有效通知文案。',
  idempotency_conflict: '本次操作与已有请求冲突，请查看调试记录。',
  invalid_cursor: '此页已失效，请刷新队列。',
  invalid_month: '请选择有效的统计月份。',
}

let token = ''
let view = 'pending'
let cursor = ''
let loadSequence = 0
let draft
let sending = false
// Keep the action key when the response was lost, even if the operator closes and reopens the dialog.
const unconfirmed = new Map()

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function showMessage(id, text, error = false) {
  byId(id).textContent = text
  byId(id).classList.toggle('error', error)
}

function displayTime(value) {
  const date = new Date(value)
  return value && Number.isFinite(date.getTime()) ? formatter.format(date) : '—'
}

async function request(path, body) {
  const headers = { Authorization: 'Bearer ' + token }
  if (body) headers['Content-Type'] = 'application/json'
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    const fallback = response.status === 404 ? '管理接口未启用或记录已不存在。' : '请求失败，请重试（HTTP ' + response.status + '）。'
    throw Object.assign(new Error(messages[data.error] || fallback), { status: response.status })
  }
  return response.json()
}

function resetLogin(message = '') {
  token = ''
  ++loadSequence
  unconfirmed.clear()
  if (composer.open) composer.close()
  draft = null
  sending = false
  byId('content').value = ''
  byId('preview-content').textContent = ''
  for (const field of ['app', 'app-id', 'agent', 'account', 'source']) byId('target-' + field).textContent = ''
  rows.replaceChildren()
  byId('usage-rows').replaceChildren()
  byId('usage-data').hidden = true
  byId('notice').textContent = ''
  byId('login').hidden = false
  byId('dashboard').hidden = true
  byId('logout').hidden = true
  byId('enter').disabled = false
  byId('token').value = ''
  showMessage('login-result', message, Boolean(message))
  byId('token').focus()
}

function drawRow(item) {
  const tr = document.createElement('tr')
  const app = el('td')
  app.append(el('div', 'queue-app', item.appName), el('span', 'queue-sub queue-id', item.agentId),
    el('span', 'queue-sub', '账号 ' + item.accountMask))
  const message = el('td')
  message.append(el('div', 'queue-text', item.content), el('span', 'queue-sub queue-id', item.id))
  if (item.sourceId) message.append(el('span', 'queue-sub queue-id', '来源 ' + item.sourceId))
  const state = el('td')
  const status = Object.hasOwn(statusNames, item.status) ? item.status : ''
  state.append(el('span', 'status ' + status, statusNames[status] || '未知状态'),
    el('span', 'queue-sub', displayTime(item.sendAt)), el('span', 'queue-sub', '已尝试 ' + item.attempts + ' 次'))
  if (item.status === 'queued' && item.attempts > 0 && item.nextAt) {
    state.append(el('span', 'queue-sub', '下次重试 ' + displayTime(item.nextAt)))
  }
  tr.append(app, message, state)
  if (view === 'pending') {
    const action = el('td')
    const button = el('button', 'button small', '发起调试')
    button.type = 'button'
    button.addEventListener('click', () => openComposer(item))
    action.append(button)
    tr.append(action)
  }
  return tr
}

function drawUsage(data) {
  for (const key of ['created', 'developers', 'apps']) {
    byId('usage-' + key).textContent = data[key].toLocaleString('zh-CN')
  }
  const sourceLabels = { lingzhu: '灵珠插件', demo: '本地演示', console: '开发者控制台' }
  const items = data.topApps.map(item => {
    const tr = el('tr')
    const app = el('td')
    app.append(el('strong', '', item.appName), el('span', 'queue-sub queue-id', item.agentId))
    tr.append(app, el('td', '', sourceLabels[item.source]), el('td', 'mono', item.ownerSuffix),
      el('td', '', item.created.toLocaleString('zh-CN')))
    return tr
  })
  byId('usage-rows').replaceChildren(...items)
  byId('usage-table').hidden = !items.length
  byId('usage-data').hidden = false
  showMessage('queue-state', items.length ? '' : '这个月没有业务提醒记录。')
}

async function loadPage(append = false) {
  const sequence = ++loadSequence
  const isUsage = view === 'usage'
  byId('usage-panel').hidden = !isUsage
  byId('usage-data').hidden = true
  const params = new URLSearchParams(isUsage ? { month: byId('usage-month').value } : { view })
  if (append && cursor) params.set('cursor', cursor)
  if (!append) {
    cursor = ''
    rows.replaceChildren()
    byId('queue-table').hidden = true
    byId('pagination').hidden = true
    byId('updated').textContent = ''
  }
  byId('refresh').disabled = true
  byId('more').disabled = true
  showMessage('queue-state', '正在读取…')
  try {
    const data = await request((isUsage ? '/api/admin/usage?' : '/api/admin/queue?') + params)
    if (sequence !== loadSequence) return
    byId('dashboard').hidden = false
    byId('logout').hidden = false
    byId('login').hidden = true
    byId('updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN')
    if (isUsage) { drawUsage(data); return }
    byId('action-head').hidden = view !== 'pending'
    rows.append(...data.items.map(drawRow))
    const empty = rows.childElementCount === 0
    byId('queue-table').hidden = empty
    const emptyText = view === 'pending' ? '目前没有等待投递或投递中的预约。' : '还没有调试记录。'
    showMessage('queue-state', empty ? emptyText : '')
    cursor = data.nextCursor || ''
    byId('pagination').hidden = !cursor
  } catch (error) {
    if (sequence !== loadSequence) return
    const message = error.status ? error.message : '无法读取数据，请检查网络后重试。'
    if (error.status === 401 || !byId('login').hidden) resetLogin(message)
    else showMessage('queue-state', message, true)
  } finally {
    if (sequence === loadSequence) {
      byId('refresh').disabled = false
      byId('more').disabled = false
      byId('enter').disabled = false
    }
  }
}

function changeView(next, notice = '') {
  view = next
  for (const name of ['pending', 'debug', 'usage']) {
    byId(name).setAttribute('aria-pressed', String(name === view))
  }
  showMessage('notice', notice)
  return loadPage()
}

function renderComposer(preview, message = '') {
  byId('compose-form').hidden = preview
  byId('preview').hidden = !preview
  byId('composer-title').textContent = preview ? '预览调试通知' : '调试通知'
  byId('preview-content').textContent = draft.content
  byId('edit').hidden = unconfirmed.has(draft.sourceId)
  byId('send').textContent = unconfirmed.has(draft.sourceId) ? '用原请求重试' : '发送一次'
  byId('send').disabled = false
  byId('close').disabled = false
  showMessage('send-result', message)
}

function openComposer(item) {
  draft = unconfirmed.get(item.id) || {
    sourceId: item.id, requestId: crypto.randomUUID(), content: '这是一条信风推送调试通知。',
  }
  byId('target-app').textContent = item.appName
  byId('target-app-id').textContent = item.appId
  byId('target-agent').textContent = item.agentId
  byId('target-account').textContent = item.accountMask
  byId('target-source').textContent = item.id
  byId('content').value = draft.content
  const retry = unconfirmed.has(item.id)
  renderComposer(retry, retry ? '上次提交的结果待确认。可用原请求重试，并在调试记录中核对状态。' : '')
  composer.showModal()
  byId(retry ? 'send' : 'content').focus()
}

byId('login').addEventListener('submit', event => {
  event.preventDefault()
  token = byId('token').value.trim()
  byId('token').value = ''
  if (!token) return resetLogin('请输入管理员令牌。')
  byId('enter').disabled = true
  showMessage('login-result', '正在验证…')
  void changeView('pending')
})
byId('logout').addEventListener('click', () => resetLogin())
byId('pending').addEventListener('click', () => changeView('pending'))
byId('usage-month').value = new Date().toISOString().slice(0, 7)
byId('usage-month').addEventListener('change', () => { if (byId('usage-month').validity.valid) void loadPage() })
byId('usage').addEventListener('click', () => changeView('usage'))
byId('debug').addEventListener('click', () => changeView('debug'))
byId('refresh').addEventListener('click', () => loadPage())
byId('more').addEventListener('click', () => loadPage(true))
byId('close').addEventListener('click', () => composer.close())
composer.addEventListener('cancel', event => { if (sending) event.preventDefault() })
byId('edit').addEventListener('click', () => {
  renderComposer(false)
  byId('content').focus()
})
byId('compose-form').addEventListener('submit', event => {
  event.preventDefault()
  const content = byId('content').value.trim()
  if (!content || [...content].length > 256) {
    showMessage('send-result', messages.invalid_content, true)
    return
  }
  draft.content = content
  renderComposer(true)
  byId('send').focus()
})

byId('send').addEventListener('click', async () => {
  if (sending || !draft) return
  const action = draft
  sending = true
  byId('send').disabled = true
  byId('edit').hidden = true
  byId('close').disabled = true
  showMessage('send-result', '正在提交…')
  try {
    const path = '/api/admin/queue/' + encodeURIComponent(action.sourceId) + '/debug'
    const result = await request(path, { requestId: action.requestId, content: action.content })
    if (draft !== action) return
    if (typeof result.id !== 'string' || !result.id) throw new Error('missing_receipt')
    unconfirmed.delete(action.sourceId)
    composer.close()
    draft = null
    sending = false
    await changeView('debug', '调试通知已记录，可刷新查看投递结果。')
  } catch (error) {
    if (draft !== action) return
    if (error.status === 401) return resetLogin(error.message)
    if (!error.status || error.status >= 500 || error.status === 408) {
      unconfirmed.set(action.sourceId, action)
      renderComposer(true)
      showMessage('send-result', '暂未取得提交结果。可用原请求重试，或关闭后查看调试记录。', true)
    } else {
      unconfirmed.delete(action.sourceId)
      renderComposer(true)
      showMessage('send-result', error.message, true)
    }
  } finally {
    if (draft === action) sending = false
  }
})

window.addEventListener('pagehide', () => resetLogin())
