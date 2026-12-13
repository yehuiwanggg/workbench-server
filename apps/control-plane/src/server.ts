import { buildApp } from './app.js'
import { loadConfig } from './config.js'

// 本地开发直接读 .env（不存在则忽略）；生产只认宿主注入的环境变量，
// 避免部署目录里遗留的开发 .env 覆盖真实配置。
if (process.env.NODE_ENV !== 'production') {
  try {
    process.loadEnvFile()
  } catch {
    // 没有 .env 是正常情况
  }
}

const config = loadConfig()
const { app, close } = await buildApp({
  config,
  logger: { level: config.logLevel },
})

const shutdown = async (signal: string) => {
  app.log.info(`收到 ${signal}，正在关闭控制面`)
  try {
    await close()
  } finally {
    process.exit(0)
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

await app.listen({ host: config.host, port: config.port })
app.log.info(`控制面已启动：${config.publicUrl}（OpenAPI: ${config.publicUrl}/openapi.json）`)
