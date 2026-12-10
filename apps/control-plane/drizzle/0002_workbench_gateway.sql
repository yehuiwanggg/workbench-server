-- 0002_workbench_gateway.sql — 工作台上报自己的网关地址
-- 手机配对后要直接连这台机器的网关，地址由工作台注册/心跳时上报，不再让用户手填。
-- 可重复执行：ADD COLUMN IF NOT EXISTS。

ALTER TABLE workbenches ADD COLUMN IF NOT EXISTS gateway_url text;