# 在灵珠使用信风推送

信风推送已上架灵珠插件市场，可以为当前 Rokid 账号创建即时或定时提醒、查询投递状态、取消待发送的提醒。

1. **找到插件。** 打开灵珠平台的「插件」，搜索 **信风推送**，选择作者为 **张润胜** 的插件。[打开灵珠插件市场](https://rizon.rokid.com/explore/plugin)
2. **接到工作流。** 在自己的灵珠工作流中添加所需的插件工具。将接收通知的 AIUI 智能体 ID 填入 `agentId`，将所属开发者的 Rokid SK 保存在私有配置里，绑定到 `developerSk`。收件人 `accountId` 引用灵珠 `get_account_info` 返回的当前账号。
3. **发一条提醒。** 用「领取请求 ID」的输出预约提醒，用户确认后提交文案和发送时间。同一次预约重试时沿用原编号。时间留空即为即时提醒，需要点开指定页面时再填写页面路径。

在「信风提醒」示例里，可以说「两分钟后提醒我发资料」，确认后退出应用，等眼镜收到通知。也可以问「我有哪些提醒」，选中一条待发送提醒并确认取消。[查看 AIUI 示例](https://github.com/sengmitnick/tradewind-todo)

<details>
<summary>维护「信风提醒」示例时的工作流配置</summary>

示例使用同一个市场插件中的 `invokeReminderWorkflow` 工具。工作流依次连接「开始」、`get_account_info`、`invokeReminderWorkflow`、「结束」。

| 位置 | 配置 |
| --- | --- |
| `question` | 引用开始节点的 `USER_INPUT`，原样转发 |
| `accountId` | 引用 `get_account_info.accountId` |
| `agentId`、`developerSk` | 在私有节点中配置 AIUI 智能体 ID 与该开发者的 SK |
| 结束节点 | 选择「返回文本」，将 `output` 绑定到工具的 `reply`，输出 `{{output}}` 并开启流式输出 |

发布工作流并绑定到调用它的灵珠智能体，再发布智能体。将该灵珠智能体的 Bot ID 填入示例配置的 `workflowAgentId`。首次连接时，示例发送纯文本「查询」，预期输出为两行：

```text
TRADEWIND_RESULT
{"protocol":"tradewind-reminders-v1"}
```

示例的 `prepare`、`schedule`、`list`、`cancel` 命令及对应回包见[应用与工作流协议](https://github.com/sengmitnick/tradewind-todo#页面与工作流如何配合)。

</details>
