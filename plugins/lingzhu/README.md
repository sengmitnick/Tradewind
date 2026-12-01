# 在灵珠使用信风推送

信风推送提供领号、预约、查询和取消四个工具，以及供「信风提醒」AIUI 调用的工作流工具。创建提醒时可以先领取请求 ID，用户确认后再用这个 ID 预约通知。用户随时可以查出自己的待发送提醒，选中一条取消。开发者在自己的灵珠工作流中配置 AIUI 智能体 ID 和 Rokid SK，眼镜用户无需登录信风或微信。

| 灵珠工具 | 开发者配置 | 本次调用的输入 | 成功返回 |
| --- | --- | --- | --- |
| `invokeReminderWorkflow` 接入信风提醒 | `agentId`、`developerSk`、当前会话 `accountId` | 开始节点的 `USER_INPUT` 绑定到 `question` | `reply` 正文 |
| `prepareReminder` 领取请求 ID | `agentId` | 可选 `operationId` | `requestId` |
| `scheduleReminder` 预约通知 | 同一 `agentId`、所属开发者的 `developerSk` | `requestId`、`accountId`、`content`；可选 `sendAt`、`route`、`parameters` | `id`、`status`、`sendAt`、`requestId` |
| `listReminders` 查询通知 | `agentId`、私有请求头 `developerSk` | 可选 `accountId`、`status`、`limit`、`cursor` | `items`、`nextCursor` |
| `cancelReminder` 取消通知 | `agentId`、`developerSk` | 当前会话的 `accountId`、用户选中通知的 `id` | `id`、`status`、`sendAt` |

## 导入和试运行

1. 在灵珠资源库新建或编辑云侧插件「信风推送」，服务地址填 `https://tradewind.sengclaw.com`。在导入编辑器左栏粘贴 [ai_plugin.json](ai_plugin.json)，右栏粘贴 [openapi.yaml](openapi.yaml)，然后保存。自行部署时，从自己的服务下载 `/plugins/lingzhu/ai_plugin.json` 和 `/plugins/lingzhu/openapi.yaml`，YAML 中的域名随 `PUBLIC_ORIGIN` 生成。
2. 打开 **prepareReminder → 试运行**，填写 AIUI 智能体的 `agentId` 后运行。复制结果中的 `requestId`。只试这一步就可以取得编号，收件人和开发者 SK 均可留到预约时再配置。
3. 打开 **scheduleReminder → 试运行**，粘贴前一步的 `requestId`，填写同一 `agentId`、该开发者的 `developerSk`、自己的 Rokid `accountId` 和一条提醒文案。使用当前账号的 `getProfile().accountId` 即可，`code` 为空也可预约。关闭「保存调试结果为工具使用示例」，再运行。返回 `queued` 表示已入队，眼镜收到通知后才完成真机投递验证。

4. 预约未来的提醒时，`sendAt` 填带时区的 ISO 8601 时间。省略该字段即可立即投递。需要点开通知跳转页面时，再填写 `route` 和可选的页面 `parameters`。

5. 打开 **listReminders → 试运行**。将同一开发者的 SK 填入请求头 `developerSk`，查询参数填写同一组 `agentId` 和 `accountId`。关闭「保存调试结果为工具使用示例」后运行，在 `items` 中用 `requestId` 找到上一步预约的提醒。

工作流可直接引用 `get_account_info.accountId`。预约和查询工具都支持原始账号 ID，也兼容灵珠多包一层 JSON 双引号的字符串，并保留 ID 的大小写。空账号、引号残缺或重复包裹会返回 `400 invalid_account_id`。同一预约用两种写法重试时复用原通知 ID。

插件级鉴权选「无」。预约、查询和取消节点都将 `developerSk` 绑定到同一个私有密钥变量。预约和取消通过 JSON 请求体传递，查询通过 HTTP 请求头传递。对外分发的工作流模板将密钥值留空，由使用者填自己的 SK。

## 按智能体或收件账号查询

已有 HTTP 客户端仍可使用旧请求头 `X-Developer-SK`。在灵珠工作流中，查询节点应显示 `developerSk`。

开发者在私有工作流中按 `agentId` 查询整个智能体，省略 `accountId`。要查询某一位收件人的通知，再传入该人的 `accountId`。在面向眼镜用户的工作流里，将 `accountId` 绑定到可信的当前会话；账号缺失时停止查询。整应用的查询入口仅供开发者使用。

```http
GET /v2/lingzhu/reminders?agentId=YOUR_AGENT_ID&accountId=YOUR_ACCOUNT_ID&status=queued
developerSk: YOUR_ROKID_SK
```

`status` 留空或省略时返回所有状态，也可以指定其中一个值。

| `status` | 含义 |
| --- | --- |
| `queued` | 待发送，包括排队等待重试的通知 |
| `sending` | 正在投递 |
| `sent` | Rokid 云端已受理 |
| `opened` | 用户已打开通知 |
| `failed` | 投递失败 |
| `uncertain` | 投递结果待确认 |
| `cancelled` | 已取消 |

`items` 按创建时间从新到旧排列。每页默认 50 条，可以用 `limit` 调整为 1 到 100 条。若 `nextCursor` 非空，将它作为下一次查询的 `cursor`，同时沿用原有的智能体、收件人和状态筛选条件。读到空字符串即为最后一页。

## 从待发送列表取消一条提醒

1. 用户说“看看还有哪些提醒没发”时，调用 `listReminders`，将 `accountId` 绑定到当前会话，将 `status` 固定为 `queued`。展示每条通知的 `content` 和 `sendAt`，保留对应的 `id`。
2. 对 `canCancel` 为 `true` 的提醒提供取消操作。明确投递失败、正在排队重试的提醒仍可取消。之前的投递结果不明时，`canCancel` 为 `false`。
3. 用户选中并确认后，调用 `cancelReminder`，传入同一智能体、当前账号和选中项的 `id`。返回 `status: cancelled` 即表示已取消。重复取消返回同一结果。

```http
POST /v2/lingzhu/cancel
Content-Type: application/json

{"agentId":"YOUR_AGENT_ID","developerSk":"YOUR_ROKID_SK","accountId":"YOUR_ACCOUNT_ID","id":"SELECTED_REMINDER_ID"}
```

若用户选择后投递已开始，取消会返回 `409 cannot_cancel`。重新查询列表并显示最新状态即可。若返回 404，请核对账号、智能体和所选通知 ID。

## 接入「信风提醒」AIUI

「两小时后提醒我交报名表」「有哪些提醒」「取消交报名表那条」由眼镜应用处理。应用从语音取得文案和时间，根据实际查询结果处理重名选择和取消确认，再用 `invokeAgentApi` 把结构化请求发给灵珠。[配套 AIUI 应用](https://github.com/sengmitnick/tradewind-todo)

### 连接工作流

部署提供 `/v2/lingzhu/workflow` 的信风推送版本后，在灵珠更新上面的插件 JSON 和 OpenAPI YAML，检查工具列表中有 **invokeReminderWorkflow**。可以为 AIUI 建立独立工作流，保留之前通过工具试运行的工作流。

```text
开始 → get_account_info → invokeReminderWorkflow → 结束
```

| 工作流位置 | 绑定 |
| --- | --- |
| 工具输入 `question` | 开始节点的 `USER_INPUT`，类型 String，原样传入 |
| 工具输入 `accountId` | 灵珠账号工具 `get_account_info.accountId` |
| 工具输入 `agentId` | 私有配置，填接收通知的 **AIUI 应用智能体 ID** |
| 工具输入 `developerSk` | 私有配置，填该应用开发者的 Rokid SK |
| 结束节点 | 选择「返回文本」，变量 `output` 引用 `invokeReminderWorkflow.reply`，回答内容只填 `{{output}}`，开启流式输出 |

发布工作流，并在专供该应用调用的外层灵珠智能体上绑定和发布它。把**外层灵珠智能体的 Bot ID** 填入 AIUI 的本地配置 `workflowAgentId`。SK 只保存在灵珠的私有配置，试运行时关闭「保存调试结果为工具使用示例」。代码库和分发模板使用占位符。首次设置应先在工作流编辑器里确认开始节点唯一的下游是取账号，再进协议工具。旧演示工作流可能将未识别输入当作通知文案。

### 输入与回包

应用首次连接会发送一条纯文本 `查询`。工具对这条精确匹配的请求仅返回能力标记。AIUI 收到的结束正文应包含两行：

```text
TRADEWIND_RESULT
{"protocol":"tradewind-reminders-v1"}
```

后续 `body.question` 均是下表字段构成的一个 JSON 字符串。工具使用服务端配置的智能体及当前会话账号。若请求也包含 `accountId`，它必须与会话账号相符。账号缺失、身份不符、格式错误或未知操作均返回错误。

| op | 应用传入的业务字段 | 标记下一行的 JSON |
| --- | --- | --- |
| `prepare` | 本次提醒唯一的 `operationId`，重试沿用原值 | `{requestId}` |
| `schedule` | `accountId,requestId,content,sendAt`，发送时间带时区；有跳转需求时支持 `route,parameters` | `{id,status,sendAt,requestId}` |
| `list` | `accountId,limit`，首请求省略 `cursor`；后续传上一页非空的 `nextCursor` | `{items,nextCursor}` |
| `cancel` | `accountId,id`，使用当前用户确认的提醒 ID | `{id,status,sendAt}`，成功时 `status` 为 `cancelled` |

查看全部历史与待提醒时，应用读取当前账号所有状态，翻页至 `nextCursor` 为空，再按提醒时间展示。列表中的 `accountId`、`status` 和 `canCancel` 都来自云端。只有返回 `items: []` 且 `nextCursor: ""` 才代表这一页确实为空。执行取消时会再次检查状态，若同时开始投递，返回 `{"error":"cannot_cancel"}`。失败回包的 `error` 出现在同一个 `TRADEWIND_RESULT` 标记之后；网络中断可能没有回包。预约响应丢失时沿用相同的 `requestId`、文案、收件人和原定发送时间重试。

### 演示前验证

1. 在新工作流试运行输入纯文本 `查询`，确认收到上述能力标记。该调用不会入队。
2. 输入 `{"op":"list","limit":1}`，用当前真实账号核对一条已知提醒和它的状态。有下一页时，在下一次请求带上返回的游标。
3. 用临时生成的全新 UUID 当 `id`，输入 `{"op":"cancel","id":"<全新 UUID>"}`。应返回 `reminder_not_found`，账号原有提醒记录保持原状。这一步验证错误回包。
4. 在眼镜说「两分钟后提醒我交报名表」，确认真实预约后说「我有哪些提醒」。记下时间和内容，再说「取消交报名表的提醒」，确认后在历史里查看其最新状态。另建一条用于等待投递，核对眼镜实际收到的通知。
