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
      el('div', 'actions', btn('重新连接', load),
        link('查看插件接入指南', '#guide'))))
  } finally {
    main.setAttribute('aria-busy', 'false')
  }
}

async function loginAction(button, path) {
  button.disabled = true
  try {
    await request(path, {})
    history.replaceState(null, '', path === '/auth/demo' ? '#console' : '#home')
    await load()
  } catch (error) {
    toast(error.message)
  } finally {
    button.disabled = false
  }
}

const logoUrl = '/brand/tradewind-push.svg'
const exampleUrl = 'https://github.com/sengmitnick/tradewind-todo'
const marketplaceUrl = 'https://rizon.rokid.com/explore/plugin'

function logo(className) {
  const image = el('img', className)
  image.src = logoUrl
  image.alt = ''
  return image
}

function arrow(label, href, className = 'text-link', symbol = '→') {
  const anchor = link(label, href, className)
  const icon = el('span', 'arrow', symbol)
  icon.setAttribute('aria-hidden', 'true')
  anchor.append(icon)
  return anchor
}

function renderNav(path) {
  const brand = link('', '#home', 'brand')
  brand.setAttribute('aria-label', '信风推送首页')
  brand.append(logo('brand-symbol'), el('span', 'brand-lockup',
    el('strong', '', '信风推送'), el('span', 'brand-en', 'Tradewind Push')))
  const nav = el('nav', 'nav')
  nav.setAttribute('aria-label', '导航')
  nav.append(link('接入指南', '#guide'), link('方案与定价', '#plan'))
  if (path === 'console' && model?.user) {
    nav.append(btn('退出登录', e => loginAction(e.currentTarget, '/auth/logout'), 'subtle'))
  }
  for (const anchor of nav.querySelectorAll('a')) {
    if (anchor.hash === '#' + path) anchor.setAttribute('aria-current', 'page')
  }
  mast.replaceChildren(el('div', 'bar', brand, nav))
}

function plans() {
  return el('div', 'plans',
    el('section', 'plan-card competition-plan',
      el('h2', '', 'SJ 比赛期间'), el('p', 'plan-price', '完全免费'),
      el('p', '', '所有开发者均可使用。接入应用数量和创建提醒条数均不限，实际用量照常记录。'),
      arrow('接入灵珠插件', '#guide')),
    el('section', 'plan-card',
      el('h2', '', '未来免费版'), el('p', 'plan-price', '¥0', el('small', '', ' / 月')),
      el('ul', 'plan-features', el('li', '', '每位开发者最多接入 3 个应用'),
        el('li', '', '每月共享 1,000 条提醒额度')),
      el('p', 'note', '按 UTC 自然月统计，同一条提醒重试只计一次。')),
    el('section', 'plan-card',
      el('h2', '', '未来付费版'), el('p', 'plan-price pending-price', '¥？？？', el('small', '', ' / 月')),
      el('p', '', '价格与套餐额度待定。付费功能上线后，可通过微信登录开发者控制台，选择套餐并付款。')))
}

function reminderPreview() {
  const artwork = logo('preview-art')
  const time = el('time', 'preview-time')
  const message = el('p', 'preview-message')
  const state = el('span', 'preview-state')
  const card = el('div', 'preview-card',
    el('div', 'preview-card-top', el('span', 'preview-app', el('i', 'status-dot'), '信风提醒'), time),
    message, state)
  card.setAttribute('aria-live', 'polite')
  const stages = el('div', 'preview-stages')
  stages.setAttribute('role', 'group')
  stages.setAttribute('aria-label', '切换示例时刻')
  const samples = [
    { at: '14:00', name: '语音预约', message: '两分钟后提醒我发资料', state: '预约成功 · 可以退出应用' },
    { at: '14:02', name: '提醒到达', message: '该发资料了', state: '眼镜收到定时通知' },
  ]
  function select(index) {
    for (const [i, button] of Array.from(stages.children).entries()) {
      button.setAttribute('aria-pressed', String(i === index))
    }
    const sample = samples[index]
    time.textContent = sample.at
    time.dateTime = sample.at
    message.textContent = sample.message
    state.textContent = sample.state
  }
  samples.forEach((sample, i) => {
    const button = btn('', () => select(i), 'stage')
    button.append(el('span', 'stage-marker'), el('span', '', sample.name), el('time', '', sample.at))
    stages.append(button)
  })
  select(0)
  const figure = el('figure', 'preview',
    el('figcaption', 'preview-heading', '信风提醒', el('span', '', '眼镜通知示例')),
    artwork, card, stages)
  return figure
}

function pluginGuide() {
  const listing = el('aside', 'market-card',
    logo('market-icon'), el('h2', '', '信风推送'), el('p', 'market-author', '张润胜'),
    el('p', 'market-description', '为 Rokid 眼镜发送即时或定时提醒，查看投递状态，取消待发送的提醒。'),
    arrow('打开灵珠插件市场', marketplaceUrl, 'button primary', '↗'))
  const parameters = el('details', 'market-settings',
    el('summary', '', '查看工作流参数'),
    el('dl', '',
      el('dt', '', 'agentId'), el('dd', '', '填写接收通知的 AIUI 智能体 ID。'),
      el('dt', '', 'developerSk'), el('dd', '', '绑定该智能体所属开发者的 Rokid SK，保存在私有配置中。'),
      el('dt', '', 'accountId'), el('dd', '', '在灵珠智能体的「编辑变量 → 系统变量 → 用户信息」中启用 account_id，将它绑定到工具的 accountId。这是当前用户的账号 ID，无需手机号。'),
      el('dt', '', 'requestId'), el('dd', '', '预约时先用插件领取请求 ID，用户确认后用它创建提醒。重试沿用同一个 ID。')))
  const steps = el('ol', 'market-steps',
    el('li', '', el('h2', '', '找到「信风推送」'),
      el('p', '', '登录灵珠平台，进入「插件」，搜索「信风推送」。选择张润胜发布、带绿色圆铃图标的插件。')),
    el('li', '', el('h2', '', '添加到自己的工作流'),
      el('p', '', '选好预约、查询或取消所需的工具，配置自己的智能体和开发者凭据。工作流读到当前用户的账号 ID 后，再执行相应操作。'), parameters),
    el('li', '', el('h2', '', '试一条提醒'),
      el('p', '', '发布工作流后，在眼镜上试一句「两分钟后提醒我发资料」。确认预约后退出应用，两分钟后查看眼镜收到的通知。')))
  return el('div', 'wrap workspace market-guide',
    crumb('返回首页', '#home'), el('h1', '', '从灵珠插件市场接入'),
    el('p', 'lead', '给自己的 AIUI 应用加上眼镜提醒，只需在灵珠里配置一次。'),
    el('div', 'market-layout', listing, steps))
}

function home() {
  const intro = el('div', 'hero-copy',
    link('SJ 比赛期间完全免费', '#plan', 'competition-link'),
    el('h1', '', '应用退出，', el('br'), el('span', '', '提醒照常抵达。')),
    el('p', 'lead', '从灵珠插件市场添加「信风推送」，就能把提醒准时送到 Rokid 眼镜。无需为通知服务单独购买服务器或备案域名。'),
    el('div', 'actions', arrow('接入灵珠插件', '#guide', 'button primary'),
      arrow('查看示例应用', exampleUrl, 'text-link', '↗')))
  const workflow = el('section', 'workflow', el('div', 'workflow-heading',
    el('h2', '', '一条提醒，如何抵达眼镜？'), arrow('查看接入指南', '#guide')),
    el('ol', 'journey',
      el('li', '', el('span', 'journey-actor', 'AIUI 应用'), el('h3', '', '说出事项和时间'),
        el('p', '', '用户在眼镜上预约一条提醒，应用把内容和当前账号交给工作流。')),
      el('li', '', el('span', 'journey-actor', '灵珠工作流'), el('h3', '', '调用信风插件'),
        el('p', '', '工作流把确认好的事项和时间交给信风，预约一条眼镜提醒。')),
      el('li', '', el('span', 'journey-actor', '信风推送'), el('h3', '', '到点送往眼镜'),
        el('p', '', '应用退出后，信风继续按时投递。通知可显示文字，也可点开指定页面。'))))
  return el('div', 'wrap home', el('section', 'hero', intro, reminderPreview()), workflow,
    el('section', 'home-offer', el('div', '', el('h2', '', 'SJ 比赛期间完全免费'),
      el('p', '', '不限应用数量和提醒条数。灵珠插件直接接入，无需微信登录。')),
      arrow('查看方案与定价', '#plan')))
}

function loginPage() {
  const actions = el('div', 'actions', btn('进入本地演示', event => loginAction(event.currentTarget, '/auth/demo'), 'button primary'))
  return el('div', 'wrap workspace', crumb('返回首页', '#home'), el('h1', '', '开发者控制台'),
    el('p', 'lead', '进入本地演示，创建应用并试送一条提醒。'), actions)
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
  const head = el('div', 'section-heading', el('h2', '', '我的应用'), link('新建应用', '#new', 'button primary small'))
  const list = el('div', 'list')
  for (const app of model.apps) {
    list.append(el('div', 'app-row',
      el('div', 'app-info', el('h3', '', link(app.name, detailUrl(app.id))), el('p', 'mono muted', app.id)),
      link('应用配置', detailUrl(app.id), 'button small')))
  }
  if (!model.apps.length) list.append(el('p', 'empty', '还没有应用。用已发布的 Rokid 智能体 ID 创建第一个应用。'))
  return el('section', 'panel', head, list)
}

function metric(label, value, hint) {
  return el('div', 'panel metric', el('span', 'meta', label), el('strong', 'stat', value), el('p', 'note', hint))
}

function dashboard() {
  const { used, month } = model.usage
  const totals = el('div', 'kpis', metric('本月创建提醒', nfmt.format(used) + ' 条',
    (month || '') + ' · UTC 自然月，同一条提醒重试只计一次'),
    metric('已接入应用', model.apps.length + ' 个', 'SJ 比赛期间完全免费，应用和提醒数量不限'))
  const subtitle = model.demo ? '当前为本地模拟环境，通知会进入模拟收件箱。' : '管理应用凭据，查看通知用量和眼镜提醒的投递状态。'
  const info = el('div', '', el('p', 'eyebrow', model.user.name), el('h1', '', '开发者控制台'), el('p', 'note', subtitle))
  const heading = el('div', 'section-heading', info)
  if (model.demo && model.apps.length) heading.append(link('本地试送', '/demo', 'button'))
  return el('div', 'wrap workspace', heading, totals, appList(),
    el('section', 'panel', el('div', 'section-heading', el('h2', '', '最近投递'), refreshButton()), logs(model.deliveries)))
}

function crumb(label = '控制台', target = '#console') {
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
  const back = app ? detailUrl(app.id) : '#console'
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

function detail(app) {
  const overview = el('dl', 'details')
  for (const [label, value] of [['平台 App ID', app.id], ['Rokid 智能体 ID', app.agentId]]) {
    overview.append(el('div', '', el('dt', '', label), el('dd', 'mono', value)))
  }
  const actions = el('div', 'hgroup', link('编辑配置', detailUrl(app.id) + '/edit', 'button'))
  if (model.demo) actions.append(link('本地试送', '/demo?app=' + encodeURIComponent(app.id), 'button primary'))
  return el('div', 'wrap workspace detail', crumb('返回控制台'),
    el('div', 'row-between', el('h1', '', app.name), actions), overview,
    el('section', 'panel', el('div', 'section-heading', el('h2', '', '应用投递记录'), refreshButton()),
      logs(model.deliveries.filter(row => row.appId === app.id))))
}

function render() {
  let path = location.hash.slice(1)
  const consolePage = path === 'console' || path === 'new' || path.startsWith('apps/')
  if (consolePage && !model) {
    renderNav('console')
    main.setAttribute('aria-busy', 'true')
    main.replaceChildren(el('p', 'loading', '正在连接平台…'))
    load()
    return
  }
  if (path === 'sdk' || (consolePage && !model.user && !model.demo)) {
    history.replaceState(null, '', '#guide')
    path = 'guide'
  }
  let content
  if (path === 'guide') {
    content = pluginGuide()
  } else if (path === 'plan') {
    content = el('div', 'wrap workspace pricing-page', crumb('返回首页', '#home'), el('h1', '', '方案与定价'), plans())
  } else if (!consolePage) {
    content = home()
  } else if (!model.user) {
    content = loginPage()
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
  ++loadNumber
  main.setAttribute('aria-busy', 'false')
  renderNav(consolePage && path !== 'guide' ? 'console' : path)
  main.replaceChildren(content)
  document.title = content.classList.contains('home') ? '信风推送 · Rokid AIUI 眼镜通知服务' :
    (content.querySelector('h1')?.textContent || '开发者平台') + ' · 信风推送'
}

document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault()
  main.focus()
  main.scrollIntoView()
})
window.addEventListener('hashchange', () => {
  render()
  window.scrollTo(0, 0)
  main.focus({ preventScroll: true })
})
render()
