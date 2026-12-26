import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { asc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { projects, users, workItemComments, workItems } from '../db/schema.js'
import { errors } from '../errors.js'
import { newId } from '../ids.js'
import { writeAudit } from '../audit.js'
import { projectAccessOf } from './projects.js'

const commentSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  authorId: z.string(),
  authorUsername: z.string(),
  authorDisplayName: z.string(),
  body: z.string(),
  createdAt: z.string(),
})

async function contextOf(app: Parameters<FastifyPluginAsyncZod>[0], itemId: string, userId: string) {
  const itemRows = await app.db.select().from(workItems).where(eq(workItems.id, itemId)).limit(1)
  const item = itemRows[0]
  if (!item || item.archivedAt) throw errors.notFound('工作项不存在')
  const projectRows = await app.db.select().from(projects).where(eq(projects.id, item.projectId)).limit(1)
  const project = projectRows[0]
  if (!project) throw errors.notFound('工作项不存在')
  const access = await projectAccessOf(app, project, userId)
  if (!access) throw errors.notFound('工作项不存在')
  return { item, project, access }
}

export const workItemCommentRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/work-items/:id/comments',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '工作项评论列表（项目可见成员）',
        params: z.object({ id: z.string() }),
        response: { 200: z.object({ comments: z.array(commentSchema) }) },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const { item } = await contextOf(app, request.params.id, userId)
      const rows = await app.db
        .select({
          id: workItemComments.id,
          workItemId: workItemComments.workItemId,
          authorId: workItemComments.authorId,
          body: workItemComments.body,
          createdAt: workItemComments.createdAt,
          username: users.username,
          displayName: users.displayName,
        })
        .from(workItemComments)
        .leftJoin(users, eq(users.id, workItemComments.authorId))
        .where(eq(workItemComments.workItemId, item.id))
        .orderBy(asc(workItemComments.createdAt))
        .limit(200)
      return {
        comments: rows.map((row) => ({
          id: row.id,
          workItemId: row.workItemId,
          authorId: row.authorId,
          authorUsername: row.username ?? '',
          authorDisplayName: row.displayName ?? '',
          body: row.body,
          createdAt: row.createdAt.toISOString(),
        })),
      }
    },
  )

  app.post(
    '/work-items/:id/comments',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '添加工作项评论（可编辑成员）',
        params: z.object({ id: z.string() }),
        body: z.object({ body: z.string().trim().min(1).max(2000) }),
        response: { 201: z.object({ comment: commentSchema }) },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const { item, project, access } = await contextOf(app, request.params.id, userId)
      if (!access.canEdit) throw errors.forbidden('没有评论这个工作项的权限')
      const now = new Date()
      const id = newId('wic')
      const [saved] = await app.db
        .insert(workItemComments)
        .values({ id, workItemId: item.id, authorId: userId, body: request.body.body, createdAt: now })
        .returning()
      const authorRows = await app.db.select().from(users).where(eq(users.id, userId)).limit(1)
      const author = authorRows[0]
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.comment',
        targetType: 'work_item',
        targetId: item.id,
      })
      reply.code(201)
      return {
        comment: {
          id: saved!.id,
          workItemId: saved!.workItemId,
          authorId: saved!.authorId,
          authorUsername: author?.username ?? '',
          authorDisplayName: author?.displayName ?? '',
          body: saved!.body,
          createdAt: saved!.createdAt.toISOString(),
        },
      }
    },
  )

  app.delete(
    '/work-items/:id/comments/:commentId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['work-items'],
        summary: '删除工作项评论（作者本人或组织所有者/管理员）',
        params: z.object({ id: z.string(), commentId: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const { item, project, access } = await contextOf(app, request.params.id, userId)
      const rows = await app.db
        .select()
        .from(workItemComments)
        .where(eq(workItemComments.id, request.params.commentId))
        .limit(1)
      const comment = rows[0]
      if (!comment || comment.workItemId !== item.id) throw errors.notFound('评论不存在')
      if (comment.authorId !== userId && !access.canManage) throw errors.forbidden('只能删除自己的评论')
      await app.db.delete(workItemComments).where(eq(workItemComments.id, comment.id))
      await writeAudit(app.db, {
        actorId: userId,
        orgId: project.ownerOrgId,
        action: 'work_item.comment_delete',
        targetType: 'work_item',
        targetId: item.id,
      })
      reply.code(204)
      return null
    },
  )
}
