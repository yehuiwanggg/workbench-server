import { relayGatewayUrl } from '../relay.js'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, eq, isNotNull, or } from 'drizzle-orm'
import { importJWK } from 'jose'
import { z } from 'zod'
import { workbenches, grants, devices, tasks, taskEvents, queuedTasks } from '../db/schema.js'
import { errors } from '../errors.js'
import { newId, sha256 } from '../ids.js'
import { writeAudit } from '../audit.js'
import { assertWorkbenchSecret } from '../workbench-auth.js'

const jwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().min(1),
  y: z.string().min(1),
})

const workbenchPublicSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string().nullable(),
  gatewayUrl: z.string().nullable(),
  online: z.boolean(),
  relayOnline: z.boolean(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
})

/** 兼容旧客户端上报的地址，不将它用于手机路由。 */
const gatewayUrlSchema = z
  .string()
  .trim()
  .max(300)
  .url()
  .refine((value) => /^https?:\/\//i.test(value), { message: '网关地址必须是 http(s) URL' })

export const workbenchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/workbenches',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['workbenches'],
        summary: '注册当前桌面工作台',
        body: z.object({
          name: z.string().trim().min(1).max(32),
          installationId: z.string().uuid().optional(),
          publicKey: jwkSchema,
          secret: z.string().min(32).max(128),
          version: z.string().trim().max(32).optional(),
          gatewayUrl: gatewayUrlSchema.optional(),
        }),
        response: { 201: z.object({ workbench: workbenchPublicSchema }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const { installationId, name, publicKey, secret, version, gatewayUrl } = request.body
      // 先验证公钥是可用的 P-256 公钥，避免把垃圾 JWK 存进库
      try {
        await importJWK(publicKey, 'ES256')
      } catch {
        throw errors.invalidRequest('工作台公钥格式不正确')
      }
      const now = new Date()
      const secretHash = sha256(secret)
      // 旧客户端没有实例标识，独立注册，避免同名设备互相轮换凭据。
      const candidate = newId('wb')
      const fields = {
        name,
        publicKey: JSON.stringify(publicKey),
        secretHash,
        version: version ?? null,
        gatewayUrl: gatewayUrl ?? null,
        lastSeenAt: now,
      }
      const [saved] = await app.db.insert(workbenches)
        .values({ id: candidate, userId, installationId, ...fields, createdAt: now })
        .onConflictDoUpdate({
          target: [workbenches.userId, workbenches.installationId],
          set: fields,
        })
        .returning()
      const id = saved!.id
      if (id !== candidate) app.relay.sockets.disconnect(id)
      await writeAudit(app.db, {
        actorId: userId,
        action: 'workbench.register',
        targetType: 'workbench',
        targetId: id,
        meta: { name, reused: id !== candidate },
      })
      reply.code(201)
      return {
        workbench: {
          id,
          name,
          version: version ?? null,
          gatewayUrl: relayGatewayUrl(app.appConfig.publicUrl, id),
          relayOnline: app.relay.isOnline(id),
          online: true,
          lastSeenAt: now.toISOString(),
          createdAt: saved!.createdAt.toISOString(),
        },
      }
    },
  )

  app.get(
    '/workbenches',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['workbenches'],
        summary: '我的工作台列表（含在线状态）',
        response: { 200: z.object({ workbenches: z.array(workbenchPublicSchema) }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const rows = await app.db.select().from(workbenches).where(eq(workbenches.userId, userId))
      const now = Date.now()
      const windowMs = app.appConfig.workbenchOnlineWindowSeconds * 1000
      const list = rows
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((row) => ({
          id: row.id,
          name: row.name,
          version: row.version,
          gatewayUrl: relayGatewayUrl(app.appConfig.publicUrl, row.id),
          relayOnline: app.relay.isOnline(row.id),
          online: Boolean(row.lastSeenAt && now - row.lastSeenAt.getTime() <= windowMs),
          lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        }))
      return { workbenches: list }
    },
  )

  app.post(
    '/workbenches/:id/heartbeat',
    {
      schema: {
        tags: ['workbenches'],
        summary: '工作台心跳（用工作台密钥认证）',
        params: z.object({ id: z.string() }),
        body: z.object({
          version: z.string().trim().max(32).optional(),
          gatewayUrl: gatewayUrlSchema.optional(),
        }),
        response: { 200: z.object({ ok: z.boolean(), serverTime: z.string(), revokedDeviceIds: z.array(z.string()) }) },
      },
    },
    async (request) => {
      const secret = request.headers['x-workbench-secret']
      const workbench = await assertWorkbenchSecret(
        app,
        request.params.id,
        Array.isArray(secret) ? secret[0] : secret,
      )
      await app.db
        .update(workbenches)
        .set({
          lastSeenAt: new Date(),
          version: request.body.version ?? workbench.version,
          gatewayUrl: request.body.gatewayUrl ?? workbench.gatewayUrl,
        })
        .where(eq(workbenches.id, workbench.id))
      const revoked = await app.db.select({ id: grants.deviceId }).from(grants)
        .innerJoin(devices, eq(devices.id, grants.deviceId))
        .where(and(eq(grants.workbenchId, workbench.id), or(isNotNull(grants.revokedAt), isNotNull(devices.revokedAt))))
      return { ok: true, serverTime: new Date().toISOString(), revokedDeviceIds: revoked.map(row => row.id) }
    },
  )

  app.delete(
    '/workbenches/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['workbenches'],
        summary: '移除工作台（同时吊销所有设备授权）',
        params: z.object({ id: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const rows = await app.db
        .select()
        .from(workbenches)
        .where(and(eq(workbenches.id, request.params.id), eq(workbenches.userId, userId)))
        .limit(1)
      if (!rows[0]) throw errors.notFound('工作台不存在')
      // 先清授权再删工作台：否则设备列表会留下指向不存在工作台的悬空授权
      await app.db.delete(grants).where(eq(grants.workbenchId, request.params.id))
      // 工作台删除后任务与事件不再属于任何可用工作台，一并清理。
      await app.db.delete(taskEvents).where(eq(taskEvents.workbenchId, request.params.id))
      await app.db.delete(tasks).where(eq(tasks.workbenchId, request.params.id))
      await app.db.delete(queuedTasks).where(eq(queuedTasks.workbenchId, request.params.id))
      await app.db.delete(workbenches).where(eq(workbenches.id, request.params.id))
      app.relay.sockets.disconnect(request.params.id)
      await writeAudit(app.db, {
        actorId: userId,
        action: 'workbench.remove',
        targetType: 'workbench',
        targetId: request.params.id,
      })
      reply.code(204)
      return null
    },
  )
}
