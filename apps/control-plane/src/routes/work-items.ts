import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { memberships, orgs, projectShares, projects, users, workItems } from '../db/schema.js'
import { errors } from '../errors.js'
import { newId } from '../ids.js'
import { writeAudit } from '../audit.js'
import { projectAccessOf } from './projects.js'

const statusSchema = z.enum(['todo', 'doing', 'review', 'done'])
const itemStatusSchema = z.enum(['todo', 'doing'])

const workItemSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  description: z.string(),
  status: statusSchema,
  assigneeUserId: z.string().nullable(),
  assigneeUsername: z.string(),
  assigneeDisplayName: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  submittedAt: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  reviewNote: z.string(),
})

async function projectOf(app: Parameters<FastifyPluginAsyncZod>[0], projectId: string) {
  const rows = await app.db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
  return rows[0] ?? null
}

async function itemOf(app: Parameters<FastifyPluginAsyncZod>[0], itemId: string) {
  const rows = await app.db.select().from(workItems).where(eq(workItems.id, itemId)).limit(1)
  return rows[0] ?? null
}

async function memberOf(app: Parameters<FastifyPluginAsyncZod>[0], orgId: string, userId: string) {
  const rows = await app.db
    .select()
    .from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
    .limit(1)
  return rows[0] ?? null
}

async function assertAssignee(app: Parameters<FastifyPluginAsyncZod>[0], orgId: string, userId: string | null | undefined): Promise<string | null> {
  const value = typeof userId === 'string' ? userId.trim() : ''
  if (value === '') return null
  const member = await memberOf(app, orgId, value)
  if (!member) throw errors.invalidRequest('只能分配给组织成员')
  return value
}

async function viewOf(
  app: Parameters<FastifyPluginAsyncZod>[0],
  item: typeof workItems.$inferSelect,
  user?: typeof users.$inferSelect | null,
) {
  let assignee = user ?? null
  if (assignee === null && item.assigneeUserId) {
    const rows = await app.db.select().from(users).where(eq(users.id, item.assigneeUserId)).limit(1)
    assignee = rows[0] ?? null
  }
  return {
    id: item.id,
    projectId: item.projectId,
    title: item.title,
    description: item.description,
    status: item.status as z.infer<typeof statusSchema>,
    assigneeUserId: item.assigneeUserId,
    assigneeUsername: assignee?.username ?? '',
    assigneeDisplayName: assignee?.displayName ?? '',
    createdBy: item.createdBy,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    submittedAt: item.submittedAt?.toISOString() ?? null,
    reviewedAt: item.reviewedAt?.toISOString() ?? null,
    reviewNote: item.reviewNote,
  }
}

/** 团队工作项：项目下的任务/需求分配、开始、提交评审、通过/退回与归档。 */
export const workItemRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/work-items/mine',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '分配给我或我创建的工作项（跨项目）',
        response: {
          200: z.object({
            items: z.array(workItemSchema.extend({
              projectName: z.string(),
              orgName: z.string(),
            })),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const myMemberships = await app.db.select().from(memberships).where(eq(memberships.userId, userId))
      const orgIds = myMemberships.map((item) => item.orgId)
      const shares = await app.db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.granteeType, 'user'), eq(projectShares.granteeId, userId)))
      const sharedProjectIds = shares.map((share) => share.projectId)
      const projectRows = await app.db.select().from(projects)
      const visible = projectRows.filter((project) =>
        orgIds.includes(project.ownerOrgId) || sharedProjectIds.includes(project.id))
      if (visible.length === 0) return { items: [] }
      const visibleIds = visible.map((project) => project.id)
      const rows = await app.db
        .select()
        .from(workItems)
        .where(and(
          inArray(workItems.projectId, visibleIds),
          isNull(workItems.archivedAt),
          or(eq(workItems.assigneeUserId, userId), eq(workItems.createdBy, userId)),
        ))
        .orderBy(desc(workItems.updatedAt))
        .limit(50)
      if (rows.length === 0) return { items: [] }
      const assigneeIds = Array.from(new Set(rows.map((row) => row.assigneeUserId).filter((id): id is string => Boolean(id))))
      const userRows = assigneeIds.length > 0
        ? await app.db.select().from(users).where(inArray(users.id, assigneeIds))
        : []
      const userById = new Map(userRows.map((row) => [row.id, row]))
      const orgRows = await app.db.select().from(orgs)
      const orgName = new Map(orgRows.map((row) => [row.id, row.name]))
      const projectById = new Map(visible.map((project) => [project.id, project]))
      return {
        items: await Promise.all(rows.map(async (row) => {
          const view = await viewOf(app, row, row.assigneeUserId ? userById.get(row.assigneeUserId) : null)
          const project = projectById.get(row.projectId)
          return {
            ...view,
            projectName: project?.name ?? '',
            orgName: orgName.get(row.ownerOrgId) ?? '',
          }
        })),
      }
    },
  )

  app.get(
    '/projects/:projectId/work-items',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '项目工作项列表',
        params: z.object({ projectId: z.string() }),
        response: { 200: z.object({ items: z.array(workItemSchema) }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const project = await projectOf(app, request.params.projectId)
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('项目不存在')
      const rows = await app.db
        .select()
        .from(workItems)
        .where(and(eq(workItems.projectId, project.id), isNull(workItems.archivedAt)))
        .orderBy(desc(workItems.updatedAt))
      const assigneeIds = Array.from(new Set(rows.map((row) => row.assigneeUserId).filter((id): id is string => Boolean(id))))
      const userRows = assigneeIds.length > 0
        ? await app.db.select().from(users).where(inArray(users.id, assigneeIds))
        : []
      const userById = new Map(userRows.map((row) => [row.id, row]))
      return {
        items: await Promise.all(rows.map((row) => viewOf(app, row, row.assigneeUserId ? userById.get(row.assigneeUserId) : null))),
      }
    },
  )

  app.post(
    '/projects/:projectId/work-items',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '创建工作项（组织成员或可编辑分享）',
        params: z.object({ projectId: z.string() }),
        body: z.object({
          title: z.string().trim().min(1).max(120),
          description: z.string().trim().max(2000).optional(),
          assigneeUserId: z.string().trim().max(80).nullable().optional(),
        }),
        response: { 201: z.object({ item: workItemSchema }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const project = await projectOf(app, request.params.projectId)
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('项目不存在')
      if (!access.canEdit) throw errors.forbidden('没有创建这个项目工作项的权限')
      const assigneeUserId = await assertAssignee(app, project.ownerOrgId, request.body.assigneeUserId)
      const now = new Date()
      const [saved] = await app.db
        .insert(workItems)
        .values({
          id: newId('wi'),
          projectId: project.id,
          ownerOrgId: project.ownerOrgId,
          title: request.body.title,
          description: request.body.description ?? '',
          status: 'todo',
          assigneeUserId,
          createdBy: userId,
          reviewNote: '',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.create',
        targetType: 'work_item',
        targetId: saved!.id,
        meta: { projectId: project.id },
      })
      reply.code(201)
      return { item: await viewOf(app, saved!) }
    },
  )

  app.patch(
    '/work-items/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '修改工作项标题/描述/负责人/状态（仅 todo/doing）',
        params: z.object({ id: z.string() }),
        body: z.object({
          title: z.string().trim().min(1).max(120).optional(),
          description: z.string().trim().max(2000).optional(),
          assigneeUserId: z.string().trim().max(80).nullable().optional(),
          status: itemStatusSchema.optional(),
        }),
        response: { 200: z.object({ item: workItemSchema }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const item = await itemOf(app, request.params.id)
      if (!item || item.archivedAt) throw errors.notFound('工作项不存在')
      const project = await projectOf(app, item.projectId)
      if (!project) throw errors.notFound('工作项不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('工作项不存在')
      if (!access.canEdit) throw errors.forbidden('没有修改这个工作项的权限')
      if (item.status === 'done' && request.body.status !== undefined) {
        throw errors.conflict('work_item_done', '已完成的工作项不能直接改状态')
      }
      const patch: Partial<typeof workItems.$inferInsert> = { updatedAt: new Date() }
      if (request.body.title !== undefined) patch.title = request.body.title
      if (request.body.description !== undefined) patch.description = request.body.description
      if (request.body.assigneeUserId !== undefined) {
        patch.assigneeUserId = await assertAssignee(app, project.ownerOrgId, request.body.assigneeUserId)
      }
      if (request.body.status !== undefined) patch.status = request.body.status
      const [updated] = await app.db.update(workItems).set(patch).where(eq(workItems.id, item.id)).returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.update',
        targetType: 'work_item',
        targetId: item.id,
      })
      return { item: await viewOf(app, updated!) }
    },
  )

  app.post(
    '/work-items/:id/submit',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '提交工作项评审',
        params: z.object({ id: z.string() }),
        response: { 200: z.object({ item: workItemSchema }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const item = await itemOf(app, request.params.id)
      if (!item || item.archivedAt) throw errors.notFound('工作项不存在')
      const project = await projectOf(app, item.projectId)
      if (!project) throw errors.notFound('工作项不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('工作项不存在')
      if (!access.canEdit) throw errors.forbidden('没有提交这个工作项的权限')
      if (item.status === 'done') throw errors.conflict('work_item_done', '工作项已完成')
      if (item.status === 'review') throw errors.conflict('work_item_in_review', '工作项已经在评审中')
      const now = new Date()
      const [updated] = await app.db
        .update(workItems)
        .set({ status: 'review', submittedAt: now, updatedAt: now })
        .where(eq(workItems.id, item.id))
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.submit',
        targetType: 'work_item',
        targetId: item.id,
      })
      return { item: await viewOf(app, updated!) }
    },
  )

  app.post(
    '/work-items/:id/review',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '评审工作项（通过/退回）',
        params: z.object({ id: z.string() }),
        body: z.object({
          decision: z.enum(['accept', 'reject']),
          note: z.string().trim().max(500).optional(),
        }),
        response: { 200: z.object({ item: workItemSchema }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const item = await itemOf(app, request.params.id)
      if (!item || item.archivedAt) throw errors.notFound('工作项不存在')
      const project = await projectOf(app, item.projectId)
      if (!project) throw errors.notFound('工作项不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('工作项不存在')
      if (!access.canManage) throw errors.forbidden('只有组织所有者或管理员可以评审')
      if (item.status !== 'review') throw errors.conflict('work_item_not_in_review', '工作项不在评审中')
      const now = new Date()
      const note = request.body.note ?? ''
      if (request.body.decision === 'reject' && note === '') {
        throw errors.invalidRequest('退回时请填写修改意见')
      }
      const [updated] = await app.db
        .update(workItems)
        .set({
          status: request.body.decision === 'accept' ? 'done' : 'doing',
          reviewNote: note,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(eq(workItems.id, item.id))
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: request.body.decision === 'accept' ? 'work_item.accept' : 'work_item.reject',
        targetType: 'work_item',
        targetId: item.id,
        meta: { note },
      })
      return { item: await viewOf(app, updated!) }
    },
  )

  app.delete(
    '/work-items/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '归档工作项（组织所有者/管理员）',
        params: z.object({ id: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const item = await itemOf(app, request.params.id)
      if (!item || item.archivedAt) throw errors.notFound('工作项不存在')
      const project = await projectOf(app, item.projectId)
      if (!project) throw errors.notFound('工作项不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('工作项不存在')
      if (!access.canManage) throw errors.forbidden('只有组织所有者或管理员可以归档工作项')
      await app.db.update(workItems).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(workItems.id, item.id))
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.archive',
        targetType: 'work_item',
        targetId: item.id,
      })
      reply.code(204)
      return null
    },
  )
}
