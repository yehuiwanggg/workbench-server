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
  /** 是否信任 X-Forwarded-For；只有确实在反向代理后面才可开启，否则限流可被伪造绕过。 */
  trustProxy: boolean
  /** 允许跨域的来源，逗号分隔；默认只放行本机 H5 调试端口，生产按需配置。 */
  corsOrigins: string
  /** App 安装包与 latest.json 的固定根目录。 */
  releaseDir: string
  /** 可选的系统推送网关地址（例如自建推送代理/云函数）；留空时不发送推送。 */
  pushEndpoint: string
  pushToken: string
  logLevel: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.CP_PORT ?? 8790)
  if (!Number.isSafeInteger(port) || port <= 0) throw new Error('CP_PORT 必须是正整数')

  const isProduction = env.NODE_ENV === 'production'
  if (isProduction && env.CP_ALLOW_DEV_SECRET === '1') {
    throw new Error('生产环境不允许设置 CP_ALLOW_DEV_SECRET=1')
  }
  // 开发兜底密钥只允许显式开启，避免 NODE_ENV 漏配时静默使用公开字符串。
  const accessSecret = env.CP_ACCESS_SECRET
    ?? (env.CP_ALLOW_DEV_SECRET === '1' ? 'dev-only-access-secret-change-me' : '')
  if (accessSecret === '') {
    throw new Error('缺少 CP_ACCESS_SECRET：必须显式配置（本地开发可设 CP_ALLOW_DEV_SECRET=1）')
  }
  if (accessSecret.length < 24) {
    throw new Error('CP_ACCESS_SECRET 必须至少 24 个字符（生产环境不允许使用默认值）')
  }
  // 生产缺库会静默落到本地 PGlite 空库，首个注册者成 admin；宁可启动失败。
  // 单机部署（如 ECS）确实使用 PGlite 时，必须显式设置 CP_ALLOW_PGLITE=1 才放行。
  const allowPglite = env.CP_ALLOW_PGLITE === '1' || env.CP_ALLOW_PGLITE === 'true'
  if (isProduction && !env.DATABASE_URL && !allowPglite) {
    throw new Error('生产环境必须配置 DATABASE_URL（单机 PGlite 部署需显式设置 CP_ALLOW_PGLITE=1）')
  }

  return {
    host: env.CP_HOST ?? '127.0.0.1',
    port,
    publicUrl: env.CP_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
    issuer: env.CP_ISSUER ?? 'workbench-control-plane',
    databaseUrl: env.DATABASE_URL || undefined,
    dataDir: env.CP_DATA_DIR ?? path.resolve(process.cwd(), '.data/pglite'),
    accessSecret,
    accessTtlSeconds: intEnv(env.CP_ACCESS_TTL, 15 * 60, 'CP_ACCESS_TTL'),
    refreshTtlDays: intEnv(env.CP_REFRESH_TTL_DAYS, 30, 'CP_REFRESH_TTL_DAYS'),
    pairingCodeTtlSeconds: intEnv(env.CP_PAIRING_CODE_TTL, 5 * 60, 'CP_PAIRING_CODE_TTL'),
    pairingGrantTtlSeconds: intEnv(env.CP_PAIRING_GRANT_TTL, 2 * 60, 'CP_PAIRING_GRANT_TTL'),
    workbenchOnlineWindowSeconds: intEnv(env.CP_WORKBENCH_ONLINE_WINDOW, 90, 'CP_WORKBENCH_ONLINE_WINDOW'),
    rateLimitMax: intEnv(env.CP_RATE_LIMIT_MAX, 120, 'CP_RATE_LIMIT_MAX', 0),
    // 默认不信任代理头。只有部署在 nginx/网关后面才设 CP_TRUST_PROXY=1，
    // 否则客户端可伪造 X-Forwarded-For 绕过基于 IP 的登录/配对限流。
    trustProxy: env.CP_TRUST_PROXY === '1' || env.CP_TRUST_PROXY === 'true',
    corsOrigins:
      env.CP_CORS_ORIGINS ??
      'http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:5174,http://localhost:5174',
    // 默认放在控制面进程工作目录下的 releases；生产建议显式设置绝对路径。
    releaseDir: env.CP_RELEASE_DIR ?? path.resolve(process.cwd(), 'releases'),
    pushEndpoint: (env.CP_PUSH_ENDPOINT ?? '').trim(),
    pushToken: (env.CP_PUSH_TOKEN ?? '').trim(),
    logLevel: env.CP_LOG_LEVEL ?? 'info',
  }
}

/** 数值环境变量统一校验：NaN/负数/0 不允许静默通过，失败在启动期暴露。 */
function intEnv(raw: string | undefined, fallback: number, name: string, min = 1): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} 必须是 >= ${min} 的整数`)
  }
  return value
}
