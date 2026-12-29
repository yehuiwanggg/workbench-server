import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, asc, desc, eq, gt, lte, isNull, isNotNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { pushDevices, queuedTasks, workbenches } from '../db/schema.js'
import { errors } from '../errors.js'
import { newId } from '../ids.js'
import { writeAudit } from '../audit.js'
import { assertWorkbenchSecret } from '../workbench-auth.js'

const statusSchema = z.enum(['queued', 'claimed', 'done', 'failed', 'cancelled', 'expired'])
const STALE_CLAIM_MS = 2 * 60_000

const taskSchema = z.object({
  id: z.string(),
  workbenchId: z.string(),
  sessionId: z.string(),
  prompt: z.string(),
  title: z.string(),
  status: statusSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  claimedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  error: z.string(),
})

function viewOf(row: typeof queuedTasks.$inferSelect, now = Date.now()) {
  const expired = row.dispatchStartedAt === null && row.expiresAt.getTime() <= now && (row.status === 'queued'
    || (row.status === 'claimed' && (row.claimedAt?.getTime() ?? 0) <= now - STALE_CLAIM_MS))
  return {
    id: row.id,
    workbenchId: row.workbenchId,
    sessionId: row.sessionId,
    prompt: row.prompt,
    title: row.title,
    status: (expired ? 'expired' : row.status === 'queued' && row.dispatchStartedAt !== null ? 'claimed' : row.status) as z.infer<typeof statusSchema>,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    claimedAt: row.claimedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    error: row.error,
  }
}

export const queuedTaskRoutes: FastifyPluginAsyncZod = async (app) => {
  /** 手机创建离线任务：只能排到自己账号下的工作台。 */
  app.post(
    '/queued-tasks',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['queued-tasks'],
        summary: '创建离线任务（工作台离线时排队）',
        body: z.object({
          workbenchId: z.string().trim().min(1).max(120),
          sessionId: z.string().trim().min(1).max(200),
          prompt: z.string().trim().min(1).max(4000),
          title: z.string().trim().max(120).optional(),
          expiresInMinutes: z.coerce.number().int().min(1).max(7 * 24 * 60).optional(),
        }),
        response: { 201: z.object({ task: taskSchema }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const workbenchRows = await app.db
        .select({ id: workbenches.id })
        .from(workbenches)
        .where(and(eq(workbenches.id, request.body.workbenchId), eq(workbenches.userId, userId)))
        .limit(1)
      if (!workbenchRows[0]) throw errors.notFound('工作台不存在')
      const now = new Date()
      const expiresAt = new Date(now.getTime() + (request.body.expiresInMinutes ?? 120) * 60_000)
      const id = newId('qtask')
      const [saved] = await app.db
        .insert(queuedTasks)
        .values({
          id,
          userId,
          workbenchId: request.body.workbenchId,
          sessionId: request.body.sessionId,
          prompt: request.body.prompt,
          title: request.body.title ?? '',
          status: 'queued',
          createdAt: now,
          expiresAt,
        })
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        action: 'queued_task.create',
        targetType: 'queued_task',
        targetId: id,
        meta: { workbenchId: request.body.workbenchId, sessionId: request.body.sessionId },
      })
      reply.code(201)
      return { task: viewOf(saved!) }
    },
  )

  /** 手机查看自己的离线任务（默认全部，可按工作台过滤）。 */
  app.get(
    '/queued-tasks',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['queued-tasks'],
        summary: '我的离线任务列表',
        querystring: z.object({
          workbenchId: z.string().trim().max(120).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
        response: { 200: z.object({ tasks: z.array(taskSchema) }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const conditions = [eq(queuedTasks.userId, userId)]
      if (request.query.workbenchId) conditions.push(eq(queuedTasks.workbenchId, request.query.workbenchId))
      const rows = await app.db
        .select()
        .from(queuedTasks)
        .where(and(...conditions))
        .orderBy(desc(queuedTasks.createdAt))
        .limit(request.query.limit ?? 100)
      const now = Date.now()
      return { tasks: rows.map((row) => viewOf(row, now)) }
    },
  )

  /** 手机取消还没被领取的离线任务。 */
  app.delete(
    '/queued-tasks/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['queued-tasks'],
        summary: '取消离线任务',
        params: z.object({ id: z.string() }),
        response: { 200: z.object({ task: taskSchema }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const rows = await app.db
        .select()
        .from(queuedTasks)
        .where(and(eq(queuedTasks.id, request.params.id), eq(queuedTasks.userId, userId)))
        .limit(1)
      const row = rows[0]
      if (!row) throw errors.notFound('离线任务不存在')
      if (row.status !== 'queued' || row.dispatchStartedAt !== null) throw errors.conflict('queued_task_not_cancellable', '任务已被领取或已结束，不能取消')
      const [updated] = await app.db
        .update(queuedTasks)
        .set({ status: 'cancelled', completedAt: new Date() })
        .where(and(eq(queuedTasks.id, row.id), eq(queuedTasks.status, 'queued'), isNull(queuedTasks.dispatchStartedAt)))
        .returning()
      if (!updated) throw errors.conflict('queued_task_not_cancellable', '任务已被领取或已结束，不能取消')
      await writeAudit(app.db, {
        actorId: userId,
        action: 'queued_task.cancel',
        targetType: 'queued_task',
        targetId: row.id,
      })
      return { task: viewOf(updated) }
    },
  )

  /** 工作台领取下一条离线任务：过期任务标 expired，卡住超过 2 分钟的 claimed 任务允许重新领取。 */
  app.post(
    '/workbenches/:id/queued-tasks/claim',
    {
      schema: {
        tags: ['queued-tasks'],
        summary: '工作台领取离线任务（工作台密钥认证）',
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({
            task: z.object({
              id: z.string(),
              sessionId: z.string(),
              prompt: z.string(),
              title: z.string(),
              expiresAt: z.string(),
            }).nullable(),
          }),
        },
      },
    },
    async (request) => {
      const secret = request.headers['x-workbench-secret']
      const workbench = await assertWorkbenchSecret(app, request.params.id, Array.isArray(secret) ? secret[0] : secret)
      const now = new Date()
      const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS)
      const claimed = await app.db.transaction(async (tx) => {
        await tx
          .update(queuedTasks)
          .set({ status: 'expired', completedAt: now })
          .where(and(
            eq(queuedTasks.workbenchId, workbench.id),
            eq(queuedTasks.status, 'queued'),
            lte(queuedTasks.expiresAt, now),
            isNull(queuedTasks.dispatchStartedAt),
          ))
        await tx
          .update(queuedTasks)
          .set({ status: 'expired', completedAt: now })
          .where(and(
            eq(queuedTasks.workbenchId, workbench.id),
            eq(queuedTasks.status, 'claimed'),
            lte(queuedTasks.claimedAt, staleBefore),
            lte(queuedTasks.expiresAt, now),
            isNull(queuedTasks.dispatchStartedAt),
          ))
        await tx
          .update(queuedTasks)
          .set({ status: 'queued', claimedAt: null })
          .where(and(
            eq(queuedTasks.workbenchId, workbench.id),
            eq(queuedTasks.status, 'claimed'),
            lte(queuedTasks.claimedAt, staleBefore),
          ))
        const rows = await tx
          .select()
          .from(queuedTasks)
          .where(and(
            eq(queuedTasks.workbenchId, workbench.id),
            eq(queuedTasks.status, 'queued'),
            or(gt(queuedTasks.expiresAt, now), isNotNull(queuedTasks.dispatchStartedAt)),
          ))
          .orderBy(asc(queuedTasks.createdAt))
          .limit(1)
        const row = rows[0]
        if (!row) return null
        const updated = await tx
          .update(queuedTasks)
          .set({ status: 'claimed', claimedAt: now })
          .where(and(eq(queuedTasks.id, row.id), eq(queuedTasks.status, 'queued')))
          .returning()
        return updated[0] ?? null
      })
      if (!claimed) return { task: null }
      return {
        task: {
          id: claimed.id,
          sessionId: claimed.sessionId,
          prompt: claimed.prompt,
          title: claimed.title,
          expiresAt: claimed.expiresAt.toISOString(),
        },
      }
    },
  )

  /** Renew the claim while the exact DSH turn is queued, running or waiting. */
  app.post('/workbenches/:id/queued-tasks/:taskId/renew', {
    schema: {
      tags: ['queued-tasks'],
      summary: '工作台续约执行中的离线任务',
      params: z.object({ id: z.string(), taskId: z.string() }),
      response: { 200: z.object({ ok: z.boolean() }) },
    },
  }, async (request) => {
    const secret = request.headers['x-workbench-secret']
    const workbench = await assertWorkbenchSecret(app, request.params.id, Array.isArray(secret) ? secret[0] : secret)
    const now = new Date()
    const [updated] = await app.db.update(queuedTasks).set({
      claimedAt: now,
      dispatchStartedAt: sql`coalesce(${queuedTasks.dispatchStartedAt}, now())`,
    })
      .where(and(eq(queuedTasks.workbenchId, workbench.id), eq(queuedTasks.id, request.params.taskId),
        eq(queuedTasks.status, 'claimed')))
      .returning({ id: queuedTasks.id })
    return { ok: Boolean(updated) }
  })

  /** 工作台回传执行结果；重复回传幂等。 */
  app.post(
    '/workbenches/:id/queued-tasks/:taskId/complete',
    {
      schema: {
        tags: ['queued-tasks'],
        summary: '工作台回传离线任务结果（工作台密钥认证）',
        params: z.object({ id: z.string(), taskId: z.string() }),
        body: z.object({ ok: z.boolean(), error: z.string().trim().max(500).optional() }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (request) => {
      const secret = request.headers['x-workbench-secret']
      const workbench = await assertWorkbenchSecret(app, request.params.id, Array.isArray(secret) ? secret[0] : secret)
      const rows = await app.db
        .select()
        .from(queuedTasks)
        .where(and(eq(queuedTasks.id, request.params.taskId), eq(queuedTasks.workbenchId, workbench.id)))
        .limit(1)
      const row = rows[0]
      if (!row) throw errors.notFound('离线任务不存在')
      if (row.status === 'done' || row.status === 'failed') return { ok: true }
      if (row.status === 'cancelled' || row.status === 'expired') {
        throw errors.conflict('queued_task_closed', '离线任务已取消或过期')
      }
      const [updated] = await app.db
        .update(queuedTasks)
        .set({
          status: request.body.ok ? 'done' : 'failed',
          completedAt: new Date(),
          error: request.body.ok ? '' : (request.body.error ?? ''),
        })
        .where(and(eq(queuedTasks.id, row.id), eq(queuedTasks.status, 'claimed')))
        .returning()
      if (!updated) throw errors.conflict('queued_task_closed', '离线任务已取消、过期或不在执行中')
      await writeAudit(app.db, {
        actorId: workbench.userId,
        action: request.body.ok ? 'queued_task.done' : 'queued_task.failed',
        targetType: 'queued_task',
        targetId: row.id,
        meta: { error: request.body.ok ? '' : (request.body.error ?? '') },
      })
      if (app.push.configured) {
        const devices = await app.db
          .select({ clientId: pushDevices.clientId })
          .from(pushDevices)
          .where(eq(pushDevices.userId, workbench.userId))
        if (devices.length > 0) {
          await app.push.send({
            title: 'Workbench',
            body: request.body.ok ? '离线任务已完成' : '离线任务执行失败',
            data: {
              workbenchId: workbench.id,
              sessionId: row.sessionId,
              queuedTaskId: row.id,
              state: request.body.ok ? 'queued_task_done' : 'queued_task_failed',
            },
            clientIds: devices.map((item) => item.clientId),
          })
        }
      }
      return { ok: true }
    },
  )
}
