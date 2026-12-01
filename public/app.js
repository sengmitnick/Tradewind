'use strict'

const mast = document.querySelector('#mast')
const main = document.querySelector('#main')
const feedback = document.querySelector('#feedback')
const nfmt = new Intl.NumberFormat('zh-CN')
const dtfmt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
let model
let toastTimer
let loadNumber = 0

function el(tag, className = '', ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children.filter(child => child !== undefined && child !== null))
  return node
}

function link(label, href, className = '') {
  const anchor = el('a', className, label)
  anchor.href = href
  return anchor
}

function btn(label, action, className = 'button') {
  const button = el('button', className, label)
  button.type = 'button'
  button.addEventListener('click', action)
  return button
}

function signal(className) {
  const mark = el('span', className, ...Array.from({ length: 5 }, () => el('i')))
  mark.setAttribute('aria-hidden', 'true')
  return mark
}

function toast(message) {
  clearTimeout(toastTimer)
  feedback.textContent = message
  toastTimer = setTimeout(() => { feedback.textContent = '' }, 4500)
}

async function request(path, payload) {
  const options = payload === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
  const response = await fetch(path, options)
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.error || '请求失败，请重试（HTTP ' + response.status + '）')
  }
  return response.json()
}

async function load() {
  const current = ++loadNumber
  try {
    const data = await request('/api/console')
    if (current !== loadNumber) return
    model = data
    render()
  } catch (error) {
    if (current !== loadNumber) return
    main.replaceChildren(el('section', 'wrap workspace',
      el('h1', '', '暂时无法连接平台'), el('p', 'note', error.message),
      el('div', 'actions', btn('重新连接', load))))
  } finally {
    main.setAttribute('aria-busy', 'false')
  }
}

async function loginAction(button, path) {
  button.disabled = true
  try {
    await request(path, {})
    history.replaceState(null, '', location.pathname)
    await load()
  } catch (error) {
    toast(error.message)
  } finally {
    button.disabled = false
  }
}

function renderNav(path) {
  const brand = link('', '#', 'brand')
  brand.setAttribute('aria-label', '信风推送首页')
  brand.append(signal('mark'), '信风推送', el('span', 'brand-type', 'AIUI Notify'))
  const nav = el('nav', 'nav')
  nav.setAttribute('aria-label', '导航')
  if (model.user) nav.append(link('控制台', '#'))
  nav.append(link('接入文档', '#guide'), link('定价', '#plan'))
  if (model.adminEnabled) nav.append(link('队列管理', '/admin'))
  nav.querySelectorAll('a').forEach(anchor => {
    if (anchor.getAttribute('href') === '#' + path) anchor.setAttribute('aria-current', 'page')
  })
  if (model.user) {
    nav.append(btn('退出登录', event => loginAction(event.currentTarget, '/auth/logout'), 'subtle'))
  }
  mast.replaceChildren(el('div', 'bar', brand, nav))
}

function plan() {
  return el('section', 'panel plan',
    el('div', 'plan-title', el('p', 'eyebrow', '免费版'), el('div', 'price',
      el('strong', '', '¥0'), el('span', 'muted', '/ 月'))),
    el('div', 'plan-details',
      el('p', '', el('strong', 'stat', nfmt.format(model.usage.limit)), '条通知 / 月'),
      el('p', '', el('strong', 'stat', String(model.maxApps ?? 3)), '个应用 / 开发者'),
      el('p', 'note', '所有应用共用额度，按 UTC 自然月重置。每次新建业务提醒计 1 条。订阅免费，使用相同 requestId 重发同一请求只计一次，平台投递重试不另计。额度用完后暂停新增，无自动扣费。')))
}

function home() {
  const actions = el('div', 'actions')
  if (model.wechatReady !== false && !model.demo) {
    actions.append(link('微信扫码登录', '/auth/wechat', 'button primary'))
  }
  if (model.pluginReady) {
    actions.append(link('灵珠插件配置', '/plugins/lingzhu/ai_plugin.json', 'button'),
      link('OpenAPI 定义', '/plugins/lingzhu/openapi.yaml', 'button'))
  }
  if (model.demo) actions.append(btn('进入本地演示', event => loginAction(event.currentTarget, '/auth/demo'), 'button primary'))
  const intro = el('div', '', el('p', 'eyebrow', 'AIUI Notify / 开发者平台'),
    el('h1', '', '给眼镜应用', el('br'), '接上通知'),
    el('p', 'lead', '用一个 POST 向 Rokid 眼镜发送文字提醒。支持定时投递，也可以指定用户点击后打开的应用页面。'), actions)
  if (model.pluginReady) intro.append(el('p', 'note', '在灵珠创建插件时，将这两份文件分别粘贴到 JSON 和 YAML 编辑框。'))
  const preview = el('div', 'visual', el('span', 'hud-label', 'ROKID GLASSES'),
    el('div', 'hud',
      el('div', 'hud-top', el('span', '', '练习提醒'), signal('signal')),
      el('p', 'hud-title', '继续上次的练习'),
      el('p', 'hud-detail', '点开通知，返回练习页面')),
    el('span', 'hud-caption', '眼镜通知示例'))
  return el('div', 'wrap home', el('section', 'hero', intro, preview), el('div', 'section', plan()))
}

const statusNames = {
  queued: '等待投递', sending: '投递中', uncertain: '受理待确认', sent: '云端已接受', opened: '用户已打开', failed: '失败', cancelled: '已取消',
}

function logs(rows) {
  if (!rows.length) return el('p', 'empty', '暂无提醒记录。接入应用并创建提醒后，可以在这里查看投递状态。')
  const header = el('tr', '', ...['应用', '计划投递时间（本地）', '状态', '投递次数', '提醒 ID'].map(text => el('th', '', text)))
  const body = el('tbody')
  for (const row of rows) {
    const known = Object.hasOwn(statusNames, row.status)
    const when = new Date(row.sendAt)
    body.append(el('tr', '', el('td', '', row.appName),
      el('td', '', Number.isNaN(when.getTime()) ? '—' : dtfmt.format(when)),
      el('td', '', el('span', 'status ' + (known ? row.status : ''), statusNames[row.status] || '未知')),
      el('td', '', String(row.attempts)), el('td', 'mono', row.id)))
  }
  return el('div', 'tablewrap records', el('table', '', el('thead', '', header), body))
}

function refreshButton() {
  return btn('刷新', async event => {
    event.currentTarget.disabled = true
    await load()
  }, 'button small')
}

function detailUrl(id) {
  return '#apps/' + encodeURIComponent(id)
}

function appList() {
  const atLimit = model.apps.length >= (model.maxApps ?? 3)
  const head = el('div', 'section-heading', el('h2', '', '我的应用'))
  if (!atLimit) head.append(link('新建应用', '#new', 'button primary small'))
  else head.append(el('span', 'note', '已达到应用数量上限'))
  const list = el('div', 'list')
  for (const app of model.apps) {
    list.append(el('div', 'app-row',
      el('div', 'app-info', el('h3', '', link(app.name, detailUrl(app.id))), el('p', 'mono muted', app.id)),
      link('配置与接入', detailUrl(app.id), 'button small')))
  }
  if (!model.apps.length) list.append(el('p', 'empty', '还没有应用。用已发布的 Rokid 智能体 ID 创建第一个应用。'))
  return el('section', 'panel', head, list)
}

function metric(label, value, hint, progress) {
  const panel = el('div', 'panel metric', el('span', 'meta', label), el('strong', 'stat', value), el('p', 'note', hint))
  if (progress) panel.append(progress)
  return panel
}

function dashboard() {
  const { used, limit, month } = model.usage
  const progress = el('progress')
  progress.setAttribute('aria-label', '本月额度已用比例')
  progress.value = used
  progress.max = limit
  const totals = el('div', 'kpis', metric('本月已用通知', nfmt.format(used) + ' / ' + nfmt.format(limit),
    (month || '') + ' · UTC 自然月', progress),
    metric('已接入应用', model.apps.length + ' / ' + (model.maxApps ?? 3), '同一开发者下的应用共享通知额度'))
  const subtitle = model.demo ? '当前为本地模拟环境，通知会进入模拟收件箱。' : '管理应用凭据，查看通知用量和眼镜提醒的投递状态。'
  const info = el('div', '', el('p', 'eyebrow', model.user.name), el('h1', '', '开发者控制台'), el('p', 'note', subtitle))
  const heading = el('div', 'section-heading', info)
  if (model.demo && model.apps.length) heading.append(link('本地试送', '/demo', 'button'))
  return el('div', 'wrap workspace', heading, totals, appList(),
    el('section', 'panel', el('div', 'section-heading', el('h2', '', '最近投递'), refreshButton()), logs(model.deliveries)))
}

function crumb(label = '控制台', target = '#') {
  return el('p', 'breadcrumb', link(label, target))
}

function makeField(label, key, value, hint, options = {}) {
  const input = el('input')
  input.type = options.type || 'text'
  input.name = key
  input.required = !options.optional
  input.value = value
  input.readOnly = Boolean(options.readOnly)
  if (options.limit) input.maxLength = options.limit
  if (options.placeholder) input.placeholder = options.placeholder
  input.autocomplete = options.type === 'password' ? 'new-password' : 'off'
  return el('label', 'field', el('span', '', label), input, hint ? el('span', 'note', hint) : null)
}

function appForm(app) {
  const form = el('form', 'panel form')
  const back = app ? detailUrl(app.id) : '#'
  const errorBox = el('p', 'error')
  errorBox.setAttribute('role', 'alert')
  form.append(makeField('应用名称', 'name', app?.name || '', '', { limit: 80, placeholder: '例如：每日练习' }),
    makeField('Rokid 智能体 ID', 'agentId', app?.agentId || '',
      app ? '此应用已绑定该智能体。' : '填写智能体发布时使用的 agentId。创建后固定。',
      { readOnly: !!app, limit: 128 }))
  if (!model.demo) {
    form.append(makeField(app ? '轮换 Rokid SK（可选）' : 'Rokid 开发者 SK', 'sk', '',
      app ? '留空沿用当前凭据。新凭据仅在保存后生效。' : '填写智能体所属 Rokid 账号的凭据，由服务端加密保存。',
      { type: 'password', optional: !!app, limit: 4096 }))
  } else {
    form.append(el('p', 'note', '本地演示自动使用模拟凭据，可填写自定义的模拟智能体 ID。'))
  }
  const save = el('button', 'button primary', app ? '保存配置' : '创建应用')
  save.type = 'submit'
  form.append(errorBox, el('div', 'actions', save, link('取消', back, 'button')))
  form.addEventListener('submit', async event => {
    event.preventDefault()
    save.disabled = true
    errorBox.textContent = ''
    try {
      const values = Object.fromEntries(new FormData(form))
      const data = await request('/api/apps' + (app ? '/' + encodeURIComponent(app.id) : ''), values)
      history.replaceState(null, '', detailUrl(data.app.id))
      await load()
      toast(app ? '应用配置已保存' : '应用已创建')
    } catch (error) {
      errorBox.textContent = error.message
    } finally {
      save.disabled = false
    }
  })
  return el('div', 'wrap workspace', crumb(app ? '返回应用详情' : '返回控制台', back),
    el('h1', '', app ? '编辑应用' : '新建应用'), form)
}

function codeBox(title, code) {
  const copy = btn('复制', async () => {
    try {
      await navigator.clipboard.writeText(code)
      toast('代码已复制')
    } catch {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(codeNode)
      selection.removeAllRanges()
      selection.addRange(range)
      toast('代码已选中，可使用系统复制快捷键')
    }
  }, 'button small')
  const codeNode = el('code', '', code)
  return el('div', 'source', el('div', 'row-between', title, copy), el('pre', '', codeNode))
}

function guideContent(app) {
  const id = app?.id || '<APP_ID>'
  const base = location.origin + '/v1/apps/' + id
  const moduleSource = [
    "import { createOpenAPI } from 'open'", "import wx from 'wx'",
    "import { createNotifyClient } from './lib/notify.js'", '',
    'const api = await createOpenAPI()',
    'const notify = createNotifyClient({',
    '  origin: ' + JSON.stringify(location.origin) + ',',
    '  appId: ' + JSON.stringify(id) + ',',
    '  storage: {', '    getItem: k => wx.getStorageSync(k),',
    '    setItem: (k, v) => wx.setStorageSync(k, v),', '    removeItem: k => wx.removeStorageSync(k),', '  },',
    '  getProfile: () => api.account.getProfile()',
    '})', '',
    '// 用户主动点击「开启通知」时', 'await notify.subscribe()',
  ].join('\n')
  const requestSnippet = [
    'POST ' + base + '/reminders',
    'Content-Type: application/json',
    'Authorization: Bearer <subscriptionToken>',
    '',
    '{',
    '  "requestId": "focus-session-42-end",',
    '  "content": "该休息一下了"',
    '}',
  ].join('\n')
  const download = link('下载接入 SDK', '/sdk/notify.js', 'button')
  download.download = 'notify.js'
  const steps = el('ol', 'instructions')
  for (const text of [
    '将 SDK 放入应用 lib 目录。Studio 的「Rokid 账号信息」仅在应用读取手机号时才需勾选。',
    '用户主动开启通知时调用 notify.subscribe()。SDK 将 accountId、一次性账号校验码 code 和 consent: true 一同 POST 到 subscriptions。校验通过后，SDK 为当前账号保存订阅令牌，可直接创建第一条业务提醒。',
    '需要跳转时，将提醒的目标页面加入智能体 app.json，并在该页的 schema.data.properties 中声明 reminderId、openCode 两个可选字符串。',
    'SDK 发送纯文本可直接调用 notify.remind({ content })。需要打开应用页面时附上 route，可用 parameters 携带目标页已声明的业务字段。定时投递传入含时区的 sendAt。带跳转的提醒可通过 notify.opened(params.reminderId, params.openCode) 上报打开。',
  ]) steps.append(el('li', '', text))
  return el('section', 'panel', el('div', 'section-heading', el('h2', '', '在 AIUI 应用中接入'), download),
    steps, codeBox('notify.js · 初始化与订阅', moduleSource),
    codeBox('SDK · 发送带跳转的提醒', [
      'const reminder = await notify.remind({',
      "  content: '继续上次的练习',",
      "  route: 'pages/lesson/index',",
      "  parameters: { lessonId: '42' }",
      '})',
    ].join('\n')),
    codeBox('HTTP · 发送纯文本提醒', requestSnippet),
    el('p', 'note', '每次调用 notify.remind()，SDK 优先使用你传入的 requestId。省略时，SDK 在首次发送前生成唯一的键。网络中断、超时或 HTTP 408、502、503、504 时，SDK 用原键和请求内容最多再试一次。创建请求最终失败时，可从 err.requestId 取回该键。'),
    el('p', 'note', '直接调用 HTTP 时 requestId 必填，遗漏会返回 400，不创建提醒。为每次独立发送使用新键，需要重试或跨重启恢复时沿用首次保存的键和请求内容。平台返回的 id 标识已创建的记录，投递进度可在控制台查看。'),
    el('p', 'note', '调用 notify.cancel(reminder.id) 可取消排队中的提醒，调用 notify.unsubscribe() 可关闭当前账号的订阅。'))
}

function detail(app) {
  const overview = el('dl', 'details')
  for (const [label, value] of [['平台 App ID', app.id], ['Rokid 智能体 ID', app.agentId]]) {
    overview.append(el('div', '', el('dt', '', label), el('dd', 'mono', value)))
  }
  const actions = el('div', 'hgroup', link('编辑配置', detailUrl(app.id) + '/edit', 'button'))
  if (model.demo) actions.append(link('本地试送', '/demo?app=' + encodeURIComponent(app.id), 'button primary'))
  return el('div', 'wrap workspace detail', crumb('返回控制台'),
    el('div', 'row-between', el('h1', '', app.name), actions), overview, guideContent(app),
    el('section', 'panel', el('div', 'section-heading', el('h2', '', '应用投递记录'), refreshButton()),
      logs(model.deliveries.filter(row => row.appId === app.id))))
}

function render() {
  if (!model) return
  const path = location.hash.slice(1)
  renderNav(path)
  let content
  if (path === 'guide') {
    content = el('div', 'wrap guide', crumb('返回首页'), el('h1', '', '接入文档'), guideContent())
  } else if (path === 'plan') {
    content = el('div', 'wrap workspace', crumb('返回首页'), el('h1', '', '定价与额度'), el('div', 'section', plan()))
  } else if (!model.user) {
    content = home()
  } else if (path === 'new') {
    content = appForm()
  } else if (path.startsWith('apps/')) {
    const [, id, action] = path.split('/')
    const app = model.apps.find(item => item.id === id)
    content = app ? (action === 'edit' ? appForm(app) : detail(app))
      : el('div', 'wrap workspace', crumb('返回控制台'), el('h1', '', '应用不存在'))
  } else {
    content = dashboard()
  }
  main.replaceChildren(content)
  document.title = (content.querySelector('h1')?.textContent || '信风推送') + ' · AIUI Notify'
}

window.addEventListener('hashchange', () => {
  render()
  window.scrollTo(0, 0)
  main.focus({ preventScroll: true })
})
load()
