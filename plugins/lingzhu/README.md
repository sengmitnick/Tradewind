# 在灵珠使用信风推送

信风推送提供领号、预约、查询三个工具。创建待办时可以先领取请求 ID。用户在应用里确认提醒后，再用这个 ID 预约通知。查询可独立调用。开发者在自己的灵珠工作流中配置 AIUI 智能体 ID 和 Rokid SK，眼镜用户无需登录信风或微信。

| 灵珠工具 | 开发者配置 | 本次调用的输入 | 成功返回 |
| --- | --- | --- | --- |
| `prepareReminder` 领取请求 ID | `agentId` | 可选 `operationId` | `requestId` |
| `scheduleReminder` 预约通知 | 同一 `agentId`、所属开发者的 `developerSk` | `requestId`、`accountId`、`content`；可选 `sendAt`、`route`、`parameters` | `id`、`status`、`sendAt`、`requestId` |
| `listReminders` 查询通知 | `agentId`、私有请求头 `developerSk` | 可选 `accountId`、`limit`、`cursor` | `items`、`nextCursor` |

## 导入和试运行

1. 在灵珠资源库新建或编辑云侧插件「信风推送」，服务地址填 `https://tradewind.sengclaw.com`。在导入编辑器左栏粘贴 [ai_plugin.json](ai_plugin.json)，右栏粘贴 [openapi.yaml](openapi.yaml)，然后保存。自行部署时，从自己的服务下载 `/plugins/lingzhu/ai_plugin.json` 和 `/plugins/lingzhu/openapi.yaml`，YAML 中的域名随 `PUBLIC_ORIGIN` 生成。
2. 打开 **prepareReminder → 试运行**，填写 AIUI 智能体的 `agentId` 后运行。复制结果中的 `requestId`。只试这一步就可以取得编号，收件人和开发者 SK 均可留到预约时再配置。
3. 打开 **scheduleReminder → 试运行**，粘贴前一步的 `requestId`，填写同一 `agentId`、该开发者的 `developerSk`、自己的 Rokid `accountId` 和一条提醒文案。使用当前账号的 `getProfile().accountId` 即可，`code` 为空也可预约。关闭「保存调试结果为工具使用示例」，再运行。返回 `queued` 表示已入队，眼镜收到通知后才完成真机投递验证。

4. 预约未来的提醒时，`sendAt` 填带时区的 ISO 8601 时间。省略该字段即可立即投递。需要点开通知跳转页面时，再填写 `route` 和可选的页面 `parameters`。

5. 打开 **listReminders → 试运行**。将同一开发者的 SK 填入请求头 `developerSk`，查询参数填写同一组 `agentId` 和 `accountId`。关闭「保存调试结果为工具使用示例」后运行，在 `items` 中用 `requestId` 找到上一步预约的提醒。

工作流可直接引用 `get_account_info.accountId`。预约和查询工具都支持原始账号 ID，也兼容灵珠多包一层 JSON 双引号的字符串，并保留 ID 的大小写。空账号、引号残缺或重复包裹会返回 `400 invalid_account_id`。同一预约用两种写法重试时复用原通知 ID。

插件级鉴权选「无」。预约和查询节点都将 `developerSk` 绑定到同一个私有密钥变量。预约通过 JSON 请求体传递，查询通过 HTTP 请求头传递。对外分发的工作流模板将密钥值留空，由使用者填自己的 SK。

## 按智能体或收件账号查询

已有 HTTP 客户端仍可使用旧请求头 `X-Developer-SK`。在灵珠工作流中，查询节点应显示 `developerSk`。

开发者在私有工作流中按 `agentId` 查询整个智能体，省略 `accountId`。要查询某一位收件人的通知，再传入该人的 `accountId`。在面向眼镜用户的工作流里，将 `accountId` 绑定到可信的当前会话；账号缺失时停止查询。整应用的查询入口仅供开发者使用。

```http
GET /v2/lingzhu/reminders?agentId=YOUR_AGENT_ID&accountId=YOUR_ACCOUNT_ID
developerSk: YOUR_ROKID_SK
```

`items` 包含排队中、已发送等所有状态的通知，最近创建的排在前面。每页默认 50 条，可以用 `limit` 调整为 1 到 100 条。若 `nextCursor` 非空，将它作为下一次查询的 `cursor`，同时沿用原有的 `agentId` 和收件人范围。读到空字符串即为最后一页。

## 接到信风待办

AIUI 应用中配置**承载工作流的灵珠智能体 ID**，插件节点的 `agentId` 填**接收通知的 AIUI 应用的智能体 ID**。「信风待办」从当前会话的 `getProfile()` 读取 `accountId`。领取请求 ID 和预约通知都无需手机号、`code` 或 `consent` 字段。[配套 AIUI 应用](https://github.com/sengmitnick/tradewind-todo)

1. **解析应用输入。** 两次 `invokeAgentApi` 调用的 `body.question` 均为 JSON 字符串。工作流开始节点的 `USER_INPUT` 传入 Python 代码节点的 `input`，节点声明字符串输出 `op`、`operationId`、`requestId`、`accountId`、`content`、`sendAt`。示例应用会传入明确的发送时间。

   ```python
   import json

   async def main(args):
       data = json.loads(args.params["input"])
       if data.get("op") not in ("prepare", "schedule"):
           raise ValueError("unknown_operation")
       return {k: data.get(k, "") for k in (
           "op", "operationId", "requestId", "accountId", "content", "sendAt"
       )}
   ```

2. **按操作选择工具。** 当 `op` 为 `prepare`，调用 `prepareReminder`，`agentId` 用固定配置，`operationId` 取应用保存的待办 ID。若工作流不使用待办 ID，可省略整个可选字段。应用保存返回的 `requestId`。
3. **用户确认后预约。** 当 `op` 为 `schedule`，调用 `scheduleReminder`。`agentId` 和 `developerSk` 用开发者配置，其他值来自该次提醒。`accountId` 决定收件人，私有演示工作流可以固定绑定本人的测试账号。面向多用户开放的工作流应从可信的当前会话绑定收件人，避免对话模型或用户输入任意指定收件人。
4. **返回工具结果。** 给两个分支分别接 Python 代码节点，各声明一个字符串输出 `reply`。领取分支仅映射 `requestId`，预约分支映射 `id,status,sendAt,requestId`。工具执行成功后按下例输出，失败则走节点失败出口。

   ```python
   import json

   async def main(args):
       return {"reply": "TRADEWIND_RESULT\n" + json.dumps(dict(args.params), ensure_ascii=False)}
   ```

5. 两个分支接同一个汇总节点。添加可选字符串输入 `prepared`、`scheduled`，分别引用两个分支的 `reply`。结束节点选择「返回文本」，正文填 `{{output}}`，变量引用汇总节点的 `output` 并开启流式输出。发布工作流后，通过绑定它的外层灵珠智能体调用。

   ```python
   async def main(args):
       reply = args.params.get("prepared") or args.params.get("scheduled")
       if not reply:
           raise ValueError("missing_tool_result")
       return {"output": reply}
   ```

## 演示与重试

打开「信风待办」，单击预约「30 秒后把分享资料发给大家」。看到「提醒已预约」后退出应用，等到约定时间查看眼镜通知。

模拟网络重试时，沿用同一请求 ID、收件人、文案及原发送时间，预约工具会返回同一条记录。若首次领取 ID 时丢了响应，同一智能体用原 `operationId` 再次领取即可。每条新待办使用自己的 `operationId`。
