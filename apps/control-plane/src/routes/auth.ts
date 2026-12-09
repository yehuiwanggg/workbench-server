import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { users, orgs, memberships, refreshTokens } from '../db/schema.js'
import { hashPassword, verifyPassword } from '../auth/secret.js'
import { signAccessToken, type AccessClaims } from '../auth/tokens.js'
import { errors } from '../errors.js'
import { newId, randomToken, sha256 } from '../ids.js'
import { writeAudit } from '../audit.js'
import type { UserRow } from '../db/schema.js'

const usernameSchema = z
  .string()
  .trim()
  .min(3, '用户名至少 3 个字符')
  .max(32, '用户名最多 32 个字符')
  .regex(/^[a-zA-Z0-9._-]+$/, '用户名只能包含字母、数字、点、下划线和短横线')
  .transform((value) => value.toLowerCase())

const passwordSchema = z.string().min(8, '密码至少 8 个字符').max(128, '密码最多 128 个字符')

const credentialsSchema = {
  username: usernameSchema,
  password: passwordSchema,
  deviceLabel: z.string().trim().max(64).optional(),
}

const sessionResponse = {
  user: z.object({
    id: z.string(),
    username: z.string(),
    displayName: z.string(),
    instanceRole: z.string(),
    personalOrgId: z.string().nullable(),
  }),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
}

function publicUser(user: UserRow, personalOrgId: string | null) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    instanceRole: user.instanceRole,
    personalOrgId,
  }
}

async function personalOrgOf(app: Parameters<FastifyPluginAsyncZod>[0], userId: string) {
  const rows = await app.db
    .select({ orgId: orgs.id })
    .from(orgs)
    .where(and(eq(orgs.ownerId, userId), eq(orgs.type, 'personal')))
    .limit(1)
  return rows[0]?.orgId ?? null
}

/**
 * 刷新令牌轮换：每次刷新作废旧令牌并签新的。
 * 这样令牌泄露后只能被使用一次，第二次使用会失败（移动端会回登录页）。
 */
async function issueSession(
  app: Parameters<FastifyPluginAsyncZod>[0],
  user: UserRow,
  deviceLabel: string | null,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const config = app.appConfig
  const { token: accessToken, expiresIn } = await signAccessToken({
    userId: user.id,
    instanceRole: user.instanceRole,
    secret: config.accessSecret,
    issuer: config.issuer,
    ttlSeconds: config.accessTtlSeconds,
  })
  const refreshToken = randomToken(32)
  const expiresAt = new Date(Date.now() + config.refreshTtlDays * 24 * 3600 * 1000)
  await app.db.insert(refreshTokens).values({
    id: newId('rt'),
    userId: user.id,
    tokenHash: sha256(refreshToken),
    deviceLabel,
    expiresAt,
  })
  return { accessToken, refreshToken, expiresIn }
}

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: '注册账号',
        body: z.object(credentialsSchema).extend({
          displayName: z.string().trim().min(1).max(32).optional(),
        }),
        response: { 201: z.object(sessionResponse) },
      },
    },
    async (request, reply) => {
      const { username, password, deviceLabel, displayName } = request.body
      const existing = await app.db.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1)
      if (existing.length > 0) throw errors.conflict('username_taken', '该用户名已被占用')

      // 第一个注册的账号成为实例管理员，后续账号都是普通成员
      const anyUser = await app.db.select({ id: users.id }).from(users).limit(1)
      const instanceRole = anyUser.length === 0 ? 'admin' : 'member'
      const userId = newId('usr')
      const display = displayName ?? username
      const now = new Date()

      await app.db.insert(users).values({
        id: userId,
        username,
        passwordHash: await hashPassword(password),
        displayName: display,
        instanceRole,
        createdAt: now,
      })
      const orgId = newId('org')
      await app.db.insert(orgs).values({ id: orgId, type: 'personal', name: display, ownerId: userId })
      await app.db.insert(memberships).values({ userId, orgId, role: 'owner' })

      const user: UserRow = {
        id: userId,
        username,
        passwordHash: '',
        displayName: display,
        email: null,
        phone: null,
        instanceRole,
        status: 'active',
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdAt: now,
      }
      const session = await issueSession(app, user, deviceLabel ?? null)
      await writeAudit(app.db, { actorId: userId, orgId, action: 'auth.register', targetType: 'user', targetId: userId })
      reply.code(201)
      return { user: publicUser(user, orgId), ...session }
    },
  )

  app.post(
    '/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: '账号密码登录',
        body: z.object(credentialsSchema),
        response: { 200: z.object(sessionResponse) },
      },
    },
    async (request) => {
      const { username, password, deviceLabel } = request.body
      const rows = await app.db.select().from(users).where(eq(users.username, username)).limit(1)
      const user = rows[0]
      const now = new Date()

      if (user) {
        if (user.status !== 'active') throw errors.forbidden('账号已被停用')
        if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
          throw errors.tooMany('account_locked', '连续登录失败次数过多，请 5 分钟后再试')
        }
      }

      const passwordOk = user ? await verifyPassword(user.passwordHash, password) : false
      if (!user || !passwordOk) {
        if (user) {
          const attempts = user.failedLoginAttempts + 1
          const locked = attempts >= 5
          await app.db
            .update(users)
            .set({
              failedLoginAttempts: locked ? 0 : attempts,
              lockedUntil: locked ? new Date(now.getTime() + 5 * 60_000) : null,
            })
            .where(eq(users.id, user.id))
          await writeAudit(app.db, {
            actorId: user.id,
            action: locked ? 'auth.login.locked' : 'auth.login.failed',
            targetType: 'user',
            targetId: user.id,
            meta: { attempts },
          })
        }
        throw errors.unauthorized('用户名或密码不正确')
      }

      await app.db
        .update(users)
        .set({ failedLoginAttempts: 0, lockedUntil: null })
        .where(eq(users.id, user.id))
      const orgId = await personalOrgOf(app, user.id)
      const session = await issueSession(app, user, deviceLabel ?? null)
      await writeAudit(app.db, { actorId: user.id, action: 'auth.login', targetType: 'user', targetId: user.id })
      return { user: publicUser(user, orgId), ...session }
    },
  )

  app.post(
    '/auth/refresh',
    {
      schema: {
        tags: ['auth'],
        summary: '刷新访问令牌（刷新令牌一次性轮换）',
        body: z.object({ refreshToken: z.string().min(16) }),
        response: { 200: z.object(sessionResponse) },
      },
    },
    async (request) => {
      const tokenHash = sha256(request.body.refreshToken)
      const rows = await app.db
        .select()
        .from(refreshTokens)
        .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)))
        .limit(1)
      const existing = rows[0]
      if (!existing || existing.expiresAt.getTime() <= Date.now()) {
        throw errors.unauthorized('登录已过期，请重新登录')
      }
      await app.db.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.id, existing.id))
      const userRows = await app.db.select().from(users).where(eq(users.id, existing.userId)).limit(1)
      const user = userRows[0]
      if (!user || user.status !== 'active') throw errors.unauthorized('账号不可用')

      const orgId = await personalOrgOf(app, user.id)
      const session = await issueSession(app, user, existing.deviceLabel)
      return { user: publicUser(user, orgId), ...session }
    },
  )

  app.post(
    '/auth/logout',
    {
      schema: {
        tags: ['auth'],
        summary: '退出登录（吊销刷新令牌）',
        body: z.object({ refreshToken: z.string().min(16).optional() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      if (request.body.refreshToken) {
        await app.db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(eq(refreshTokens.tokenHash, sha256(request.body.refreshToken)))
      }
      reply.code(204)
      return null
    },
  )

  app.get(
    '/me',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['auth'],
        summary: '当前账号与个人空间',
        response: { 200: z.object({ user: sessionResponse.user }) },
      },
    },
    async (request) => {
      const userId = (request.auth as AccessClaims).userId
      const rows = await app.db.select().from(users).where(eq(users.id, userId)).limit(1)
      const user = rows[0]
      if (!user) throw errors.unauthorized()
      return { user: publicUser(user, await personalOrgOf(app, userId)) }
    },
  )
}
