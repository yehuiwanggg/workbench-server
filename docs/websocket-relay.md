# 工作台 WebSocket 中继上线与验收

工作台主动连接控制面 `/cp/v1/relay/ws`，握手沿用工作台 ID 和密钥请求头。每个工作台保留一条连接，重复连接替换旧连接。手机仍使用 HTTP 网关 API，聊天订阅使用 `GET /cp/v1/gateway/{workbenchId}/remote-gateway/sessions/{sessionId}/follow`。控制面负责转发，电脑上的网关校验设备令牌，DSH 执行请求。控制面会在内存中接触转发内容，勿记录请求体、设备令牌或工作台密钥。

## 部署

1. 控制面按仓库锁文件安装生产依赖（包括 ws），重新构建并重启。当前连接表和降级队列在进程内，使用单实例。此变更无需数据库迁移。
2. 公网使用有效 TLS 证书，将 CP_PUBLIC_URL、桌面端和 App 的控制面地址统一为同一个 HTTPS 地址。桌面端自动用 WSS，HTTP 地址对应明文 WS。已有登录配置也要核对。切换控制面地址会改变 App 本地绑定的存储范围，需要重新登录并恢复绑定。
3. 代理应允许工作台发起 Upgrade，完整转发认证头，关闭 SSE 响应缓冲和压缩。按部署修改下列 Nginx 示例中的上游地址，放在已有 TLS server 块中，保留原有其他接口配置。

```nginx
location = /cp/v1/relay/ws {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 90s;
    proxy_send_timeout 90s;
}

location ^~ /cp/v1/gateway/ {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    client_max_body_size 36m;
    proxy_read_timeout 90s;
}
```

4. 升级两台桌面工作台和随包网关插件，重启 DSH。最后更新 App。旧网关的健康检查仍返回主机名，新 App 会提示身份不匹配。

## 验收

逐项结果填入[双工作台公网验收表](https://github.com/yehuiwanggg/person-workbench/blob/master/docs/验收/双工作台公网验收.md)。

- 两台电脑登录同一账号，桌面端日志应各自显示 WebSocket 中继已连接。手机分别打开两台电脑的会话，核对目录、消息与工作台身份。
- 在一个会话中生成超过 30 秒的回答。手机应在完成前看到增量，另一台工作台应能正常查询项目。切后台后取消订阅，返回后重新订阅并校准时间线。
- 断开 WebSocket，普通请求应恢复为 HTTP 长轮询，实时订阅在中继不可用时返回 503，App 自动轮询并退避重试。恢复 Upgrade 后再次检查增量。中断的写请求不会由中继自动重放，先确认执行结果再决定是否重试。
- 工作台心跳、中继在线和网关可用分别表示注册心跳、WebSocket 或近期轮询、手机实际探活结果。中继在线不保证 WebSocket 已启用，检查桌面连接日志和 SSE 实际分片。

## 限制

- 每台工作台最多 32 个并行 WebSocket 请求，单个数据分片最多 64 KiB。慢客户端会收到流量控制，响应缓冲超过 2 MiB 会断开对应请求。
- WebSocket 每 15 秒 ping。普通网关请求超时 30 秒，SSE 由网关每 15 秒发送心跳，中继 45 秒无数据时结束对应请求。
