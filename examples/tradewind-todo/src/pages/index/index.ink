<script def>
{
  "navigationBarTitleText": "信风待办",
  "description": "在眼镜上确认待办和提醒时间。单击后才向当前 Rokid 账号发送定时提醒。",
  "schema": {"data": {"type": "object", "properties": {
    "content": {"type": "string", "description": "待办事项或提醒文字，最多 256 字。"},
    "delaySeconds": {"type": "integer", "description": "相对于用户确认时刻的秒数，如 30。不与 sendAt 同时使用。"},
    "sendAt": {"type": "string", "description": "带时区的 ISO 8601 时间，如 2026-12-06T14:30:00+08:00。"}
  }}}
}
</script>

<script setup>
import wx from 'wx'
import { createOpenAPI } from 'open'
import { workflowAgentId } from '../../lib/config.js'
import { invokeTool } from '../../lib/workflow.js'
import { storageKey, absoluteTime, submitTask } from '../../lib/todo.js'

const choices = [
  { content: '把分享资料发给大家', delay: 30 },
  { content: '起来走走，喝杯水', delay: 60 },
  { content: '回顾刚才记下的想法', delay: 300 },
]
const messages = {
  account_permission_required: '请在 Rokid AI App 的三方服务授权中授权后重试。',
  verification_failed: '账号校验未通过，请检查 Rokid 授权及灵珠节点的开发者 SK。',
  invalid_ticket: '预约凭证已失效，单击重新校验。',
  idempotency_conflict: '同一待办已绑定其他内容，请检查工作流输入。',
  workflow_timeout: '等待灵珠超时，单击重试同一条待办。',
  workflow_disconnected: '灵珠连接中断，单击重试同一条待办。',
  workflow_empty_reply: '未收到插件结果，请检查工作流结束节点。',
  monthly_quota_exceeded: '开发者本月的通知额度已用完。',
}
const pad = n => String(n).padStart(2, '0')
function clock(iso) {
  const d = new Date(iso)
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}
function relative(seconds) {
  return seconds % 60 === 0 ? (seconds / 60) + ' 分钟后' : seconds + ' 秒后'
}

export default {
  data: {
    stage: 'choose', status: '待预约', title: choices[0].content, when: '30 秒后',
    primaryText: '同意并预约', help: '滑动切换事项，单击同意使用当前 Rokid 账号接收提醒。', busy: false,
  },
  onLoad(query = {}) {
    this._choices = choices.slice()
    this._index = 0
    this._active = true
    this._generation = 0
    if (!query.content && query.sendAt == null && query.delaySeconds == null) return
    try {
      const content = String(query.content || '').trim()
      if (!content || [...content].length > 256) throw Error('待办内容需为 1 到 256 字')
      if (query.sendAt && query.delaySeconds != null) throw Error('请选择一种提醒时间')
      const iso = absoluteTime(query)
      const delay = Number(query.delaySeconds ?? 30)
      if (!Number.isSafeInteger(delay) || delay < 1 || !Number.isFinite(new Date(Date.now() + delay * 1000).getTime())) throw Error('请填写有效的延迟秒数')
      this._choices.unshift({ content, delay, iso })
      this.choose(0)
    } catch (error) {
      this.setData({ stage: 'bad', status: '请检查待办', title: '待办信息不完整', when: '',
        primaryText: '使用示例事项', help: error.message })
    }
  },
  onShow() { this._active = true; this.setData({ busy: Boolean(this._busy) }) },
  onHide() {
    this._active = false
    this._generation++
    this._loaded = null
    this._replace = null
    if (this.data.stage !== 'bad') this.choose(this._index)
  },
  onUnload() { this._active = false },
  choose(index) {
    this._index = (index + this._choices.length) % this._choices.length
    const draft = this._choices[this._index]
    this.setData({ stage: 'choose', title: draft.content, when: draft.iso ? clock(draft.iso) : relative(draft.delay),
      status: '待预约', primaryText: '同意并预约', help: '滑动切换事项，单击同意使用当前 Rokid 账号接收提醒。' })
  },
  showTask(key, task) {
    this._loaded = { key, operationId: task.operationId }
    this.setData({ stage: task.completed ? 'done' : task.reminderId ? 'confirmed' : 'pending',
      title: task.content, when: clock(task.sendAt),
      status: task.completed ? '已完成' : task.reminderId ? '提醒已预约' : '待确认',
      primaryText: task.completed ? '新建待办' : task.reminderId ? '标记完成' : '重试原预约',
      help: task.completed ? '该事项已在本机勾选。' : task.reminderId ? '可以退出应用，信风会按时推送。' : '上次预约尚待确认，重试会沿用原事项和时间。' })
  },
  nextDraft() {
    if (this._busy) return
    if (this.data.stage === 'confirmed' || this.data.stage === 'done') this._replace = this._loaded
    this._loaded = null
    this.choose(this.data.stage === 'bad' ? 0 : this._index + 1)
  },
  onKeyUp(event) {
    if (event.code === 'Enter') { event.preventDefault(); this.primary(); return }
    if (this._busy || this.data.stage !== 'choose') return
    const step = ['ArrowDown','ArrowRight'].includes(event.code) ? 1 : ['ArrowUp','ArrowLeft'].includes(event.code) ? -1 : 0
    if (step) { event.preventDefault(); this.choose(this._index + step) }
  },
  async primary() {
    if (this._busy) return
    if (this.data.stage === 'bad' || this.data.stage === 'done') { this.nextDraft(); return }
    if (!workflowAgentId) {
      this.setData({ help: '请先在 Studio 的 lib/config.js 填写发布后的灵珠智能体 ID。' })
      return
    }
    this._busy = true
    const generation = this._generation
    const visible = () => this._active && this._generation === generation
    this.setData({ busy: true, help: '正在读取当前 Rokid 账号…' })
    try {
      const api = await createOpenAPI()
      const profile = await api.account.getProfile()
      const account = profile?.data || profile
      if (!account?.accountId) {
        if (visible()) this.setData({ help: account?.notification || messages.account_permission_required })
        return
      }
      const key = storageKey(workflowAgentId, account.accountId)
      const save = value => wx.setStorageSync(key, value)
      let task = wx.getStorageSync(key)
      if (!visible()) return
      if (this._loaded && (this._loaded.key !== key || this._loaded.operationId !== task?.operationId)) {
        this._loaded = null
        this._replace = null
        if (task) this.showTask(key, task)
        else {
          this.choose(this._index)
          this.setData({ help: '待办或账号已切换，请核对后重新确认。' })
        }
        return
      }
      const loaded = this._loaded?.key === key && this._loaded.operationId === task?.operationId
      const replace = this._replace?.key === key && this._replace.operationId === task?.operationId
      if (task && !loaded && !(task.reminderId && replace)) { this.showTask(key, task); return }
      if (task?.reminderId && loaded) {
        if (this.data.stage === 'confirmed') {
          task = { ...task, completed: true }
          save(task)
        }
        this.showTask(key, task)
        return
      }
      if (!task || task.reminderId) {
        const draft = this._choices[this._index]
        const sendAt = draft.iso || new Date(Date.now() + draft.delay * 1000).toISOString()
        if (Date.parse(sendAt) <= Date.now()) {
          this.setData({ help: '这个时间已经过去，请切换事项或指定将来的时间。' })
          return
        }
        task = { operationId: crypto.randomUUID(), content: draft.content, sendAt }
        save(task)
      }
      this._replace = null
      this.showTask(key, task)
      if (!account.code && (!task.ticket || Date.now() >= task.refreshAt)) {
        this.setData({ help: account.notification || messages.account_permission_required })
        return
      }
      const confirmed = await submitTask({ task, account, save, invoke: (op, payload) => {
        if (visible()) this.setData({ help: op === 'prepare' ? '正在校验账号并领取预约凭证…' : '正在预约通知…' })
        return invokeTool(api, workflowAgentId, op, payload)
      } })
      if (visible()) this.showTask(key, confirmed)
    } catch (error) {
      if (visible()) this.setData({ help: messages[error?.message] || '操作未确认，请检查灵珠配置和网络后单击重试。' })
    } finally {
      this._busy = false
      if (this._active) this.setData({ busy: false })
    }
  },
}
</script>

<page>
  <view class="screen">
    <view class="head"><text class="brand">信风待办</text><text class="state">{{status}}</text></view>
    <view class="card"><text class="time">{{when}}</text><text class="subject">{{title}}</text></view>
    <view class="actions">
      <view class="primary" bindtap="primary"><text>{{busy ? '处理中' : primaryText}}</text></view>
      <view wx:if="{{stage === 'choose' || stage === 'confirmed'}}" class="secondary" bindtap="nextDraft"><text>{{stage === 'choose' ? '换一项' : '新建待办'}}</text></view>
    </view>
    <text class="help">{{help}}</text>
  </view>
</page>

<style>
page { width: 100%; height: 100%; background-color: #000000; color: #80ffaa; }
.screen { width: 100%; height: 100%; box-sizing: border-box; padding: 20px 25px; display: flex; flex-direction: column; justify-content: center; }
.head, .actions { display: flex; flex-direction: row; align-items: center; }
.head { justify-content: space-between; padding-bottom: 10px; border-bottom: 1px solid #398d56; }
.brand { font-size: 20px; font-weight: 700; }
.state { font-size: 16px; }
.card { margin: 12px 0; display: flex; flex-direction: column; }
.time { font-size: 17px; color: #6bdd91; }
.subject { font-size: 27px; font-weight: 700; line-height: 34px; margin-top: 4px; max-height: 102px; overflow: hidden; }
.primary { border: 2px solid #84ffac; border-radius: 9px; padding: 6px 14px; font-size: 18px; }
.secondary { margin-left: 16px; font-size: 16px; }
.help { margin-top: 9px; font-size: 15px; color: #6bdd91; }
@media (max-height: 200px) {
  .screen { padding: 4px 16px; }
  .head { padding-bottom: 2px; }
  .brand { font-size: 15px; }
  .state { font-size: 13px; }
  .card { flex-direction: row; align-items: center; margin: 4px 0; }
  .time { width: 105px; font-size: 15px; }
  .subject { flex: 1; margin-top: 0; font-size: 20px; line-height: 23px; max-height: 46px; }
  .primary { padding: 2px 10px; font-size: 15px; }
  .secondary { font-size: 14px; }
  .help { margin-top: 3px; font-size: 13px; }
}
</style>
