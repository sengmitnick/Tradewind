# 响铃 · AIUI Notify

为没有自建后端的 AIUI 应用托管 Rokid 眼镜通知。开发者用微信登录，登记智能体、通知模板和回跳页面，获得平台 App ID。眼镜端通过 HTTPS POST 建立用户订阅，随后可以创建即时或定时提醒。应用退出后由响铃执行投递。

## 启动

使用 Node.js 24 或以上版本。运行时只用 Node 内置模块，SQLite 随 Node 提供，无需安装 npm 依赖。

```sh
node --test
node server.mjs --demo
```

在本机打开 `http://127.0.0.1:4387`，进入本地演示并创建应用，在应用详情选择「本地试送」。模拟收件箱可以确认订阅、试送、定时、取消、记录点击和退订。演示使用独立数据库和模拟身份，所有通知留在本机。退出演示后再次登录会创建一位新的演示开发者。

## 开发者配置

| 创建应用时填写 | 用途 |
| --- | --- |
| 应用名称 | 展示在本人的开发者控制台 |
| **Rokid 智能体 ID** | 必填，填写已发布智能体的实际 ID。每次发送写入 `message.agent_id`。创建后固定 |
| Rokid 开发者 SK | 生产环境必填，属于该智能体的开发者账号。平台加密保存，支持轮换 |
| 回跳页面 | 填写已在智能体 `app.json` 的 `pages` 中注册的路径，例如 `pages/lesson/index` |
| 通知文案 | 用户收到提醒时看到的内容。创建提醒时保存当前文案与页面 |

保存后平台生成公开的 `app_…` **App ID**。它用于定位响铃的应用配置。每位订阅用户有自己的 Bearer token，权限限于该应用和该 Rokid 账号。眼镜中的 SDK 只用 App ID 和用户订阅令牌。开发者可在控制台更新文案、页面和 SK。

## AIUI 应用接入

1. 在 AIUI Studio 声明「Rokid 账号信息」并填写用途、用户协议和隐私政策，发布权限配置。用户在 Rokid AI App 完成三方服务授权。[Rokid 账号授权说明](https://github.com/yodaos-project/AIUI/blob/main/documentation/0-guide/account/authorization.md)
2. 将 [sdk/notify.js](sdk/notify.js) 复制到智能体的 `lib` 目录。控制台也提供同一文件下载。
3. 在应用内提供「开启提醒」和「关闭提醒」。用户选择开启时读取 `getProfile()` 返回的 `accountId` 和一次性 `code`，由平台使用当前应用的 SK 向 Rokid 校验。
4. 首次订阅时，平台以所登记的智能体身份发送一条确认通知。用户打开目标页面并明确确认后，SDK 保存专属订阅令牌。同一用户重新确认会使旧令牌失效。
5. 此后可一条 POST 登记提醒。云端使用登记的智能体 ID 与页面投递，用户点击后由该页面上报回执。[Rokid 通知下发说明](https://github.com/yodaos-project/AIUI/blob/main/documentation/5-cloud/notifications.md)

在公共模块初始化 SDK，替换正式域名与控制台生成的 App ID。

```js
import wx from 'wx'
import { createOpenAPI } from 'open'
import { createNotifyClient } from './notify.js'

export const notify = createNotifyClient({
  origin: 'https://notify.example.com',
  appId: 'app_替换为平台分配的ID',
  getProfile: async () => (await createOpenAPI()).account.getProfile(),
  storage: {
    getItem: key => wx.getStorageSync(key),
    setItem: (key, value) => wx.setStorageSync(key, value),
    removeItem: key => wx.removeStorageSync(key),
  },
})
```

在目标页 `<script def>` 将以下字段合并到 `schema.data.properties`，四个字段均为可选字符串。订阅确认和提醒点击分别传递其中一对。

```json
{
  "challengeId": {"type": "string"},
  "confirmationCode": {"type": "string"},
  "reminderId": {"type": "string"},
  "openCode": {"type": "string"}
}
```

在用户点击「开启提醒」时调用 `await notify.subscribe()`。如果返回 Rokid 的授权提示，应向用户展示并引导完成授权。页面的 `onLoad(params)` 收到确认参数时展示确认按钮，用户点击后调用 `await notify.confirm(params)`。SDK 会核对当前账号和本机刚发起的订阅请求。收到提醒的 `reminderId` 与 `openCode` 时，调用 `await notify.opened(params.reminderId, params.openCode)`。普通启动直接展示页面。

```js
// 在用户预约时生成并保存一次业务请求 ID，网络重试继续使用同一 ID。
const reminder = await notify.remind({ requestId, sendAt: selectedDate.toISOString() })
// 省略 sendAt 可以即时入队。在用户取消这条提醒时：
await notify.cancel(reminder.id)
// 用户关闭该应用提醒时：
await notify.unsubscribe()
```

### HTTP 接口

前缀为 `/v1/apps/{平台AppID}`，请求方法为 POST，JSON 请求使用 `Content-Type: application/json`。确认通知中的随机值只随通知送到登记页面。平台的应用管理 API 使用微信登录会话。

| 路径 | 请求体 | 鉴权和结果 |
| --- | --- | --- |
| `/subscriptions` | `{accountId, code, consent: true}` | 验证 Rokid 的一次性账号校验码。202 返回 `challengeId`，确认通知有效 10 分钟 |
| `/confirm` | `{challengeId, confirmationCode}` | 仅能兑换一次，返回 `subscriptionToken` |
| `/reminders` | `{requestId, sendAt?}` | Bearer 订阅令牌。201 返回 `id,status,sendAt`。同一请求重放返回原记录；同一 ID 改变时间返回 409 |
| `/reminders/{id}/cancel` | `{}` | Bearer。取消排队中的提醒 |
| `/reminders/{id}/opened` | `{openCode}` | Bearer 和该条通知携带的点击凭据。记录打开 |
| `/unsubscribe` | `{}` | Bearer。撤销令牌、取消待发送提醒并停止后续重试。已经发往云端的请求可能完成 |

```sh
curl -X POST "$NOTIFY_ORIGIN/v1/apps/$APP_ID/reminders" \
  -H "Authorization: Bearer $SUBSCRIPTION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"requestId":"lesson-42-session-1"}'
```

`sendAt` 使用含时区的 ISO 8601 时间。控制台列出最近 100 条提醒。状态包括排队、投递中、云端受理、用户打开、已取消、明确失败和受理待确认。进程重启后从 SQLite 接管任务，同一提醒在临时故障下最多尝试 4 次，沿用原消息 ID。云端受理与用户点击分别记录；设备是否实际展示需要真机观察。

## 免费运营与后续定价

首发免费，每位开发者最多创建 **3 个应用**，每个 **UTC 自然月共用 1,000 条**。新建一条提醒或生成一条订阅确认通知各占 1 条，按创建时间计入当月。取消、投递失败仍占用原次数；幂等重放、复用有效订阅挑战、队列重试和点击回执不额外计量。达到上限后新增请求返回 429，已预约提醒继续投递。

极光采用应用级接入凭据，并在免费和付费服务之间区分推送频率及能力。OneSignal 提供免费档，Growth 起价为每月 19 美元，移动推送按活跃用户计量。响铃首发按条计量，便于开发者在控制台预估消耗。[极光 REST API](https://docs.jiguang.cn/jpush/server/push/server_overview) · [OneSignal 定价](https://onesignal.com/pricing)

付费试点建议先测 **39 元/月、10,000 条/月** 的开发者套餐。此价格仅用于访谈与成本测算。观察实际客户的订阅确认占比、失败重试、服务器和支持成本后再定价。当前版本只开放免费档，没有支付或自动扣费。

## 服务器部署

这是单服务器、持久磁盘的版本。Web 与投递 Worker 运行在同一 Node 进程，数据库使用 SQLite WAL。需要可写持久卷和持续运行的进程。

1. 准备正式 HTTPS 域名。在微信开放平台完成网站应用审核并配置授权回调域。回调地址为 `https://你的域名/auth/wechat/callback`。网站应用的微信 AppID 用于平台登录，区别于开发者在响铃创建的通知应用。
2. 复制 `.env.example` 为 `.env`，设置 `PUBLIC_ORIGIN`（正式 HTTPS 源，无末尾斜杠）、`WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和 `CREDENTIAL_KEY`。后者为 32 个随机字节的 Base64，示例文件中有生成命令。数据库与主密钥分别备份，更新服务时沿用原密钥。
3. 使用 Compose 启动。只将宿主机回环端口暴露给本机反向代理。转发域名全部路径到 `127.0.0.1:4387`，保留浏览器 Origin，启用 HTTPS。确认访问日志只记路径，不保存微信回调查询串、请求体或凭据。
4. 查看 `/healthz` 和容器状态。备份 `notify_data` 时可暂停服务后快照整个数据卷，或使用 SQLite 一致性备份。恢复时同时恢复对应的 `CREDENTIAL_KEY`。生产环境不启用模拟登录和模拟收件箱。

```sh
docker compose up -d --build
docker compose ps
```

也可在安装 Node.js 24+ 的服务器直接运行 `node --env-file=.env server.mjs` 并由进程管理器守护。默认仅监听本机，数据在仓库的 `data/notify.sqlite`。本地演示使用 `data/demo.sqlite`。容器中数据位于 `/app/data`。

### 正式联调

部署后用两个微信开发者账号和各自已发布的智能体，分别完成一次订阅、定时发送、点击回跳和退订。核对眼镜显示的应用来源、回跳页面和后台点击状态，再验证一个应用退订后另一个应用的预约正常投递。首轮代码验证使用模拟微信与 Rokid 响应，真实扫码、浏览器视觉和眼镜展示留到部署后验收。
