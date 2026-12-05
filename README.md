# 信风推送 · Tradewind Push

信风推送让 Rokid AIUI 应用在用户退出后，仍能把即时或定时提醒送到眼镜上。开发者通过灵珠插件市场接入，无需自建通知服务器或登录微信。

## 从灵珠插件市场接入

在灵珠「插件」中搜索 **信风推送**，认准作者 **张润胜**。在自己的灵珠工作流中添加插件工具，配置接收通知的 AIUI 智能体 ID 和该智能体所属开发者的 Rokid SK，收件人绑定到当前会话账号。[打开灵珠插件市场](https://rizon.rokid.com/explore/plugin) · [插件使用指南](plugins/lingzhu/README.md)

想看实际效果，可以在「信风提醒」示例里说「两分钟后提醒我发资料」。确认预约后退出应用，到点即可在眼镜上收到提醒。[信风提醒 AIUI 示例](https://github.com/sengmitnick/tradewind-todo) · [信风推送官网](https://tradewind.sengclaw.com)

## 免费运营与后续定价

SJ 比赛期间完全免费。开发者通过灵珠插件即可使用，应用数量和月提醒数量均不设套餐上限。

| 使用方案 | 价格 | 适用范围 |
| --- | --- | --- |
| SJ 比赛期间 | 免费 | 全部应用和提醒 |
| 后续免费版（规划） | 免费 | 每位开发者 3 个应用，每个 UTC 自然月合计 1,000 条提醒 |
| 后续付费版（规划） | ？？？ | 价格和扩容规则待定，开放后将引导开发者微信登录、自愿购买 |

新建一条业务提醒记一次，按创建时间归入 UTC 自然月。同一请求重试只计一次，查询、取消、订阅、投递重试和运维调试均不增加用量。已经取消或投递失败的业务提醒保留创建记录。历史用量继续保存在 PostgreSQL，可供运营观察；比赛期间也可超过规划免费额度继续使用。

## 平台维护与部署

网站、通知 API 和定时投递运行在同一个常驻 Node 进程。服务使用 `DATABASE_URL` 连接 PostgreSQL。首次启动自动建表，应用账号需要能在目标 schema 内创建表和索引。应用数据和投递队列均由 PostgreSQL 持久化，备份时同时保管数据库备份与对应的 `CREDENTIAL_KEY`。

### 在 Dokploy 创建 Web 应用

1. 创建 **Application**，在 **General** 选择 **Docker** 镜像源，在 **Docker Image** 填入 `qinglion-registry.cn-hangzhou.cr.aliyuncs.com/sengclaw/tradewind:latest`。私有 ACR 的 Registry URL 为 `qinglion-registry.cn-hangzhou.cr.aliyuncs.com`，配置有拉取权限的用户名和密码。
2. 在 **Environment** 填写下列三项即可运行灵珠插件。数据库连接串使用 Web 容器可以访问的主机名，例如 Dokploy PostgreSQL 服务的内部主机名。将用户名和密码中的特殊字符做 URL 编码，并按数据库提供方的要求保留 TLS 连接参数。

   ```dotenv
   DATABASE_URL=postgresql://tradewind:CHANGE_ME@postgres-host:5432/tradewind
   PUBLIC_ORIGIN=https://notify.example.com
   CREDENTIAL_KEY=首次部署时生成的Base64密钥
   ```

   开发者自己的 Rokid SK 在灵珠工作流的私有配置中填写。

   运行 `openssl rand -base64 32` 生成主密钥并独立备份。后续更新和恢复沿用原值，用于解密已有的开发者凭据。
3. 在 **Domains** 添加正式域名，容器端口填 `4387`，路径填 `/`，启用 HTTPS。`PUBLIC_ORIGIN` 填该 HTTPS 地址，省略末尾斜杠。
4. 部署后访问 `/healthz`，服务能查询 PostgreSQL 时返回 `{"ok":true}`。后续发布成功后，重新部署即可拉取新的 `latest` 镜像。

### 眼前一拍实时视频通话

在同一个 Dokploy Application 的 Environment 中添加以下变量，然后重新部署。沿用信风推送的 HTTPS 域名、4387 端口和原有数据库配置。

```dotenv
GLANCE_RELAY_ENABLED=true
OMNI_HOST=<百炼业务空间前缀>.cn-beijing.maas.aliyuncs.com
DASHSCOPE_API_KEY=<该业务空间的 API Key>
```

新版「眼前一拍」以声网 WHIP 收发语音。视频模式请求同一通话的摄像头录像，使用已发布的声网 Pipeline 和同区域的 `AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`、`AGORA_PIPELINE_ID`、`AGORA_AREA`、`AGORA_WHIP_BASE_URL`。国内项目的 `AGORA_AGENTS_API_BASE_URL` 为 `https://api.sd-rtn.com`。语音入口继续使用 Pipeline 配置的模型。

视频模式在声网发起本轮模型请求后，限时向眼镜索取最近一段完整的 H.264 MP4，并以 `video_url` 提交给业务空间的 `qwen3.6-plus`。模型按请求读取文件。超过取片时限的提问继续语音，模型会得知本轮没有录像。服务端在内存中处理录像，结束本轮后释放。每个安装实例每小时最多发起 5 通，服务每小时最多 30 通，最多同时 4 通，单次最长 5 分钟。部署使用单副本，模型凭据通过环境变量注入。

既有客户端仍可使用原有的连续 MP4 中转路由和百炼实时通话路由，开关为 `GLANCE_RELAY_ENABLED`。

### 本地开发和测试

使用 Node.js 24+ 和 PostgreSQL。本地演示使用独立数据库、模拟账号和模拟投递。测试在单独的测试库内创建和清理临时 schema。

```sh
npm ci
createdb tradewind_demo
DATABASE_URL=postgresql://localhost/tradewind_demo npm run demo
```

本地演示入口为 `http://127.0.0.1:4387/#console`。运行测试时，使用有建 schema 权限的测试账号。

```sh
createdb tradewind_test
TEST_DATABASE_URL=postgresql://localhost/tradewind_test npm test
```

### 运营记录

服务在 PostgreSQL 中保存队列、投递状态和历史用量。平台运维人员可按 UTC 月份查看提醒创建数、活跃应用和使用量排行。部署时通过 `ADMIN_TOKEN` 配置独立管理凭据，可用 `openssl rand -hex 32` 生成，留空时关闭运维功能。

### 迁移旧版数据库

首次部署直接配置 PostgreSQL。已有 v0.1/v0.2 正式 SQLite 数据时，停掉旧服务并备份数据库和原 `CREDENTIAL_KEY`。在源码目录执行 `npm ci`，将 `DATABASE_URL` 指向一个空的 PostgreSQL 数据库，设置原 `CREDENTIAL_KEY`，运行以下命令，再用同一组变量启动新服务。

```sh
node --env-file=.env scripts/import-sqlite.mjs /path/to/notify.sqlite
```

导入以只读方式打开源库，账户、加密 SK、已生效的订阅令牌、提醒 ID、投递状态和已用额度写入同一个 PostgreSQL 事务。目标库已有业务数据或密钥不匹配时终止导入。

### GitHub Actions 发布到阿里云 ACR

[Publish Tradewind Image](https://github.com/sengmitnick/Tradewind/actions/workflows/publish-tradewind.yml) 在 `main` 上的服务代码、依赖、测试或镜像配置变更时运行，也可手动运行并填写版本标签。工作流使用临时 PostgreSQL 运行测试，随后构建并推送 `linux/amd64` 镜像，再拉取 `latest`，核对其 digest 与本次构建一致，启动容器检查连接了 PostgreSQL 的 `/healthz`。

在 GitHub 的 **Settings → Secrets and variables → Actions → Repository secrets** 设置 `ACR_USERNAME` 和 `ACR_PASSWORD`，账号需要对镜像仓库有推送权限。每次发布都会更新部署使用的 `latest` 标签，并保留 `main` 和 `sha-<短提交号>` 供已有部署和版本回退使用。

### 其他部署方式

- **Raw Compose** 可使用 [compose.production.yml](compose.production.yml)。默认拉取 `latest`。需要固定版本时可用 `TRADEWIND_IMAGE` 指定完整镜像引用。
- **从源码构建** 可复制 [.env.example](.env.example) 为 `.env`，填入连接信息和对应入口的凭据，运行 `docker compose up -d --build`。通过反向代理将正式域名转发到 `127.0.0.1:4387`。
- **直接运行 Node** 可在源码目录执行 `npm ci --omit=dev` 和 `npm start`，用进程管理器守护 Web 和定时投递进程。
