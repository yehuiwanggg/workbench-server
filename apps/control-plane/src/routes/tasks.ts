import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, desc, eq, gt, ne, or } from 'drizzle-orm'
import { z } from 'zod'
import { pushDevices, tasks, taskEvents, workbenches } from '../db/schema.js'
import { assertWorkbenchSecret } from '../workbench-auth.js'

/** 任务状态与设计文档一致：等待回答/等待授权/暂停/失败/取消单独显示。 */
export const TASK_STATES = [
  'pending',
  'queued',
  'running',
  'waiting_input',
  'waiting_approval',
  'paused',
  'failed',
  'completed',
  'cancelled',
] as const

const taskStateSchema = z.enum(TASK_STATES)
const dataSchema = z.record(z.string(), z.unknown()).optional()

const taskEventSchema = z.object({
  eventId: z.string().trim().min(1).max(120),
  taskId: z.string().trim().min(1).max(200),
  sessionId: z.string().trim().max(200).optional(),
  project: z.string().trim().max(500).optional(),
  type: z.string().trim().max(40).optional(),
  state: taskStateSchema,
  title: z.string().trim().max(200).optional(),
  summary: z.string().trim().max(500).optional(),
  data: dataSchema,
  createdAt: z.string().datetime().optional(),
})

const publicEventSchema = z.object({
  seq: z.number().int(),
  workbenchId: z.string(),
  eventId: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  project: z.string(),
  type: z.string(),
  state: taskStateSchema,
  title: z.string(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
})

const publicTaskSchema = z.object({
  workbenchId: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  project: z.string(),
  title: z.string(),
  state: taskStateSchema,
  summary: z.string(),
  evidence: z.record(z.string(), z.unknown()).nullable(),
  updatedAt: z.string(),
})

function eventTimeOf(value: string | undefined): Date {
  if (value === undefined) return new Date()
  const time = new Date(value)
  return Number.isFinite(time.getTime()) ? time : new Date()
}

export const taskRoutes: FastifyPluginAsyncZod = async (app) => {
  /**
   * 桌面端上报任务事件（工作台密钥认证）。按 eventId 去重，重复提交不会重复写入；
   * 同一任务的最新状态写入 tasks 快照表，事件本身进 task_events 供手机按游标补齐。
   */
  app.post(
    '/workbenches/:id/tasks/events',
    {
      schema: {
        tags: ['tasks'],
        summary: '工作台上报任务状态与事件（用工作台密钥认证）',
        params: z.object({ id: z.string() }),
        body: z.object({ events: z.array(taskEventSchema).max(100) }),
        response: {
          200: z.object({
            ok: z.boolean(),
            accepted: z.number().int(),
            duplicates: z.number().int(),
            cursor: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const secret = request.headers['x-workbench-secret']
      const workbench = await assertWorkbenchSecret(
        app,
        request.params.id,
        Array.isArray(secret) ? secret[0] : secret,
      )
      // 同一批事件可能乱序到达：按事件时间升序处理，保证任务快照落到最后状态。
      const events = [...request.body.events].sort((left, right) => {
        const a = left.createdAt ? Date.parse(left.createdAt) : 0
        const b = right.createdAt ? Date.parse(right.createdAt) : 0
        return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0)
      })
      let accepted = 0
      let duplicates = 0
      let cursor = 0
      const notifyEvents: typeof events = []
      for (const event of events) {
        const createdAt = eventTimeOf(event.createdAt)
        await app.db.transaction(async (tx) => {
          await tx.select({ id: workbenches.id }).from(workbenches)
            .where(eq(workbenches.id, workbench.id)).for('update')
          const inserted = await tx
            .insert(taskEvents)
            .values({
              workbenchId: workbench.id,
              userId: workbench.userId,
              eventId: event.eventId,
              taskId: event.taskId,
              sessionId: event.sessionId ?? '',
              project: event.project ?? '',
              type: event.type ?? 'state',
              state: event.state,
              title: event.title ?? '',
              summary: event.summary ?? '',
              data: event.data ?? null,
              createdAt,
            })
            .onConflictDoNothing({ target: [taskEvents.workbenchId, taskEvents.eventId] })
            .returning({ seq: taskEvents.seq })
          const saved = inserted[0]
          if (!saved) {
            duplicates += 1
            return
          }
          const previousRows = await tx
            .select({ state: tasks.state, updatedAt: tasks.updatedAt })
            .from(tasks)
            .where(and(eq(tasks.workbenchId, workbench.id), event.sessionId
              ? or(eq(tasks.taskId, event.taskId), eq(tasks.sessionId, event.sessionId))
              : eq(tasks.taskId, event.taskId)))
            .orderBy(desc(tasks.updatedAt))
            .limit(1)
          accepted += 1
          cursor = Math.max(cursor, saved.seq)
          if (previousRows[0] && previousRows[0].updatedAt > createdAt) return
          if (!previousRows[0] || previousRows[0].state !== event.state) notifyEvents.push(event)
          const fields = {
            userId: workbench.userId,
            sessionId: event.sessionId ?? '',
            project: event.project ?? '',
            title: event.title ?? '',
            state: event.state,
            summary: event.summary ?? '',
            evidence: event.data ?? null,
            lastEventId: event.eventId,
            updatedAt: createdAt,
          }
          await tx
            .insert(tasks)
            .values({ workbenchId: workbench.id, taskId: event.taskId, ...fields })
            .onConflictDoUpdate({
              target: [tasks.workbenchId, tasks.taskId],
              set: fields,
            })
          // 同一会话只保留最新任务快照：清理历史上按 updatedAt 拆出的旧 taskId 行，
          // 避免首页同时出现同一会话的多个「运行中」任务。
          if (event.sessionId) {
            await tx
              .delete(tasks)
              .where(and(
                eq(tasks.workbenchId, workbench.id),
                eq(tasks.sessionId, event.sessionId),
                ne(tasks.taskId, event.taskId),
              ))
          }
        })
      }
      // 只对最终状态需要提醒的任务发系统推送；正文不包含任务标题/摘要，避免锁屏泄露内容。
      if (app.push.configured && notifyEvents.length > 0) {
        const notifyStates = new Set(['waiting_input', 'waiting_approval', 'completed', 'failed'])
        const latest = new Map<string, (typeof notifyEvents)[number]>()
        for (const event of notifyEvents) latest.set(event.sessionId || event.taskId, event)
        const devices = await app.db
          .select({ clientId: pushDevices.clientId })
          .from(pushDevices)
          .where(eq(pushDevices.userId, workbench.userId))
        const clientIds = devices.map((item) => item.clientId)
        if (clientIds.length > 0) {
          for (const event of latest.values()) {
            if (!notifyStates.has(event.state)) continue
            const body = event.state === 'waiting_input'
              ? '有任务需要你回答'
              : event.state === 'waiting_approval'
                ? '有任务需要你授权'
                : event.state === 'failed'
                  ? '有任务执行失败'
                  : '有任务已完成'
            await app.push.send({
              title: 'Workbench',
              body,
              data: {
                workbenchId: workbench.id,
                taskId: event.taskId,
                sessionId: event.sessionId ?? '',
                state: event.state,
              },
              clientIds,
            })
          }
        }
      }
      return { ok: true, accepted, duplicates, cursor }
    },
  )

  /** 手机端任务流：返回游标之后的事件 + 当前任务快照，只能看到自己账号的工作台。 */
  app.get(
    '/tasks',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['tasks'],
        summary: '任务事件流与当前任务快照（按游标补齐）',
        querystring: z.object({
          cursor: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
          workbenchId: z.string().trim().max(120).optional(),
        }),
        response: {
          200: z.object({
            ok: z.boolean(),
            events: z.array(publicEventSchema),
            tasks: z.array(publicTaskSchema),
            cursor: z.number().int(),
            hasMore: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const cursor = request.query.cursor ?? 0
      const limit = request.query.limit ?? 50
      const workbenchId = request.query.workbenchId?.trim() ?? ''
      const eventConditions = [eq(taskEvents.userId, userId), gt(taskEvents.seq, cursor)]
      const taskConditions = [eq(tasks.userId, userId)]
      if (workbenchId !== '') {
        eventConditions.push(eq(taskEvents.workbenchId, workbenchId))
        taskConditions.push(eq(tasks.workbenchId, workbenchId))
      }
      const eventRows = await app.db
        .select()
        .from(taskEvents)
        .where(and(...eventConditions))
        .orderBy(taskEvents.seq)
        .limit(limit)
      const taskRows = await app.db
        .select()
        .from(tasks)
        .where(and(...taskConditions))
        .orderBy(desc(tasks.updatedAt))
        .limit(200)
      const last = eventRows[eventRows.length - 1]
      return {
        ok: true,
        events: eventRows.map((row) => ({
          seq: row.seq,
          workbenchId: row.workbenchId,
          eventId: row.eventId,
          taskId: row.taskId,
          sessionId: row.sessionId,
          project: row.project,
          type: row.type,
          state: row.state as (typeof TASK_STATES)[number],
          title: row.title,
          summary: row.summary,
          data: row.data ?? null,
          createdAt: row.createdAt.toISOString(),
        })),
        tasks: taskRows.map((row) => ({
          workbenchId: row.workbenchId,
          taskId: row.taskId,
          sessionId: row.sessionId,
          project: row.project,
          title: row.title,
          state: row.state as (typeof TASK_STATES)[number],
          summary: row.summary,
          evidence: row.evidence ?? null,
          updatedAt: row.updatedAt.toISOString(),
        })),
        cursor: last ? last.seq : cursor,
        hasMore: eventRows.length === limit,
      }
    },
  )
}
