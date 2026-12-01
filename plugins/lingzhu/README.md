# 在灵珠使用信风推送

在「信风待办」里选一件事和一个时间，点「提醒我」，退出应用后由信风推送向本人的眼镜投递。开发者在自己的灵珠工作流里配置已发布的 AIUI 智能体 ID 和该智能体所属账号的 Rokid SK，即可使用两个工具。用户使用眼镜上的 Rokid 账号授权，无需微信登录。

## 在资源库创建插件

1. 服务地址为 `https://tradewind.sengclaw.com`。自行部署时，可访问本机部署域名下的 `/healthz` 确认返回 `{"ok":true}`。
2. 在自己的灵珠空间，新建云端 API 插件「信风推送」。服务地址填上一步的 HTTPS 地址。打开 JSON / YAML 编辑器，左栏粘贴 [ai_plugin.json](ai_plugin.json)，右栏粘贴 [openapi.yaml](openapi.yaml)。部署后的 `/plugins/lingzhu/ai_plugin.json` 和 `/plugins/lingzhu/openapi.yaml` 也提供这两份文件。仓库版 YAML 已填写信风官方域名。自行部署时，使用部署实例提供的 YAML，服务会自动填入该实例的 `PUBLIC_ORIGIN`。
3. 保存后核对两个工具及输入输出字段，然后在演示工作流中添加插件节点。插件级鉴权选择「无」，私有准备节点的 `developerSk` 绑定开发者自己的 SK。若空间提供密钥变量，优先引用密钥；仅支持固定值时，在权限受控的私有工作流中设置，并限制调试记录和工作流副本的访问。分发给他人的模板保留空值，让使用者填自己的 SK。

| 插件工具 | 由开发者预设 | 运行时输入 | 成功返回 |
| --- | --- | --- | --- |
| `prepareReminder` | `agentId`、`developerSk` | 当前眼镜的 `accountId`、一次性 `code`、确认后的 `consent:true`，以及可选的 `operationId` | `ticket`、`requestId` |
| `scheduleReminder` | 同一个 `agentId` | `ticket`、`content`、可选的 `sendAt` | `id`、`status`、`sendAt`、`requestId` |

两个工具成功时都返回 HTTP 200。新建提醒的状态为 `queued`。Rokid SK 只在准备时通过 HTTPS 提交，信风服务为后台投递加密保存。

## 接到「信风待办」

眼镜只需配置**承载工作流的外层灵珠智能体 ID**。插件两个节点中固定的 **AIUI 智能体 ID** 指向显示这条通知的应用。在 AIUI Studio 声明「Rokid 账号信息」权限并发布，用户在 Rokid AI App 勾选开发者的三方服务授权。待办确认后，应用通过 `getProfile()` 获取本人账号与校验码。[配套 AIUI 应用](https://github.com/sengmitnick/tradewind-todo) · [Rokid 账号授权文档](https://github.com/yodaos-project/AIUI/blob/main/documentation/0-guide/account/authorization.md)

应用对同一外层智能体调用两次 `invokeAgentApi`。每次的 `body.question` 是一个 JSON 字符串。工作流使用代码节点解析它，通过条件分支运行对应工具。将原始请求直接送入工作流，避免在对话模型中转述校验码、票据或改变通知时间。

1. **开始 → 解析**。新建 Python 代码节点，输入 `input` 引用 `开始.USER_INPUT`。声明字符串输出 `op`、`accountId`、`code`、`operationId`、`ticket`、`content`、`sendAt` 和布尔输出 `consent`。示例固定发送具体时间，工作流可使用下列代码。

   ```python
   import json

   async def main(args):
       request = json.loads(args.params["input"])
       op = request.get("op")
       if op not in ("prepare", "schedule"):
           raise ValueError("unknown_operation")
       keys = ["accountId", "code", "operationId", "ticket", "content", "sendAt"]
       result = {key: request.get(key, "") for key in keys}
       result["op"] = op
       result["consent"] = request.get("consent") is True
       return result
   ```

2. **解析 → 选择器**。当 `op` 等于 `prepare`，调用 `prepareReminder`。将 `agentId` 和 `developerSk` 绑定为私有节点配置，`accountId`、`code`、`consent`、`operationId` 引用解析节点的同名字段。示例始终传入待办 ID 作为 `operationId`。如果自己的应用没有业务 ID，可在工具节点省略整个可选字段。
3. 当 `op` 等于 `schedule`，调用 `scheduleReminder`。`agentId` 绑定同一配置，`ticket`、`content`、`sendAt` 引用解析输出。应用在两次调用之间保存第一步返回的票据，再提交第二步。即时推送可在自己的工具调用中省略 `sendAt`，定时推送传带时区的绝对时间。
4. **返回工具结果**。给两个工具分支分别接一个 Python 代码节点，输入全部映射为工具成功响应的同名字段。准备分支映射 `ticket,requestId`，投递分支映射 `id,status,sendAt,requestId`。两个节点都声明一个字符串输出 `reply` 并使用下列代码。工具执行失败时走节点失败出口或终止运行，只在工具真实成功后返回这些字段。

   ```python
   import json

   async def main(args):
       return {"reply": "TRADEWIND_RESULT\n" + json.dumps(dict(args.params), ensure_ascii=False)}
   ```

5. 两个分支接同一个**汇总**代码节点。添加两个可选字符串输入 `prepared`、`scheduled`，分别引用上述两个节点的 `reply`，输出 `output` 为字符串。结束节点设置为「返回文本」，变量 `output` 引用汇总输出，正文填 `{{output}}` 并开启流式输出。发布工作流后，通过绑定它的外层智能体验证。

   ```python
   async def main(args):
       reply = args.params.get("prepared") or args.params.get("scheduled")
       if not reply:
           raise ValueError("missing_tool_result")
       return {"output": reply}
   ```

## 分享当天的走查

用演示眼镜和已授权的 Rokid 账号，打开信风待办，单击预约「30 秒后把分享资料发给大家」。先看应用显示的预约时间，再退出应用等眼镜收到通知。这个例子投递纯文本。录屏和投屏时只展示应用和通知，保留填有 SK、短效票据的私有节点在后台。

演示重试时，在票据有效期内用同一 `ticket`、同一文案及原发送时间再次提交，两次应返回同一个 `id`。票据十分钟失效后，待办可重新获取本人校验码，用原 `operationId` 取新票据再提交。应用在第一次尝试前固定待办 ID 与绝对发送时间即可。新待办使用自己的 ID，即使文案相同也可独立提醒。
