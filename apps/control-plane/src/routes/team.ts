import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { auditLogs, memberships, orgs, users } from '../db/schema.js'
import { errors } from '../errors.js'
import { writeAudit } from '../audit.js'

const roleSchema = z.enum(['admin', 'member'])

const memberSchema = z.object({
  userId: z.string(),
  username: z.string(),
  displayName: z.string(),
  role: z.string(),
  createdAt: z.string(),
})

async function membershipOf(app: Parameters<FastifyPluginAsyncZod>[0], orgId: string, userId: string) {
  const rows = await app.db
    .select()
    .from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
    .limit(1)
  return rows[0] ?? null
}

/** 组织成员管理第一版：所有者/管理员可以添加成员、改角色、移除成员。 */
export const teamRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/orgs/:id/audit',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['team'],
        summary: '组织审计日志（所有者/管理员）',
        params: z.object({ id: z.string() }),
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
        response: {
          200: z.object({
            entries: z.array(z.object({
              id: z.string(),
              actorId: z.string().nullable(),
              actorUsername: z.string(),
              actorDisplayName: z.string(),
              action: z.string(),
              targetType: z.string().nullable(),
              targetId: z.string().nullable(),
              meta: z.unknown(),
              createdAt: z.string(),
            })),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const mine = await membershipOf(app, request.params.id, userId)
      if (!mine) throw errors.notFound('组织不存在')
      if (mine.role !== 'owner' && mine.role !== 'admin') throw errors.forbidden('只有所有者或管理员可以查看审计日志')
      const rows = await app.db
        .select({
          id: auditLogs.id,
          actorId: auditLogs.actorId,
          action: auditLogs.action,
          targetType: auditLogs.targetType,
          targetId: auditLogs.targetId,
          meta: auditLogs.meta,
          createdAt: auditLogs.createdAt,
          username: users.username,
          displayName: users.displayName,
        })
        .from(auditLogs)
        .leftJoin(users, eq(users.id, auditLogs.actorId))
        .where(eq(auditLogs.orgId, request.params.id))
        .orderBy(desc(auditLogs.createdAt))
        .limit(request.query.limit ?? 50)
      return {
        entries: rows.map((row) => ({
          id: row.id,
          actorId: row.actorId,
          actorUsername: row.username ?? '',
          actorDisplayName: row.displayName ?? '',
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          meta: row.meta,
          createdAt: row.createdAt.toISOString(),
        })),
      }
    },
  )

  app.get(
    '/orgs/:id/members',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['team'],
        summary: '组织成员列表（成员可见）',
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({
            org: z.object({ id: z.string(), name: z.string(), type: z.string(), ownerId: z.string() }),
            myRole: z.string(),
            members: z.array(memberSchema),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const mine = await membershipOf(app, request.params.id, userId)
      const orgRows = await app.db.select().from(orgs).where(eq(orgs.id, request.params.id)).limit(1)
      const org = orgRows[0]
      if (!mine || !org) throw errors.notFound('组织不存在')
      const rows = await app.db
        .select({
          userId: memberships.userId,
          role: memberships.role,
          createdAt: memberships.createdAt,
          username: users.username,
          displayName: users.displayName,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.orgId, org.id))
      return {
        org: { id: org.id, name: org.name, type: org.type, ownerId: org.ownerId },
        myRole: mine.role,
        members: rows
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((row) => ({
            userId: row.userId,
            username: row.username,
            displayName: row.displayName,
            role: row.role,
            createdAt: row.createdAt.toISOString(),
          })),
      }
    },
  )

  app.post(
    '/orgs/:id/members',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['team'],
        summary: '添加组织成员（所有者/管理员）',
        params: z.object({ id: z.string() }),
        body: z.object({
          username: z.string().trim().min(1).max(32),
          role: roleSchema.default('member'),
        }),
        response: { 201: z.object({ member: memberSchema }) },
      },
    },
    async (request, reply) => {
      const actorId = request.auth!.userId
      const mine = await membershipOf(app, request.params.id, actorId)
      if (!mine) throw errors.notFound('组织不存在')
      if (mine.role !== 'owner' && mine.role !== 'admin') throw errors.forbidden('只有所有者或管理员可以管理成员')
      const targetRows = await app.db
        .select()
        .from(users)
        .where(eq(users.username, request.body.username.toLowerCase()))
        .limit(1)
      const target = targetRows[0]
      if (!target) throw errors.notFound('账号不存在')
      const existing = await membershipOf(app, request.params.id, target.id)
      if (existing?.role === 'owner') throw errors.conflict('already_owner', '不能修改组织所有者')
      if (mine.role === 'admin' && ((existing && existing.role === 'admin') || request.body.role === 'admin')) {
        throw errors.forbidden('管理员不能修改其他管理员或设置管理员')
      }
      const now = new Date()
      if (existing) {
        await app.db.update(memberships).set({ role: request.body.role }).where(
          and(eq(memberships.orgId, request.params.id), eq(memberships.userId, target.id)),
        )
      } else {
        await app.db.insert(memberships).values({
          userId: target.id,
          orgId: request.params.id,
          role: request.body.role,
          createdAt: now,
        })
      }
      await writeAudit(app.db, {
        actorId,
        orgId: request.params.id,
        action: existing ? 'org.member_update' : 'org.member_add',
        targetType: 'user',
        targetId: target.id,
        meta: { role: request.body.role },
      })
      reply.code(201)
      return {
        member: {
          userId: target.id,
          username: target.username,
          displayName: target.displayName,
          role: request.body.role,
          createdAt: (existing?.createdAt ?? now).toISOString(),
        },
      }
    },
  )

  app.patch(
    '/orgs/:id/members/:userId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['team'],
        summary: '修改组织成员角色（所有者/管理员）',
        params: z.object({ id: z.string(), userId: z.string() }),
        body: z.object({ role: roleSchema }),
        response: { 200: z.object({ member: memberSchema }) },
      },
    },
    async (request) => {
      const actorId = request.auth!.userId
      const mine = await membershipOf(app, request.params.id, actorId)
      if (!mine) throw errors.notFound('组织不存在')
      if (mine.role !== 'owner' && mine.role !== 'admin') throw errors.forbidden('只有所有者或管理员可以管理成员')
      const target = await membershipOf(app, request.params.id, request.params.userId)
      if (!target) throw errors.notFound('成员不存在')
      if (target.role === 'owner') throw errors.forbidden('不能修改组织所有者')
      if (mine.role === 'admin' && (target.role === 'admin' || request.body.role === 'admin')) {
        throw errors.forbidden('管理员不能修改其他管理员')
      }
      await app.db
        .update(memberships)
        .set({ role: request.body.role })
        .where(and(eq(memberships.orgId, request.params.id), eq(memberships.userId, request.params.userId)))
      const userRows = await app.db.select().from(users).where(eq(users.id, request.params.userId)).limit(1)
      const user = userRows[0]
      await writeAudit(app.db, {
        actorId,
        orgId: request.params.id,
        action: 'org.member_update',
        targetType: 'user',
        targetId: request.params.userId,
        meta: { role: request.body.role },
      })
      return {
        member: {
          userId: request.params.userId,
          username: user?.username ?? '',
          displayName: user?.displayName ?? '',
          role: request.body.role,
          createdAt: target.createdAt.toISOString(),
        },
      }
    },
  )

  app.delete(
    '/orgs/:id/members/:userId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['team'],
        summary: '移除组织成员或退出组织',
        params: z.object({ id: z.string(), userId: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const actorId = request.auth!.userId
      const mine = await membershipOf(app, request.params.id, actorId)
      if (!mine) throw errors.notFound('组织不存在')
      const target = await membershipOf(app, request.params.id, request.params.userId)
      if (!target) throw errors.notFound('成员不存在')
      if (target.role === 'owner') throw errors.forbidden('不能移除组织所有者')
      const leavingSelf = actorId === request.params.userId
      if (!leavingSelf) {
        if (mine.role !== 'owner' && mine.role !== 'admin') throw errors.forbidden('只有所有者或管理员可以移除成员')
        if (mine.role === 'admin' && target.role === 'admin') throw errors.forbidden('管理员不能移除其他管理员')
      }
      await app.db
        .delete(memberships)
        .where(and(eq(memberships.orgId, request.params.id), eq(memberships.userId, request.params.userId)))
      await writeAudit(app.db, {
        actorId,
        orgId: request.params.id,
        action: leavingSelf ? 'org.member_leave' : 'org.member_remove',
        targetType: 'user',
        targetId: request.params.userId,
      })
      reply.code(204)
      return null
    },
  )
}
