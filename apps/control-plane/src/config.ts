import path from 'node:path'

export type AppConfig = {
  host: string
  port: number
  /** 对外可访问的控制面地址，写进二维码和 OpenAPI servers。 */
  publicUrl: string
  /** 控制面签发 pairingGrant 的 issuer。 */
  issuer: string
  databaseUrl?: string
  dataDir: string
  accessSecret: string
  accessTtlSeconds: number
  refreshTtlDays: number
  pairingCodeTtlSeconds: number
  pairingGrantTtlSeconds: number
  workbenchOnlineWindowSeconds: number
  /** 0 表示关闭限流（仅测试）。 */
  rateLimitMax: number
  /** 允许跨域的来源，逗号分隔；默认只放行本机 H5 调试端口，生产按需配置。 */
  corsOrigins: string
  /** App 安装包与 latest.json 的固定根目录。 */
  releaseDir: string
  logLevel: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.CP_PORT ?? 8790)
  if (!Number.isSafeInteger(port) || port <= 0) throw new Error('CP_PORT 必须是正整数')

  const isProduction = env.NODE_ENV === 'production'
  const accessSecret =
    env.CP_ACCESS_SECRET ?? (isProduction ? '' : 'dev-only-access-secret-change-me')
  if (accessSecret.length < 24) {
    throw new Error('CP_ACCESS_SECRET 必须至少 24 个字符（生产环境不允许使用默认值）')
  }

  return {
    host: env.CP_HOST ?? '127.0.0.1',
    port,
    publicUrl: env.CP_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
    issuer: env.CP_ISSUER ?? 'workbench-control-plane',
    databaseUrl: env.DATABASE_URL || undefined,
    dataDir: env.CP_DATA_DIR ?? path.resolve(process.cwd(), '.data/pglite'),
    accessSecret,
    accessTtlSeconds: Number(env.CP_ACCESS_TTL ?? 15 * 60),
    refreshTtlDays: Number(env.CP_REFRESH_TTL_DAYS ?? 30),
    pairingCodeTtlSeconds: Number(env.CP_PAIRING_CODE_TTL ?? 5 * 60),
    pairingGrantTtlSeconds: Number(env.CP_PAIRING_GRANT_TTL ?? 2 * 60),
    workbenchOnlineWindowSeconds: Number(env.CP_WORKBENCH_ONLINE_WINDOW ?? 90),
    rateLimitMax: Number(env.CP_RATE_LIMIT_MAX ?? 120),
    corsOrigins:
      env.CP_CORS_ORIGINS ??
      'http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:5174,http://localhost:5174',
    // 默认放在控制面进程工作目录下的 releases；生产建议显式设置绝对路径。
    releaseDir: env.CP_RELEASE_DIR ?? path.resolve(process.cwd(), 'releases'),
    logLevel: env.CP_LOG_LEVEL ?? 'info',
  }
}
