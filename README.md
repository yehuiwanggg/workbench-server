# workbench-server

<p align="center">
  <img src="docs/assets/banner.png" alt="workbench-server" width="100%">
</p>

<p align="center">
  <a href="https://github.com/yehuiwanggg/workbench-server"><img src="https://img.shields.io/badge/GitHub-yehuiwanggg%2Fworkbench--server-181717?logo=github&logoColor=white" alt="GitHub"></a>
  <a href="https://gitee.com/yehuiwang/workbench-server"><img src="https://img.shields.io/badge/Gitee-yehuiwang%2Fworkbench--server-C71D23?logo=gitee&logoColor=white" alt="Gitee"></a>
  <img src="https://img.shields.io/badge/License-MIT-green" alt="License: MIT">
  <img src="https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white" alt="Fastify">
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Postgres-PGlite-4169E1?logo=postgresql&logoColor=white" alt="Postgres">
</p>

**workbench-server** 是 Person Workbench 的手机远程控制面：负责账号、设备配对、工作台连接、请求中继与审计。网关和 DSH 在电脑执行任务。中继会在内存中转发请求和结果，默认不持久化会话正文、源码或 Git 凭证。

三端仓库：[person-workbench（桌面端）](https://github.com/yehuiwanggg/person-workbench) · **workbench-server（手机远程控制面）** · [workbench-app（手机客户端）](https://github.com/yehuiwanggg/workbench-app)（Gitee 镜像：[workbench-server](https://gitee.com/yehuiwang/workbench-server)）

[三端项目发展计划](https://github.com/yehuiwanggg/person-workbench/blob/master/docs/项目发展计划.md) · [控制面交接](docs/控制面实现-2026-12-09.md) · [WebSocket 中继上线与验收](docs/websocket-relay.md)

## 目录

- `apps/control-plane`：Fastify + Drizzle + Postgres（本地开发用 PGlite，无需 Docker）。
- `openapi/control-plane.json`：控制面 API 的唯一契约，移动端和网关都按这份文档对接。

## 架构

```text
workbench-app（手机端） ──HTTPS──▶ workbench-server（控制面）
                                        │  WebSocket 中继 / 长轮询
                                        ▼
                            dsh-remote-gateway（桌面端网关插件）
                                        │
                                        ▼
                            Person Workbench（桌面端 · DSH）
```

## 本地运行

```bash
corepack pnpm install
cp .env.example .env          # Windows: copy .env.example .env
corepack pnpm dev
```

默认监听 `127.0.0.1:8790`，PGlite 数据写入 `apps/control-plane/.data/pglite`；
设置 `DATABASE_URL=postgres://...` 即切换真实 Postgres（同一套 SQL 和 Drizzle schema）。

生产启动：

```bash
corepack pnpm build
NODE_ENV=production \
CP_ACCESS_SECRET=<至少 24 位随机串> \
DATABASE_URL=postgres://... \
  node apps/control-plane/dist/server.js
```

生产环境**不会**读取目录里的 `.env`，也**不允许**缺 `CP_ACCESS_SECRET` 或 `DATABASE_URL` 启动（缺失直接退出，避免公开兜底密钥或静默落到本地 PGlite 空库）。本地开发如果暂时不想配密钥，可以显式设 `CP_ALLOW_DEV_SECRET=1` 使用开发兜底值。

## 接口

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 无 | 健康检查 |
| POST | `/cp/v1/auth/register` | 无 | 注册即登录；首个账号为实例管理员，自动建个人空间 |
| POST | `/cp/v1/auth/login` | 无 | 账号密码登录，连续失败 5 次锁 5 分钟 |
| POST | `/cp/v1/auth/refresh` | 无 | 刷新令牌一次性轮换 |
| POST | `/cp/v1/auth/logout` | 可选 Bearer | 吊销刷新令牌 |
| GET | `/cp/v1/me` | Bearer | 当前账号与个人空间 |
| POST | `/cp/v1/workbenches` | Bearer | 注册桌面工作台（EC P-256 公钥 + 工作台密钥） |
| GET | `/cp/v1/workbenches` | Bearer | 分别返回心跳和中继状态 |
| POST | `/cp/v1/workbenches/:id/heartbeat` | 工作台密钥 | 心跳 |
| DELETE | `/cp/v1/workbenches/:id` | Bearer | 移除工作台并清理授权 |
| POST | `/cp/v1/workbenches/:id/pairings` | 工作台密钥 | 创建 6 位一次性配对码（5 分钟） |
| GET | `/cp/v1/workbenches/:id/pairings/:pairingId` | 工作台密钥 | 桌面轮询配对状态 |
| POST | `/cp/v1/pair/confirm` | Bearer | 手机确认配对，换取 2 分钟 `pairingGrant` |
| POST | `/cp/v1/pair/confirm-code` | Bearer | 在账号下按配对码确认 |
| POST | `/cp/v1/workbenches/:id/bind` | Bearer | 恢复当前账号下指定工作台的绑定 |

完整接口以 `GET /openapi.json` 为准。新增分组：`/cp/v1/tasks`（跨工作台任务流）、`/cp/v1/push/devices`（系统推送客户端登记）、`/cp/v1/orgs/:id/members`（团队成员）、`/cp/v1/projects`（团队项目与分享）、`/cp/v1/projects/:projectId/work-items` 与 `/cp/v1/work-items/:id`（工作项分配、评审与评论）、`/cp/v1/queued-tasks` 与 `/cp/v1/workbenches/:id/queued-tasks/claim|complete`（电脑离线任务队列）。
| WS | `/cp/v1/relay/ws` | 工作台 ID 与密钥 | 桌面主动连接，支持分片和取消 |
| POST | `/cp/v1/relay/poll`、`/cp/v1/relay/result` | 工作台 ID 与密钥 | WebSocket 不可用时的长轮询 |
| HTTP | `/cp/v1/gateway/:workbenchId/*` | 网关验证设备令牌或配对凭证 | 手机访问目标网关，会话 follow 使用 SSE |
| GET | `/cp/v1/devices` | Bearer | 设备列表及授权工作台 |
| DELETE | `/cp/v1/devices/:id` | Bearer | 撤销该设备在所有工作台上的授权 |
| GET | `/cp/v1/apps/:appId/releases/latest?platform=android` | 无 | App 最新版本与下载地址 |
| GET | `/cp/v1/apps/:appId/releases/:platform/:fileName` | 无 | 下载 App 安装包 |

## App 安装包发布

安装包放在 `CP_RELEASE_DIR` 指定的固定目录（默认 `./releases`；当前 ECS 生产环境为 `/www/workbench/releases`），按 appId/platform 分目录：

```text
releases/
  __UNI__99DA4AF/
    android/
      latest.json
      __UNI__99DA4AF__20261213000000.apk
```

`latest.json` 示例：

```json
{
  "versionCode": 101,
  "versionName": "0.1.1",
  "fileName": "__UNI__99DA4AF__20261213000000.apk",
  "minSupportedVersionCode": 100,
  "sha256": "<64 位 SHA256，可选>",
  "changelog": ["修复登录跳转"],
  "force": false,
  "publishedAt": "2026-12-13T00:00:00.000Z",
  "wgt": {
    "versionCode": 102,
    "versionName": "0.1.2",
    "fileName": "__UNI__99DA4AF__20261213120000.wgt",
    "sha256": "<64 位 SHA256，可选>",
    "publishedAt": "2026-12-13T12:00:00.000Z"
  }
}
```

`wgt` 是可选的**资源包热更新**：只改 JS/CSS、不用重新出 APK 时，用 HBuilderX 的「制作应用 wgt 包」（本地操作，不消耗云打包次数）生成 `.wgt`，和 APK 放在同一目录，并在 `latest.json` 里登记。App 在 `wgt.versionCode` 高于当前 APK 版本、且没应用过这个版本时提示更新，下载后 `plus.runtime.install` 安装并自动重启。APK 升级到不低于 `wgt.versionCode` 后，旧资源包会自动失效。

## 系统推送

控制面不直接持有厂商推送密钥：配置 `CP_PUSH_ENDPOINT`（可选 `CP_PUSH_TOKEN` 作为 Bearer）后，任务事件进入 `waiting_input/waiting_approval/completed/failed`、以及离线任务完成/失败时，会把**不含任务标题、摘要与提示词**的推送摘要 POST 给该地址，由部署方接 UniPush 云函数或自建代理。未配置时静默跳过，推送失败不影响事件落库与任务结果。手机端通过 `POST /cp/v1/push/devices` 登记推送客户端标识（同一 clientId 重新登录其他账号时归属改为新账号）。

上传新包后覆盖 `latest.json` 即可；`versionCode` 必须严格递增。Android 覆盖安装要求后续包使用与旧包相同的签名证书。

完整 OpenAPI：`GET /openapi.json`，或 `corepack pnpm openapi` 重新生成到 `openapi/control-plane.json`。

## 测试

```bash
corepack pnpm test          # 44 个集成用例、12 个测试文件（内存 PGlite）
corepack pnpm typecheck
corepack pnpm -C apps/control-plane smoke   # 需先启动 dev，真实 HTTP 全链路
```

> 生产部署必须放在 HTTPS 反向代理之后，并设置 `CP_PUBLIC_URL=https://...`；手机端
> 的配对凭证和设备令牌不能经明文 HTTP 传输。反向代理或网关场景才设置
> `CP_TRUST_PROXY=1`，否则保留默认 `0`。

## 安全要点

- 密码只存 Argon2id；用户名统一小写。
- 访问令牌 HS256 15 分钟；刷新令牌只存 sha256、每次刷新轮换。
- 配对码只存 `sha256(pairingId:code)`，错 5 次锁 5 分钟，确认一次即失效。
- `pairingGrant` 用 EdDSA（Ed25519）签名，签名密钥首次启动生成并落库，重启不变。
- 审计写 `audit_logs`：登录失败/锁定、工作台注册/移除、配对确认/锁定、设备吊销。

## 许可

[MIT License](LICENSE) © 2026 yehuiwang
