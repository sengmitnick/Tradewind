# 信风推送 · AIUI Notify

为没有自建后端的 AIUI 应用托管 Rokid 眼镜通知。开发者用微信登录，填写应用名称、Rokid 智能体 ID 和开发者 SK，获得平台 App ID。用户在应用内开启提醒后，眼镜端通过一次 HTTPS POST 完成订阅。此后，应用可以逐条指定通知文案、发送时间和可选的跳转页面。应用退出后仍由信风推送按时投递。

## 启动

使用 Node.js 24 或以上版本。运行时只用 Node 内置模块，SQLite 随 Node 提供，无需安装 npm 依赖。

```sh
node --test
node server.mjs --demo
```

在本机打开 `http://127.0.0.1:4387`，进入本地演示并创建应用，在应用详情选择「本地试送」。可模拟订阅、即时试送、定时、取消和退订。带页面的提醒还能从模拟收件箱打开并记录回执。演示使用独立数据库和模拟身份，所有通知留在本机。退出演示后再次登录会创建一位新的演示开发者。

## 开发者配置

| 创建应用时填写 | 用途 |
| --- | --- |
| 应用名称 | 展示在本人的开发者控制台 |
| **Rokid 智能体 ID** | 必填，填写已发布智能体的实际 ID。每次发送写入 `message.agent_id`。创建后固定 |
| Rokid 开发者 SK | 生产环境必填，属于该智能体的开发者账号。平台加密保存，支持轮换 |

保存后平台生成公开的 `app_…` **App ID**，用于定位信风推送中的应用配置。Rokid 智能体 ID 决定通知来源。开发者可在控制台修改应用名称和轮换 SK，SK 始终由平台服务端使用。

## AIUI 应用接入

1. 在 AIUI Studio 声明「Rokid 账号信息」并填写用途、用户协议和隐私政策，发布权限配置。用户在 Rokid AI App 完成三方服务授权。[Rokid 账号授权说明](https://github.com/yodaos-project/AIUI/blob/main/documentation/0-guide/account/authorization.md)
2. 将 [sdk/notify.js](sdk/notify.js) 复制到智能体的 `lib` 目录。控制台也提供同一文件下载。
3. 在应用内提供「开启提醒」和「关闭提醒」。用户点击开启时调用 `await notify.subscribe()`。SDK 通过 `getProfile()` 取得当前 Rokid 账号的 `accountId` 和一次性 `code`，随 `consent: true` 一次提交。平台用该应用登记的 SK 向 Rokid 校验，成功即返回 `subscriptionToken`。SDK 将令牌保存到该应用、该账号的本机存储，`subscribe()` 向调用者返回 `{ subscribed: true }`。订阅无需页面、确认通知或二次点击，也不占用通知额度。如果 Rokid 返回授权提示，应展示给用户。
4. 在要发送提醒的业务动作中调用 `notify.remind()`，每条请求都传入本次的 `content`。只需提醒用户时发送纯文本；需要打开应用页面时再传 `route` 和所需业务参数。[Rokid 通知下发说明](https://github.com/yodaos-project/AIUI/blob/main/documentation/5-cloud/notifications.md)

Rokid 的 `checkAccountCode` 校验账号与校验码签发智能体的开发者归属。一次性校验码有效期为 5 分钟。接口没有提供独立的第三方 `agentId` 认证结果。同一开发者有多个智能体时，信风推送按请求中的平台 App ID 隔离订阅令牌和投递队列。再次订阅同一应用与账号会换发令牌。[Rokid 服务端校验说明](https://github.com/yodaos-project/AIUI/blob/main/documentation/0-guide/account/authorization.md)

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

用户点击「开启提醒」后调用一次订阅。使用 SDK 发送即时纯文本时只需传入 `content`。SDK 自动填写 HTTP 请求必需的 `requestId`，平台在响应的 `id` 字段返回提醒 ID。

```js
await notify.subscribe()

// 即时纯文本提醒，用户在眼镜上直接阅读。
await notify.remind({ content: '这一轮专注结束了，休息一下。' })

// 需要跨会话恢复时，使用首次提交前已持久化的业务键和预约内容。
const reminder = await notify.remind({
  requestId: 'lesson-42-evening',
  content: '今晚的第 42 课可以练习了。',
  sendAt: selectedDate.toISOString(),
  route: 'pages/lesson/index',
  parameters: { lessonId: '42' },
})

// 保存 reminder.id，以便用户稍后取消这条预约。
```

每次调用 `notify.remind()`，SDK 优先使用传入的 `requestId`。省略时，SDK 在首次发出创建请求前生成唯一的键。网络中断、单次请求超过 10 秒、成功响应缺失通知 ID，或收到 HTTP 408、502、503、504 时，SDK 最多自动重试一次，两次请求使用相同的键及内容。若响应带有 `Retry-After`，SDK 将等待要求交给调用方处理。创建请求最终报错时，可从 `err.requestId` 取回本次使用的键。

对于需要跨调用或应用重启后恢复的课程预约，在第一次提交前将该业务的 `requestId` 和原请求内容一同保存。恢复后用同一键重发，成功响应中的 `id` 是平台提醒记录的标识。创建去重作用于平台记录。投递进度以控制台状态为准。

用户取消某条预约时调用 `await notify.cancel(reminder.id)`。关闭当前应用的全部提醒时调用 `await notify.unsubscribe()`。

如需跳转，将本次 `route` 注册到智能体的 `app.json`。在目标页 `<script def>` 的 `schema.data.properties` 声明本条通知需要的业务字段，以及平台用于打开回执的两个可选字符串。

```json
{
  "lessonId": { "type": "string" },
  "reminderId": { "type": "string" },
  "openCode": { "type": "string" }
}
```

页面在 `onLoad(params)` 中读取业务字段，收到回执参数时调用 `await notify.opened(params.reminderId, params.openCode)`。纯文本提醒发往 Rokid 时省略 `message.tool`，没有跳转页面或点击回执。

### HTTP 接口

前缀为 `/v1/apps/{平台AppID}`，请求方法为 POST，JSON 请求使用 `Content-Type: application/json`。订阅成功后，设备使用自己的 Bearer 订阅令牌调用提醒接口。平台的应用管理 API 使用微信登录会话。

| 路径 | 请求体 | 鉴权和结果 |
| --- | --- | --- |
| `/subscriptions` | `{accountId, code, consent: true}` | 校验 Rokid 一次性账号码，成功返回 `{subscriptionToken}` |
| `/reminders` | `{requestId, content, sendAt?, route?, parameters?}` | Bearer。缺少 `requestId` 返回 400。新建返回 201 和 `{id,status,sendAt}`。同一订阅用相同 `requestId` 重试原请求时返回 200 和原记录，变更文案、页面、参数或时间则返回 409 |
| `/reminders/{id}/cancel` | `{}` | Bearer。取消排队中的提醒 |
| `/reminders/{id}/opened` | `{openCode}` | Bearer 和随通知传入页面的点击凭据。仅带页面的提醒支持打开回执 |
| `/unsubscribe` | `{}` | Bearer。撤销令牌、取消待发送提醒并停止后续重试。已经发往云端的请求可能完成 |

`content` 为必填非空文本，最多 256 个 Unicode 码点。`sendAt` 采用含时区的 ISO 8601 时间，省略时即时入队。`parameters` 是 JSON 对象，序列化后的 UTF-8 数据最多 2 KiB。传入非空参数时必须同时提供 `route`。平台会补充 `reminderId` 和 `openCode`，请为业务字段使用其他名称。

直接调用 HTTP 时，客户端须在第一次 POST 前为该次业务动作生成并保存 `requestId`。同一动作的所有重试沿用原键和原始内容；另一次独立发送使用新键。缺少键的请求返回 HTTP 400，不创建或计量提醒。

直接使用 HTTP 联调时，从已获用户同意的设备读取当前 `accountId` 和新生成的 `code`，分别放入环境变量 `ROKID_ACCOUNT_ID`、`ROKID_ACCOUNT_CODE`。下面用 `jq` 构造订阅请求，并将返回的令牌留在本次 shell 会话中。`NOTIFY_ORIGIN` 是平台服务地址，`APP_ID` 是平台分配的 App ID。

```sh
SUBSCRIPTION_TOKEN=$(
  jq -nc '{accountId: env.ROKID_ACCOUNT_ID, code: env.ROKID_ACCOUNT_CODE, consent: true}' |
    curl --fail-with-body -sS -X POST "$NOTIFY_ORIGIN/v1/apps/$APP_ID/subscriptions" \
      -H 'Content-Type: application/json' --data-binary @- |
    jq -er '.subscriptionToken'
)
```

第一条请求发送纯文本，第二条发送带课程参数的页面通知。两条请求各有独立的业务键，可以安全地原样重试。

```sh
curl -X POST "$NOTIFY_ORIGIN/v1/apps/$APP_ID/reminders" \
  -H "Authorization: Bearer $SUBSCRIPTION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"requestId":"focus-session-42-end","content":"这一轮专注结束了，休息一下。"}'

curl -X POST "$NOTIFY_ORIGIN/v1/apps/$APP_ID/reminders" \
  -H "Authorization: Bearer $SUBSCRIPTION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"requestId":"lesson-42-evening","content":"今晚的第 42 课可以练习了。","route":"pages/lesson/index","parameters":{"lessonId":"42"}}'
```

控制台列出最近 100 条提醒。状态包括排队、投递中、云端受理、用户打开、已取消、明确失败和受理待确认。进程重启后从 SQLite 接管任务，同一提醒在临时故障下最多尝试 4 次，沿用原消息 ID。云端受理与用户点击分别记录；设备是否实际展示需要真机观察。

### 从旧版升级

沿用原数据库和 `CREDENTIAL_KEY`，现有应用 ID、已生效的订阅令牌和排队通知继续有效，旧任务按创建时保存的文案和页面投递。旧版仍在等待确认的订阅需在更新后的应用内重新点击「开启提醒」。更新 SDK 后，`notify.remind({ content })` 会自动填写请求键。原先直接 POST 且省略 `requestId` 的客户端需要补上稳定的键，否则返回 HTTP 400。已有键的调用方继续沿用原值。

## 免费运营与后续定价

首发免费，每位开发者最多创建 **3 个应用**，每个 **UTC 自然月共用 1,000 条**。仅新建提醒按创建时间计入当月，每条计 1 次。用不同键成功创建两条提醒时占用 2 条。使用同一 `requestId` 重试成功的原请求，合计占用 1 条。订阅、退订、后台投递重试和点击回执均不额外计量。已取消或投递失败的提醒保留原计数。达到上限后新建提醒返回 429，已预约提醒继续投递。升级前已经累计的用量保留原值，历史额度不追溯调整。

极光采用应用级接入凭据，并在免费和付费服务之间区分推送频率及能力。OneSignal 提供免费档，Growth 起价为每月 19 美元，移动推送按活跃用户计量。信风推送首发按条计量，便于开发者在控制台预估消耗。[极光 REST API](https://docs.jiguang.cn/jpush/server/push/server_overview) · [OneSignal 定价](https://onesignal.com/pricing)

付费试点建议先测 **39 元/月、10,000 条/月** 的开发者套餐。此价格仅用于访谈与成本测算。观察实际客户的月度提醒量、失败重试、服务器和支持成本后再定价。当前版本只开放免费档，没有支付或自动扣费。

## 服务器部署

这是单服务器、持久磁盘的版本。Web 与投递 Worker 运行在同一 Node 进程，数据库使用 SQLite WAL。需要可写持久卷和持续运行的进程。

### GitHub Actions 发布到阿里云 ACR

[Publish Tradewind Image](https://github.com/sengmitnick/Tradewind/actions/workflows/publish-tradewind.yml) 在 `main` 上的源码、测试、镜像或生产 Compose 变更时运行，也可从 Actions 页面选择 `main` 手动运行，按需填写额外的版本标签。工作流先运行 Node.js 测试，随后构建并推送 `linux/amd64` 镜像，最后按 digest 拉取刚发布的镜像并检查 `/healthz`。

在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 设置 `ACR_USERNAME` 和 `ACR_PASSWORD`，账号需要有该镜像仓库的推送权限。目标为 `qinglion-registry.cn-hangzhou.cr.aliyuncs.com/sengclaw/tradewind`，每次发布产生 `main` 与 `sha-<短提交号>` 标签。成功运行的 Summary 提供可直接用于生产的 `TRADEWIND_IMAGE=…@sha256:…`。

### 在 Dokploy 使用已发布的镜像

1. 创建 Compose 应用，使用 [compose.production.yml](compose.production.yml) 作为 Raw Compose。若 ACR 为私有仓库，在 Dokploy 的镜像仓库配置中添加上述 ACR 主机和有拉取权限的凭据。
2. 在该应用的 **Environment** 填写下表中的五项并部署。可从 [.env.example](.env.example) 复制变量名。

   | 变量 | 应填写的值 |
   | --- | --- |
   | `TRADEWIND_IMAGE` | Actions Summary 给出的完整镜像引用，或带 `sha-<短提交号>` 标签的完整地址 |
   | `PUBLIC_ORIGIN` | 对外 HTTPS 域名，例如 `https://notify.example.com`，省略末尾斜杠 |
   | `WECHAT_APP_ID` | 微信开放平台中用于网页登录的**网站应用** AppID |
   | `WECHAT_APP_SECRET` | 同一微信网站应用的 AppSecret |
   | `CREDENTIAL_KEY` | 用于加密开发者 Rokid SK 的主密钥。首次部署运行 `openssl rand -base64 32`，保存并独立备份输出值；已有数据时沿用原密钥 |

3. 在 Domains 添加上述域名，选择服务 `notify`、容器端口 `4387`、路径 `/`，启用 HTTPS。微信开放平台授权回调域填写该网站域名，程序使用的回调地址是 `${PUBLIC_ORIGIN}/auth/wechat/callback`。
4. 访问正式域名下的 `/healthz` 检查服务。在同一 Compose 项目下更新镜像，保留 `notify_data` 卷和原主密钥。回退镜像时将 `TRADEWIND_IMAGE` 指回上一健康版本并重新部署。每个智能体自己的 Rokid SK 由开发者在应用控制台登记。

### 在服务器从源码构建

1. 准备正式 HTTPS 域名。在微信开放平台完成网站应用审核并配置授权回调域。回调地址为 `https://你的域名/auth/wechat/callback`。网站应用的微信 AppID 用于平台登录，区别于开发者在信风推送创建的通知应用。
2. 复制 `.env.example` 为 `.env`，设置 `PUBLIC_ORIGIN`（正式 HTTPS 源，无末尾斜杠）、`WECHAT_APP_ID`、`WECHAT_APP_SECRET` 和 `CREDENTIAL_KEY`。后者为 32 个随机字节的 Base64，示例文件中有生成命令。数据库与主密钥分别备份，更新服务时沿用原密钥。
3. 使用 Compose 启动。只将宿主机回环端口暴露给本机反向代理。转发域名全部路径到 `127.0.0.1:4387`，保留浏览器 Origin，启用 HTTPS。确认访问日志只记路径，不保存微信回调查询串、请求体或凭据。
4. 查看 `/healthz` 和容器状态。备份 `notify_data` 时可暂停服务后快照整个数据卷，或使用 SQLite 一致性备份。恢复时同时恢复对应的 `CREDENTIAL_KEY`。生产环境不启用模拟登录和模拟收件箱。

```sh
docker compose up -d --build
docker compose ps
```

也可在安装 Node.js 24+ 的服务器直接运行 `node --env-file=.env server.mjs` 并由进程管理器守护。默认仅监听本机，数据在仓库的 `data/notify.sqlite`。本地演示使用 `data/demo.sqlite`。容器中数据位于 `/app/data`。

### 正式联调

部署后用两个微信开发者账号和各自已发布的智能体，分别完成一次订阅、纯文本提醒、带页面的定时提醒、点击回跳和退订。核对眼镜显示的应用来源、回跳页面和后台点击状态，再验证一个应用退订后另一个应用的预约正常投递。首轮代码验证使用模拟微信与 Rokid 响应，真实扫码、浏览器视觉和眼镜展示留到部署后验收。
