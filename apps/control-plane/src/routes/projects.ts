import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { memberships, orgs, projectShares, projects, users } from '../db/schema.js'
import { errors } from '../errors.js'
import { newId } from '../ids.js'
import { writeAudit } from '../audit.js'

const shareRoleSchema = z.enum(['viewer', 'editor'])

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  gitUrl: z.string().nullable(),
  defaultBranch: z.string(),
  ownerOrgId: z.string(),
  ownerOrgName: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  archivedAt: z.string().nullable(),
  role: z.string(),
  source: z.enum(['org', 'share']),
})

const shareSchema = z.object({
  id: z.string(),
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

async function shareOf(app: Parameters<FastifyPluginAsyncZod>[0], projectId: string, userId: string) {
  const rows = await app.db
    .select()
    .from(projectShares)
    .where(and(
      eq(projectShares.projectId, projectId),
      eq(projectShares.granteeType, 'user'),
      eq(projectShares.granteeId, userId),
    ))
    .limit(1)
  return rows[0] ?? null
}

/** 计算用户对项目的权限：组织成员可查看/编辑，分享用户按 viewer/editor，组织所有者/管理员可管理。 */
export async function projectAccessOf(app: Parameters<FastifyPluginAsyncZod>[0], project: typeof projects.$inferSelect, userId: string) {
  const membership = await membershipOf(app, project.ownerOrgId, userId)
  if (membership) {
    const manage = membership.role === 'owner' || membership.role === 'admin'
    return {
      role: membership.role,
      source: 'org' as const,
      canView: true,
      canEdit: true,
      canManage: manage,
      canShare: manage,
    }
  }
  const share = await shareOf(app, project.id, userId)
  if (share) {
    return {
      role: share.role,
      source: 'share' as const,
      canView: true,
      canEdit: share.role === 'editor',
      canManage: false,
      canShare: false,
    }
  }
  return null
}

function publicProject(
  project: typeof projects.$inferSelect,
  ownerOrgName: string,
  role: string,
  source: 'org' | 'share',
) {
  return {
    id: project.id,
    name: project.name,
    gitUrl: project.gitUrl || null,
    defaultBranch: project.defaultBranch,
    ownerOrgId: project.ownerOrgId,
    ownerOrgName,
    createdBy: project.createdBy,
    createdAt: project.createdAt.toISOString(),
    archivedAt: project.archivedAt?.toISOString() ?? null,
    role,
    source,
  }
}

export const projectRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/projects',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '创建团队项目（默认放在个人空间）',
        body: z.object({
          name: z.string().trim().min(1).max(80),
          gitUrl: z.string().trim().max(500).optional(),
          defaultBranch: z.string().trim().min(1).max(80).optional(),
          orgId: z.string().trim().max(80).optional(),
        }),
        response: { 201: z.object({ project: projectSchema }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      let orgId = request.body.orgId?.trim() ?? ''
      if (orgId === '') {
        const rows = await app.db
          .select()
          .from(orgs)
          .where(and(eq(orgs.ownerId, userId), eq(orgs.type, 'personal')))
          .limit(1)
        orgId = rows[0]?.id ?? ''
      }
      if (orgId === '') throw errors.notFound('组织不存在')
      const orgRows = await app.db.select().from(orgs).where(eq(orgs.id, orgId)).limit(1)
      const org = orgRows[0]
      const membership = org ? await membershipOf(app, orgId, userId) : null
      if (!org || !membership) throw errors.notFound('组织不存在')
      const now = new Date()
      const id = newId('proj')
      const gitUrl = request.body.gitUrl?.trim() || null
      const [saved] = await app.db
        .insert(projects)
        .values({
          id,
          ownerOrgId: orgId,
          name: request.body.name,
          gitUrl: gitUrl ?? '',
          defaultBranch: request.body.defaultBranch?.trim() || 'main',
          createdBy: userId,
          createdAt: now,
        })
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId,
        action: 'project.create',
        targetType: 'project',
        targetId: id,
        meta: { name: request.body.name },
      })
      reply.code(201)
      return { project: publicProject(saved!, org.name, membership.role, 'org') }
    },
  )

  app.get(
    '/projects',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '我能看到的团队项目（组织内 + 分享给我）',
        response: { 200: z.object({ projects: z.array(projectSchema) }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const myMemberships = await app.db.select().from(memberships).where(eq(memberships.userId, userId))
      const orgIds = myMemberships.map((item) => item.orgId)
      const orgRows = await app.db.select().from(orgs)
      const orgName = new Map(orgRows.map((row) => [row.id, row.name]))
      const rows = new Map<string, z.infer<typeof projectSchema>>()
      if (orgIds.length > 0) {
        const orgProjects = await app.db.select().from(projects).where(inArray(projects.ownerOrgId, orgIds))
        for (const project of orgProjects) {
          if (project.archivedAt) continue
          const membership = myMemberships.find((item) => item.orgId === project.ownerOrgId)
          if (!membership) continue
          rows.set(project.id, publicProject(project, orgName.get(project.ownerOrgId) ?? '', membership.role, 'org'))
        }
      }
      const shares = await app.db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.granteeType, 'user'), eq(projectShares.granteeId, userId)))
      if (shares.length > 0) {
        const sharedProjects = await app.db
          .select()
          .from(projects)
          .where(inArray(projects.id, shares.map((share) => share.projectId)))
        for (const project of sharedProjects) {
          if (project.archivedAt || rows.has(project.id)) continue
          const share = shares.find((item) => item.projectId === project.id)
          if (!share) continue
          rows.set(project.id, publicProject(project, orgName.get(project.ownerOrgId) ?? '', share.role, 'share'))
        }
      }
      return {
        projects: Array.from(rows.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      }
    },
  )

  app.get(
    '/projects/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '项目详情与分享列表',
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({
            project: projectSchema,
            access: z.object({
              role: z.string(),
              source: z.enum(['org', 'share']),
              canEdit: z.boolean(),
              canManage: z.boolean(),
              canShare: z.boolean(),
            }),
            shares: z.array(shareSchema),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const rows = await app.db.select().from(projects).where(eq(projects.id, request.params.id)).limit(1)
      const project = rows[0]
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('项目不存在')
      const orgRows = await app.db.select().from(orgs).where(eq(orgs.id, project.ownerOrgId)).limit(1)
      const orgName = orgRows[0]?.name ?? ''
      const shareRows = access.canShare
        ? await app.db.select().from(projectShares).where(eq(projectShares.projectId, project.id))
        : []
      const userRows = shareRows.length > 0
        ? await app.db.select().from(users).where(inArray(users.id, shareRows.map((row) => row.granteeId)))
        : []
      const userById = new Map(userRows.map((row) => [row.id, row]))
      return {
        project: publicProject(project, orgName, access.role, access.source),
        access: {
          role: access.role,
          source: access.source,
          canEdit: access.canEdit,
          canManage: access.canManage,
          canShare: access.canShare,
        },
        shares: shareRows
          .filter((row) => row.granteeType === 'user')
          .map((row) => ({
            id: row.id,
            userId: row.granteeId,
            username: userById.get(row.granteeId)?.username ?? '',
            displayName: userById.get(row.granteeId)?.displayName ?? '',
            role: row.role,
            createdAt: row.createdAt.toISOString(),
          })),
      }
    },
  )

  app.patch(
    '/projects/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '修改项目（组织成员或编辑分享）',
        params: z.object({ id: z.string() }),
        body: z.object({
          name: z.string().trim().min(1).max(80).optional(),
          gitUrl: z.string().trim().max(500).nullable().optional(),
          defaultBranch: z.string().trim().min(1).max(80).optional(),
        }),
        response: { 200: z.object({ project: projectSchema }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const rows = await app.db.select().from(projects).where(eq(projects.id, request.params.id)).limit(1)
      const project = rows[0]
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('项目不存在')
      if (!access.canEdit) throw errors.forbidden('没有修改这个项目的权限')
      const patch: Partial<typeof projects.$inferInsert> = {}
      if (request.body.name !== undefined) patch.name = request.body.name
      if (request.body.gitUrl !== undefined) patch.gitUrl = request.body.gitUrl?.trim() ?? ''
      if (request.body.defaultBranch !== undefined) patch.defaultBranch = request.body.defaultBranch
      const [updated] = await app.db
        .update(projects)
        .set(patch)
        .where(eq(projects.id, project.id))
        .returning()
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'project.update',
        targetType: 'project',
        targetId: project.id,
      })
      const orgRows = await app.db.select().from(orgs).where(eq(orgs.id, project.ownerOrgId)).limit(1)
      return { project: publicProject(updated!, orgRows[0]?.name ?? '', access.role, access.source) }
    },
  )

  app.delete(
    '/projects/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '归档项目（组织所有者/管理员）',
        params: z.object({ id: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const rows = await app.db.select().from(projects).where(eq(projects.id, request.params.id)).limit(1)
      const project = rows[0]
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, userId)
      if (!access) throw errors.notFound('项目不存在')
      if (!access.canManage) throw errors.forbidden('只有组织所有者或管理员可以归档项目')
      await app.db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, project.id))
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'project.archive',
        targetType: 'project',
        targetId: project.id,
      })
      reply.code(204)
      return null
    },
  )

  app.post(
    '/projects/:id/shares',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '分享项目给某个账号（组织所有者/管理员）',
        params: z.object({ id: z.string() }),
        body: z.object({
          username: z.string().trim().min(1).max(32),
          role: shareRoleSchema.default('viewer'),
        }),
        response: { 201: z.object({ share: shareSchema }) },
      },
    },
    async (request, reply) => {
      const actorId = request.auth!.userId
      const rows = await app.db.select().from(projects).where(eq(projects.id, request.params.id)).limit(1)
      const project = rows[0]
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, actorId)
      if (!access) throw errors.notFound('项目不存在')
      if (!access.canShare) throw errors.forbidden('只有组织所有者或管理员可以分享项目')
      const targetRows = await app.db
        .select()
        .from(users)
        .where(eq(users.username, request.body.username.toLowerCase()))
        .limit(1)
      const target = targetRows[0]
      if (!target) throw errors.notFound('账号不存在')
      if (target.id === actorId) throw errors.invalidRequest('不能分享给自己')
      const existing = await shareOf(app, project.id, target.id)
      const now = new Date()
      const [saved] = await app.db
        .insert(projectShares)
        .values({
          id: existing?.id ?? newId('share'),
          projectId: project.id,
          granteeType: 'user',
          granteeId: target.id,
          role: request.body.role,
          createdBy: actorId,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [projectShares.projectId, projectShares.granteeType, projectShares.granteeId],
          set: { role: request.body.role },
        })
        .returning()
      const shareId = saved!.id
      await writeAudit(app.db, {
        actorId,
        orgId: project.ownerOrgId,
        action: existing ? 'project.share_update' : 'project.share',
        targetType: 'project',
        targetId: project.id,
        meta: { userId: target.id, role: request.body.role },
      })
      reply.code(201)
      return {
        share: {
          id: shareId,
          userId: target.id,
          username: target.username,
          displayName: target.displayName,
          role: request.body.role,
          createdAt: saved!.createdAt.toISOString(),
        },
      }
    },
  )

  app.delete(
    '/projects/:id/shares/:shareId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['projects'],
        summary: '取消项目分享',
        params: z.object({ id: z.string(), shareId: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const actorId = request.auth!.userId
      const rows = await app.db.select().from(projects).where(eq(projects.id, request.params.id)).limit(1)
      const project = rows[0]
      if (!project) throw errors.notFound('项目不存在')
      const access = await projectAccessOf(app, project, actorId)
      if (!access) throw errors.notFound('项目不存在')
      if (!access.canShare) throw errors.forbidden('只有组织所有者或管理员可以取消分享')
      const shareRows = await app.db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.id, request.params.shareId), eq(projectShares.projectId, project.id)))
        .limit(1)
      if (!shareRows[0]) throw errors.notFound('分享不存在')
      await app.db.delete(projectShares).where(eq(projectShares.id, request.params.shareId))
      await writeAudit(app.db, {
        actorId,
        orgId: project.ownerOrgId,
        action: 'project.share_remove',
        targetType: 'project',
        targetId: project.id,
        meta: { userId: shareRows[0].granteeId },
      })
      reply.code(204)
      return null
    },
  )
}
