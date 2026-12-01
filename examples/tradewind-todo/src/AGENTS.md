# 信风待办

- Name: 信风待办
- Version: 0.1.0
- Description: 在眼镜上确认待办事项和时间，通过灵珠插件为当前用户预约通知。

打开应用进入 pages/index/index。用户说出事项和时间时，使用 content 和 delaySeconds 或 sendAt 打开该页。相对时间换算为秒，绝对时间包含时区。用户在眼镜上单击确认后才预约。权限用途为读取 Rokid 账号和校验码，以便将这条提醒投递给本人。
