# 信风推送 · AIUI Notify

为没有自建后端的 AIUI 应用托管 Rokid 眼镜通知。开发者用微信登录，填写应用名称、Rokid 智能体 ID 和开发者 SK，获得平台 App ID。用户在应用内开启提醒后，眼镜端通过一次 HTTPS POST 完成订阅。此后，应用可以逐条指定通知文案、发送时间和可选的跳转页面。应用退出后仍由信风推送按时投递。

## 周末分享 · 信风待办

[灵珠插件及工作流配置](plugins/lingzhu/) · [信风待办 AIUI 示例](https://github.com/sengmitnick/tradewind-todo)

灵珠插件无需微信登录。第一步用 AIUI 智能体 ID 领取 `requestId`，可以在用户确认前调用。用户在待办应用中确认提醒后，第二步才提交当前 Rokid 账号 ID、文案和发送时间。开发者将 Rokid SK 配置在自己的预约节点中。同一条待办重试时使用原 `requestId`。

`listReminders` 可随时查询通知。开发者在私有查询节点配置 `developerSk` 请求头，传 `agentId` 查看整个智能体。用户查看自己的待发送提醒时，将 `accountId` 绑定到当前账号，并传 `status=queued`。用户从列表选中一条 `canCancel` 为 `true` 的提醒并确认后，将该条的 `id` 传给 `cancelReminder`。返回 `cancelled` 表示取消成功。

## 启动

使用 Node.js 24+ 和 PostgreSQL。先为本地演示创建数据库，下例假定本机 PostgreSQL 已启动，并允许当前用户创建和连接数据库。

```sh
npm ci
createdb tradewind_demo
DATABASE_URL=postgresql://localhost/tradewind_demo npm run demo
```

在本机打开 `http://127.0.0.1:4387`，进入本地演示并创建应用，在应用详情选择「本地试送」。可模拟订阅、即时试送、定时、取消和退订。带页面的提醒还能从模拟收件箱打开并记录回执。演示使用独立数据库和模拟身份，所有通知留在本机。退出演示后再次登录会创建一位新的演示开发者。演示库与正式库必须分开，服务启动时会检查库的用途。

测试使用单独的连接串。每项数据库测试在测试库内创建和清理临时 schema，测试账号需要建 schema 的权限。

```sh
createdb tradewind_test
TEST_DATABASE_URL=postgresql://localhost/tradewind_test npm test
```

## 开发者配置

| 创建应用时填写 | 用途 |
| --- | --- |
| 应用名称 | 展示在本人的开发者控制台 |
| **Rokid 智能体 ID** | 必填，填写已发布智能体的实际 ID。每次发送写入 `message.agent_id`。创建后固定 |
| Rokid 开发者 SK | 生产环境必填，属于该智能体的开发者账号。平台加密保存，支持轮换 |

保存后平台生成公开的 `app_…` **App ID**，用于定位信风推送中的应用配置。Rokid 智能体 ID 决定通知来源。开发者可在控制台修改应用名称和轮换 SK，SK 始终由平台服务端使用。

## AIUI 应用接入

1. AIUI Studio 的「Rokid 账号信息」仅在应用读取手机号时才需勾选。信风订阅使用当前账号 ID 和一次性校验码。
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

控制台列出最近 100 条提醒。状态包括排队、投递中、云端受理、用户打开、已取消、明确失败和受理待确认。进程重启后从 PostgreSQL 恢复待投递任务，同一提醒在临时故障下最多尝试 4 次，沿用原消息 ID。云端受理与用户点击分别记录；设备是否实际展示需要真机观察。

### 从旧版升级

首次部署直接配置 PostgreSQL。已有 v0.1/v0.2 正式 SQLite 数据时，停掉旧服务并备份数据库和原 `CREDENTIAL_KEY`。在源码目录执行 `npm ci`，将 `DATABASE_URL` 指向一个空的 PostgreSQL 数据库，设置原 `CREDENTIAL_KEY`，运行以下命令，再用同一组变量启动新服务。

```sh
node --env-file=.env scripts/import-sqlite.mjs /path/to/notify.sqlite
```

导入以只读方式打开源库，账户、加密 SK、已生效的订阅令牌、提醒 ID、投递状态和已用额度写入同一个 PostgreSQL 事务。目标库已有业务数据或密钥不匹配时终止导入。旧版仍在等待确认的用户需要在应用内重新点击「开启提醒」。直接 POST 的客户端须提供稳定的 `requestId`，SDK 会自动填写。

## 免费运营与后续定价

首发免费，每位开发者最多创建 **3 个应用**，每个 **UTC 自然月共用 1,000 条**。仅新建提醒按创建时间计入当月，每条计 1 次。用不同键成功创建两条提醒时占用 2 条。使用同一 `requestId` 重试成功的原请求，合计占用 1 条。订阅、退订、后台投递重试和点击回执均不额外计量。已取消或投递失败的提醒保留原计数。达到上限后新建提醒返回 429，已预约提醒继续投递。升级前已经累计的用量保留原值，历史额度不追溯调整。

极光采用应用级接入凭据，并在免费和付费服务之间区分推送频率及能力。OneSignal 提供免费档，Growth 起价为每月 19 美元，移动推送按活跃用户计量。信风推送首发按条计量，便于开发者在控制台预估消耗。[极光 REST API](https://docs.jiguang.cn/jpush/server/push/server_overview) · [OneSignal 定价](https://onesignal.com/pricing)

付费试点建议先测 **39 元/月、10,000 条/月** 的开发者套餐。此价格仅用于访谈与成本测算。观察实际客户的月度提醒量、失败重试、服务器和支持成本后再定价。当前版本只开放免费档，没有支付或自动扣费。

## 服务器部署

网站、通知 API 和定时投递运行在同一个常驻 Node 进程。服务使用 `DATABASE_URL` 连接 PostgreSQL。首次启动自动建表，应用账号需要能在目标 schema 内创建表和索引。应用数据和投递队列均由 PostgreSQL 持久化，备份时同时保管数据库备份与对应的 `CREDENTIAL_KEY`。

### 在 Dokploy 创建 Web 应用

1. 创建 **Application**，在 **General** 选择 **Docker** 镜像源，在 **Docker Image** 填入 `qinglion-registry.cn-hangzhou.cr.aliyuncs.com/sengclaw/tradewind:latest`。私有 ACR 的 Registry URL 为 `qinglion-registry.cn-hangzhou.cr.aliyuncs.com`，配置有拉取权限的用户名和密码。
2. 在 **Environment** 填写下列三项即可运行灵珠插件。数据库连接串使用 Web 容器可以访问的主机名，例如 Dokploy PostgreSQL 服务的内部主机名。将用户名和密码中的特殊字符做 URL 编码，并按数据库提供方的要求保留 TLS 连接参数。

   ```dotenv
   DATABASE_URL=postgresql://tradewind:CHANGE_ME@postgres-host:5432/tradewind
   PUBLIC_ORIGIN=https://notify.example.com
   CREDENTIAL_KEY=首次部署时生成的Base64密钥
   ```

   开发者自己的 Rokid SK 在灵珠里配置。启用网站的微信控制台时，可另加 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET`。

   运行 `openssl rand -base64 32` 生成主密钥并独立备份。后续更新和恢复沿用原值，开发者在控制台登记的 Rokid SK 由该密钥加密。
3. 在 **Domains** 添加正式域名，容器端口填 `4387`，路径填 `/`，启用 HTTPS。`PUBLIC_ORIGIN` 填该 HTTPS 地址，省略末尾斜杠。启用微信登录时，在微信开放平台的网站应用配置中将授权回调域设为该域名，程序使用的回调地址为 `${PUBLIC_ORIGIN}/auth/wechat/callback`。
4. 部署后访问 `/healthz`，服务能查询 PostgreSQL 时返回 `{"ok":true}`。后续发布成功后，重新部署即可拉取新的 `latest` 镜像。

### 队列管理与调试通知

在 Dokploy 的 **Environment** 增加 `ADMIN_TOKEN`，用 `openssl rand -hex 32` 生成独立的管理令牌，保存后重新部署。管理员打开 `${PUBLIC_ORIGIN}/admin`（首页也有「队列管理」入口），输入令牌即可查看所有应用的队列，包括灵珠插件和 SDK 提交的提醒。留空时管理后台关闭。令牌仅交给平台运维人员，网站微信登录、开发者 SK 和设备订阅令牌各自使用原来的入口。

1. 在待投递列表按应用、智能体和脱敏的接收账号定位一条提醒，查看预约时间与投递状态。
2. 选中该提醒，填写调试文案，核对目标和预览后确认。平台向同一应用、同一有效订阅创建一条独立的即时纯文本通知。调试不占用开发者额度，原提醒继续按原时间和内容投递。
3. 在调试记录中刷新查看结果。每次确认最多向 Rokid 发起一次投递；「云端已受理」表示 Rokid 已接受消息。若结果待确认，可先查看设备，避免重复打扰接收人。

### GitHub Actions 发布到阿里云 ACR

[Publish Tradewind Image](https://github.com/sengmitnick/Tradewind/actions/workflows/publish-tradewind.yml) 在 `main` 上的服务代码、依赖、测试或镜像配置变更时运行，也可手动运行并填写版本标签。工作流使用临时 PostgreSQL 运行测试，随后构建并推送 `linux/amd64` 镜像，再拉取 `latest`，核对其 digest 与本次构建一致，启动容器检查连接了 PostgreSQL 的 `/healthz`。

在 GitHub 的 **Settings → Secrets and variables → Actions → Repository secrets** 设置 `ACR_USERNAME` 和 `ACR_PASSWORD`，账号需要对镜像仓库有推送权限。每次发布都会更新部署使用的 `latest` 标签，并保留 `main` 和 `sha-<短提交号>` 供已有部署和版本回退使用。

### 其他部署方式

- **Raw Compose** 可使用 [compose.production.yml](compose.production.yml)。默认拉取 `latest`。需要固定版本时可用 `TRADEWIND_IMAGE` 指定完整镜像引用。
- **从源码构建** 可复制 [.env.example](.env.example) 为 `.env`，填入连接信息和对应入口的凭据，运行 `docker compose up -d --build`。通过反向代理将正式域名转发到 `127.0.0.1:4387`。
- **直接运行 Node** 可在源码目录执行 `npm ci --omit=dev` 和 `npm start`，用进程管理器守护 Web 和定时投递进程。

### 正式联调

部署后用两个微信开发者账号和各自已发布的智能体，分别完成一次订阅、纯文本提醒、带页面的定时提醒、点击回跳和退订。核对眼镜显示的应用来源、回跳页面和后台点击状态，再验证一个应用退订后另一个应用的预约正常投递。首轮代码验证使用模拟微信与 Rokid 响应，真实扫码、浏览器视觉和眼镜展示留到部署后验收。
