import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { pushDevices } from '../db/schema.js'
import { errors } from '../errors.js'

export const pushRoutes: FastifyPluginAsyncZod = async (app) => {
  /** 手机上报推送客户端标识；同一 clientId 重新登录其他账号时归属改为新账号。 */
  app.post(
    '/push/devices',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['push'],
        summary: '注册系统推送客户端标识',
        body: z.object({
          clientId: z.string().trim().min(8).max(200),
          platform: z.enum(['android', 'ios']).default('android'),
        }),
        response: { 201: z.object({ ok: z.boolean() }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const now = new Date()
      await app.db
        .insert(pushDevices)
        .values({
          clientId: request.body.clientId,
          userId,
          platform: request.body.platform,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: pushDevices.clientId,
          set: { userId, platform: request.body.platform, updatedAt: now },
        })
      reply.code(201)
      return { ok: true }
    },
  )

  app.delete(
    '/push/devices/:clientId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['push'],
        summary: '注销当前账号的推送客户端标识',
        params: z.object({ clientId: z.string().min(1).max(200) }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const clientId = decodeURIComponent(request.params.clientId)
      const rows = await app.db
        .select()
        .from(pushDevices)
        .where(and(eq(pushDevices.clientId, clientId), eq(pushDevices.userId, userId)))
        .limit(1)
      if (!rows[0]) throw errors.notFound('推送标识不存在')
      await app.db
        .delete(pushDevices)
        .where(and(eq(pushDevices.clientId, clientId), eq(pushDevices.userId, userId)))
      reply.code(204)
      return null
    },
  )
}
