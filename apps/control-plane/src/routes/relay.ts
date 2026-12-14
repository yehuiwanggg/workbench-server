import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { workbenches } from '../db/schema.js'
import { assertWorkbenchSecret } from '../workbench-auth.js'
import type { RelayRequest, RelayResponse } from '../relay.js'

const headersSchema = z.record(z.string(), z.string())

const relayRequestSchema = z.object({
  id: z.string(),
  method: z.string(),
  path: z.string(),
  headers: headersSchema,
  body: z.string().nullable(),
})

const relayResponseSchema = z.object({
  id: z.string(),
  status: z.number().int(),
  headers: headersSchema,
  body: z.string().nullable(),
})

function workbenchAuth(headers: Record<string, string | string[] | undefined>): {
  workbenchId: string
  secret: string | undefined
} {
  const pick = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? ''
  return { workbenchId: pick(headers['x-workbench-id']), secret: pick(headers['x-workbench-secret']) }
}

export const relayRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/relay/poll',
    {
      // 中继控制通道按请求量放大（App 的每个网关请求 = 一次 poll + 一次 result），
      // 不能落回全局 120/分钟 的桶；这里单独开一个宽一些的分组。
      config: { rateLimit: { max: 1200, timeWindow: '1 minute' } },
      schema: {
        tags: ['relay'],
        summary: '桌面端长轮询待转发的网关请求',
        body: z.object({ waitMs: z.number().int().min(0).max(60_000).optional() }),
        response: { 200: z.object({ requests: z.array(relayRequestSchema) }) },
      },
    },
    async (request, reply) => {
      const { workbenchId, secret } = workbenchAuth(request.headers)
      await assertWorkbenchSecret(app, workbenchId, secret)
      const controller = new AbortController()
      if (reply.raw.destroyed) return { requests: [] }
      reply.raw.once('close', () => controller.abort())
      const requests = await app.relay.poll(workbenchId, request.body.waitMs ?? 20_000, controller.signal)
      return { requests }
    },
  )

  app.post(
    '/relay/result',
    {
      // 网关 JSON 在回传时还会再编码一层 Base64。
      bodyLimit: 48 * 1024 * 1024,
      onRequest: async (request) => {
        const { workbenchId, secret } = workbenchAuth(request.headers)
        await assertWorkbenchSecret(app, workbenchId, secret)
      },
      config: { rateLimit: { max: 1200, timeWindow: '1 minute' } },
      schema: {
        tags: ['relay'],
        summary: '桌面端回传网关响应',
        body: relayResponseSchema,
        response: { 200: z.object({ ok: z.boolean(), accepted: z.boolean() }) },
      },
    },
    async (request) => {
      const { workbenchId } = workbenchAuth(request.headers)
      return { ok: true, accepted: app.relay.complete(workbenchId, request.body) }
    },
  )

  // 手机所有网关请求都经这里进中继：路径前缀 /cp/v1/gateway/<工作台id> 之后原样转给网关。
  // 鉴权不在这里做——设备令牌由网关自己校验，中继只负责把字节送到正确的工作台。
  app.all(
    '/gateway/:workbenchId/*',
    {
      // 网关允许 32 MB 的附件 JSON；中继必须放行同样的体积，否则图片/文件走中继必 413。
      bodyLimit: 36 * 1024 * 1024,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      schema: {
        tags: ['relay'],
        summary: '手机经中继访问工作台网关',
      },
    },
    async (request, reply) => {
      const workbenchId = (request.params as { workbenchId: string }).workbenchId
      const exists = await app.db
        .select({ id: workbenches.id, secretHash: workbenches.secretHash })
        .from(workbenches)
        .where(eq(workbenches.id, workbenchId))
        .limit(1)
      if (exists.length === 0) {
        return reply.code(404).send({ error: { code: 'workbench_not_found', message: '工作台不存在' } })
      }
      if (!app.relay.isOnline(workbenchId)) {
        return reply.code(503).send({
          error: { code: 'workbench_offline', message: '工作台不在线，请确认电脑端正在运行', retryable: true },
        })
      }

      const wildcard = (request.params as Record<string, string>)['*'] ?? ''
      const rawUrl = request.raw.url ?? ''
      const queryIndex = rawUrl.indexOf('?')
      const query = queryIndex >= 0 ? rawUrl.slice(queryIndex) : ''
      const relayRequest: Omit<RelayRequest, 'id'> = {
        method: request.method,
        path: `/${wildcard}${query}`,
        headers: forwardedHeaders(request.headers),
        body: encodeBody(request.body),
      }

      const peer = app.relay.sockets.peers.get(workbenchId)
      if (peer && peer.secretHash === exists[0]!.secretHash) {
        peer.forward(relayRequest, reply)
        return reply
      }
      if (peer) app.relay.sockets.disconnect(workbenchId)
      if (request.method === 'GET' && wildcard.endsWith('/follow')) {
        return reply.code(503).send({ error: { code: 'stream_unavailable', message: '当前连接仅支持轮询' } })
      }

      let response: RelayResponse
      try {
        response = await app.relay.enqueue(workbenchId, relayRequest, 30_000)
      } catch (error) {
        app.log.error({ err: error, workbenchId }, '中继转发失败')
        return reply
          .code(504)
          .send({ error: { code: 'workbench_timeout', message: '工作台响应超时', retryable: true } })
      }

      if (response.status === 504 && response.id === '') {
        return reply.code(504).send({
          error: { code: 'workbench_timeout', message: '工作台响应超时', retryable: true },
        })
      }
      const contentType = response.headers['content-type'] ?? 'application/json'
      return reply.code(response.status).header('content-type', contentType).send(
        response.body === null ? '' : Buffer.from(response.body, 'base64'),
      )
    },
  )
}

/** 只转发网关需要的头；中继自己用的 x-workbench-* 不能带下去。 */
function forwardedHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of ['authorization', 'accept', 'content-type']) {
    const value = headers[key]
    if (typeof value === 'string' && value !== '') result[key] = value
  }
  return result
}

/** 请求体统一用 base64 传输：JSON、空体和二进制都不会被编解码破坏。 */
function encodeBody(body: unknown): string | null {
  if (body === undefined || body === null) return null
  if (Buffer.isBuffer(body)) return body.toString('base64')
  if (typeof body === 'string') return Buffer.from(body).toString('base64')
  return Buffer.from(JSON.stringify(body)).toString('base64')
}