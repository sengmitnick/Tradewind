# 在灵珠使用信风推送

信风推送已上架灵珠插件市场，可以为当前 Rokid 账号创建即时或定时提醒、查询投递状态、取消待发送的提醒。

1. **找到插件。** 打开灵珠平台的「插件」，搜索 **信风推送**，选择作者为 **张润胜** 的插件。[打开灵珠插件市场](https://rizon.rokid.com/explore/plugin)
2. **接到工作流。** 在自己的灵珠工作流中添加所需的插件工具。将接收通知的 AIUI 智能体 ID 填入 `agentId`，将所属开发者的 Rokid SK 保存在私有配置里，绑定到 `developerSk`。收件人 `accountId` 引用灵珠 `get_account_info` 返回的当前账号。
3. **发一条提醒。** 用「领取请求 ID」的输出预约提醒，用户确认后提交文案和发送时间。同一次预约重试时沿用原编号。时间留空即为即时提醒，需要点开指定页面时再填写页面路径。

在「信风提醒」示例里，可以说「两分钟后提醒我发资料」，确认后退出应用，等眼镜收到通知。也可以问「我有哪些提醒」，选中一条待发送提醒并确认取消。[查看 AIUI 示例](https://github.com/sengmitnick/tradewind-todo)

## 从工作流调用市场工具

仓库中的插件导入包版本为 `3.0.0`。在灵珠插件编辑器中，左栏填写清单 JSON，右栏填写 OpenAPI YAML。导入后可在工作流中选择下列四个工具。[清单 JSON](ai_plugin.json) · [OpenAPI YAML](openapi.yaml)

| 场景 | 在画布上添加的「信风推送」工具 | 接线 |
| --- | --- | --- |
| 领取编号 | `prepareReminder` | 传入 AIUI 应用的 `agentId` 和本次预约的 `operationId`，保存返回的 `requestId`。 |
| 预约 | `scheduleReminder` | 传入原 `requestId`、当前收件人、提醒内容和发送时间。同一次提交重试复用相同输入。 |
| 查列表 | `listReminders` | 将 `accountId` 绑定到当前会话的账号。继续翻页时沿用查询条件并传回 `nextCursor`。 |
| 取消 | `cancelReminder` | 确认后，传入当前收件人和选中提醒的 `id`。 |

「信风提醒」示例还负责解释眼镜发来的指令、选择分支、处理语音确认和展示结果。复制示例时，请在自己的灵珠空间配置通知所属的 AIUI 智能体及开发者凭据。[示例工作流与接线说明](https://github.com/sengmitnick/tradewind-todo#配置工作流与演示包)
