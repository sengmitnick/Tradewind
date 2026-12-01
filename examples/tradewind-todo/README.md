# 信风待办

打开眼镜上的「信风待办」，单击预约「30 秒后把分享资料发给大家」，看到「提醒已预约」后退出应用。到点会收到来自该智能体的纯文本通知。滑动镜腿可以切换待办。语音打开页面时也可传自定义事项和时间。

## 分享前配置

1. 在 AIUI Studio 导入 [tradewind-todo.aix](tradewind-todo.aix)，创建或使用自己的「信风待办」项目，记下该 AIUI 智能体的正式 ID。
2. 在灵珠配置好[信风推送插件和工作流](../../plugins/lingzhu/README.md)。在准备和预约两个插件节点，将步骤 1 的 AIUI 智能体 ID 固定填入 `agentId`；在准备节点的服务端私密参数中配置所属开发者的 `developerSk`。发布绑定工作流的灵珠智能体并记下其 ID。
3. 在示例的 [lib/config.js](src/lib/config.js) 只填写 `workflowAgentId`，值为步骤 2 发布的外层灵珠智能体 ID **字符串**。可以直接编辑 Studio 导入的项目，也可以修改本地源码，用以下命令重新打包后导入。AIX 里只保存这个公开 ID。
4. 在 Studio 的「构建与提审 → 权限依赖」声明「Rokid 账号信息」，填写用途「将用户确认的定时提醒发送至本人的眼镜」和实际的用户协议、隐私政策，保存并构建部署。眼镜用户在同账号的 Rokid AI App 内完成「三方服务授权」。[Rokid 授权指南](https://github.com/yodaos-project/AIUI/blob/main/documentation/0-guide/account/authorization.md)
5. 打开展示页，选中「把分享资料发给大家」，单击「同意并预约」。预约结果来自灵珠返回的提醒记录。返回眼镜主页，等到约定时间检查通知。勾选完成只更新本机的待办状态，已经预约的通知仍会投递。

```sh
cd examples/tradewind-todo
aix pack src -o tradewind-todo.aix
aix list tradewind-todo.aix
```

## 应用如何调用插件

用户单击确认后，页面取当次 `getProfile()` 的 `accountId`、`code`，通过 `api.agent.invokeAgentApi` 调用已发布的灵珠工作流。一次性账号校验码只出现在准备请求。本地待办按灵珠工作流智能体和当前 Rokid 账号分别保存。

| 灵珠工作流输入字段 `op` | 页面传入 | 需要工作流返回 |
| --- | --- | --- |
| `prepare` | `accountId, code, consent: true, operationId` | `ticket, requestId` |
| `schedule` | `ticket, content, sendAt` | `id, status, sendAt, requestId` |

`body.question` 是上述字段组成的扁平 JSON 字符串。结束节点以一行 `TRADEWIND_RESULT`、一个实际换行和序列化后的插件结果返回文本。工作流使用确定性的代码和插件节点处理校验码与票据。

`operationId` 是这次新建待办的本地标识，首次联网前和绝对提醒时间一起保存。通知的 `requestId` 由插件返回。预约响应丢失时可单击重试同一条待办，重启应用后也可恢复。票据过期时会用新账号校验码和原 `operationId` 重新准备；再次预约沿用最初的文案和时间。

直接打开 `pages/index/index` 时默认提供 30 秒、1 分钟、5 分钟三条示例。用页面工具传 `{"content":"提醒我喝水","delaySeconds":45}` 可预约自定义事项，也可将 `delaySeconds` 换成带时区的 `sendAt`。
