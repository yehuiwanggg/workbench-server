import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import cors from '@fastify/cors'
import swagger from '@fastify/swagger'
import rateLimit from '@fastify/rate-limit'
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  hasZodFastifySchemaValidationErrors,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod'
import { loadConfig, type AppConfig } from './config.js'
import { createDatabase, migrate, type DbHandle } from './db/index.js'
import { loadOrCreateSigningKey } from './signing.js'
import { verifyAccessToken } from './auth/tokens.js'
import { ApiError, errors } from './errors.js'
import { decorateOpenApi } from './openapi.js'
import { authRoutes } from './routes/auth.js'
import { workbenchRoutes } from './routes/workbenches.js'
import { pairingRoutes } from './routes/pairing.js'
import { jwksRoutes } from './routes/jwks.js'
import { relayRoutes } from './routes/relay.js'
import { releaseRoutes } from './routes/releases.js'
import { taskRoutes } from './routes/tasks.js'
import { teamRoutes } from './routes/team.js'
import { projectRoutes } from './routes/projects.js'
import { pushRoutes } from './routes/push.js'
import { workItemRoutes } from './routes/work-items.js'
import { queuedTaskRoutes } from './routes/queued-tasks.js'
import { workItemCommentRoutes } from './routes/work-item-comments.js'
import { PushDispatcher } from './push.js'
import { WorkbenchRelay } from './relay.js'
import './types.js'

export type BuiltApp = {
  app: FastifyInstance
  handle: DbHandle
  config: AppConfig
  close: () => Promise<void>
}

export async function buildApp(options: {
  config?: AppConfig
  logger?: boolean | { level: string }
} = {}): Promise<BuiltApp> {
  const config = options.config ?? loadConfig()
  const handle = await createDatabase({ databaseUrl: config.databaseUrl, dataDir: config.dataDir })
  await migrate(handle)
  const signing = await loadOrCreateSigningKey(handle.db)

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
    trustProxy: config.trustProxy,
  }).withTypeProvider<ZodTypeProvider>()

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  // 手机端 uni.request 给所有请求都带 content-type: application/json，DELETE 这类没有
  // body 的请求会被默认解析器判成 FST_ERR_CTP_EMPTY_JSON_BODY，最后兜底成 500。
  // 空 body 一律当 {} 处理；非空但不是合法 JSON 才报 400。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : String(body ?? '')
    if (text.trim() === '') {
      done(null, {})
      return
    }
    try {
      done(null, JSON.parse(text))
    } catch {
      done(errors.invalidRequest('请求体不是合法 JSON'), undefined)
    }
  })

  app.decorate('db', handle.db)
  app.decorate('appConfig', config)
  app.decorate('signing', signing)
  app.decorateRequest('auth', null)
  // 中继状态放进程内存：控制面多实例部署时手机请求会被路由到没有该工作台长轮询的实例，
  // 所以 P1 只支持单实例；要扩容得换成共享队列（Redis 之类）。
  app.decorate('relay', new WorkbenchRelay())
  app.decorate('push', new PushDispatcher({ endpoint: config.pushEndpoint, token: config.pushToken }))
  app.relay.sockets.attach(app)

  const requireAuth = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization
    if (!header?.startsWith('Bearer ')) throw errors.unauthorized('请先登录')
    request.auth = await verifyAccessToken(header.slice('Bearer '.length), {
      secret: config.accessSecret,
      issuer: config.issuer,
    })
  }
  app.decorate('requireAuth', requireAuth)

  // 手机端 H5 调试时页面来源与控制面不同源，需要在服务端显式放行；
  // 原生 App 不受 CORS 约束。默认只放行本机 H5 调试端口，生产用 CP_CORS_ORIGINS 收紧。
  await app.register(cors, {
    origin:
      config.corsOrigins === '*'
        ? true
        : config.corsOrigins
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization', 'x-workbench-secret'],
    maxAge: 600,
  })

  if (config.rateLimitMax > 0) {
    await app.register(rateLimit, {
      max: config.rateLimitMax,
      timeWindow: '1 minute',
      // 健康检查会被负载均衡/监控高频探测，不能和业务请求共用每分钟额度，
      // 否则探活本身就会把额度打满，用户请求全部 429。
      allowList: (request) => (request.raw.url ?? '').split('?')[0] === '/health',
      errorResponseBuilder: (request) => ({
        statusCode: 429,
        error: {
          code: 'rate_limited',
          message: '请求过于频繁，请稍后再试',
          retryable: true,
          requestId: request.id,
        },
      }),
    })
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Workbench Control Plane API',
        description: '手机远程控制面：账号、工作台注册、配对与设备管理。',
        version: '0.1.0',
      },
      servers: [{ url: config.publicUrl }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
    transform: jsonSchemaTransform,
  })

  app.setErrorHandler((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      const apiError = errors.invalidRequest(
        '请求参数不合法',
        error.validation.map((item) => {
          const issue = item.params.issue as { path?: unknown; message?: string } | undefined
          return { path: issue?.path, message: issue?.message ?? item.message }
        }),
      )
      return reply.code(apiError.statusCode).send(toErrorBody(apiError, request.id))
    }
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send(toErrorBody(error, request.id))
    }
    if ((error as { statusCode?: number }).statusCode === 429) {
      const apiError = errors.tooMany('rate_limited', '请求过于频繁，请稍后再试')
      return reply.code(apiError.statusCode).send(toErrorBody(apiError, request.id))
    }
    // Fastify 自身的 4xx（body 超限、content-type 不支持等）是请求问题，不是服务故障；
    // 一并兜底成 500 会让客户端只看到“服务内部错误”，也把真实原因埋进日志。
    const clientError = (error as { statusCode?: number }).statusCode
    if (typeof clientError === 'number' && clientError >= 400 && clientError < 500) {
      const apiError = new ApiError('invalid_request', clientError, '请求格式不正确')
      return reply.code(apiError.statusCode).send(toErrorBody(apiError, request.id))
    }
    request.log.error({ err: error }, 'unhandled error')
    const apiError = errors.internal()
    return reply.code(500).send(toErrorBody(apiError, request.id))
  })

  app.setNotFoundHandler((request, reply) => {
    const apiError = errors.notFound('接口不存在')
    return reply.code(apiError.statusCode).send(toErrorBody(apiError, request.id))
  })

  app.get('/health', async () => ({
    ok: true,
    service: 'workbench-control-plane',
    version: '0.1.0',
    serverTime: new Date().toISOString(),
  }))

  await app.register(authRoutes, { prefix: '/cp/v1' })
  await app.register(workbenchRoutes, { prefix: '/cp/v1' })
  await app.register(pairingRoutes, { prefix: '/cp/v1' })
  await app.register(jwksRoutes, { prefix: '/cp/v1' })
  await app.register(relayRoutes, { prefix: '/cp/v1' })
  await app.register(releaseRoutes, { prefix: '/cp/v1' })
  await app.register(taskRoutes, { prefix: '/cp/v1' })
  await app.register(teamRoutes, { prefix: '/cp/v1' })
  await app.register(projectRoutes, { prefix: '/cp/v1' })
  await app.register(pushRoutes, { prefix: '/cp/v1' })
  await app.register(workItemRoutes, { prefix: '/cp/v1' })
  await app.register(queuedTaskRoutes, { prefix: '/cp/v1' })
  await app.register(workItemCommentRoutes, { prefix: '/cp/v1' })

  app.get('/openapi.json', async () => decorateOpenApi(app.swagger()))

  await app.ready()

  return {
    app,
    handle,
    config,
    close: async () => {
      // 取消 SSE 后客户端可能预建一条尚未发送 HTTP 请求的连接，Node 的
      // closeIdleConnections 不会总是回收它。关闭时给在途请求留下宽限期。
      const deadline = setTimeout(() => app.server.closeAllConnections(), 5_000)
      deadline.unref()
      try {
        await app.close()
        await handle.close()
      } finally {
        clearTimeout(deadline)
      }
    },
  }
}

function toErrorBody(error: ApiError, requestId: string) {
  return {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      requestId,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
  }
}
