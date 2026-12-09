# workbench-server

手机远程工作台的控制面服务：账号、工作台注册、设备配对与审计。不存会话内容、不存代码、不存 Git 凭证。

设计依据见 `person-workbench/docs/手机远程架构设计-2026-12-09.md`（§5.6 控制面 API、§11 身份与配对、§15.3 存储）。

## 目录

- `apps/control-plane`：Fastify + Drizzle + Postgres（本地开发用 PGlite，无需 Docker）。
- `openapi/control-plane.json`：控制面 API 的唯一契约，移动端和网关都按这份文档对接。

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
CP_ACCESS_SECRET=<至少 24 位随机串> DATABASE_URL=postgres://... \
  node apps/control-plane/dist/server.js
```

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
| GET | `/cp/v1/workbenches` | Bearer | 工作台列表与在线状态（90 秒心跳窗口） |
| POST | `/cp/v1/workbenches/:id/heartbeat` | 工作台密钥 | 心跳 |
| DELETE | `/cp/v1/workbenches/:id` | Bearer | 移除工作台并清理授权 |
| POST | `/cp/v1/workbenches/:id/pairings` | 工作台密钥 | 创建 6 位一次性配对码（5 分钟） |
| GET | `/cp/v1/workbenches/:id/pairings/:pairingId` | 工作台密钥 | 桌面轮询配对状态 |
| POST | `/cp/v1/pair/confirm` | Bearer | 手机确认配对，换取 2 分钟 `pairingGrant` |
| GET | `/cp/v1/devices` | Bearer | 设备列表及授权工作台 |
| DELETE | `/cp/v1/devices/:id` | Bearer | 吊销设备 |

完整 OpenAPI：`GET /openapi.json`，或 `corepack pnpm openapi` 重新生成到 `openapi/control-plane.json`。

## 测试

```bash
corepack pnpm test          # 7 个集成用例（内存 PGlite）
corepack pnpm typecheck
corepack pnpm -C apps/control-plane smoke   # 需先启动 dev，真实 HTTP 全链路
```

## 安全要点

- 密码只存 Argon2id；用户名统一小写。
- 访问令牌 HS256 15 分钟；刷新令牌只存 sha256、每次刷新轮换。
- 配对码只存 `sha256(pairingId:code)`，错 5 次锁 5 分钟，确认一次即失效。
- `pairingGrant` 用 EdDSA（Ed25519）签名，签名密钥首次启动生成并落库，重启不变。
- 审计写 `audit_logs`：登录失败/锁定、工作台注册/移除、配对确认/锁定、设备吊销。
