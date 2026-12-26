import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { importJWK } from 'jose'
import { randomInt } from 'node:crypto'
import { z } from 'zod'
import { pairings, workbenches, devices, grants } from '../db/schema.js'
import { ApiError, errors } from '../errors.js'
import { newId, sha256, constantTimeEqualHex } from '../ids.js'
import { writeAudit } from '../audit.js'
import { assertWorkbenchSecret } from '../workbench-auth.js'
import { relayGatewayUrl } from '../relay.js'

const deviceJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  // P-256 的坐标固定 32 字节，base64url 编码后正好 43 个字符。
  // 只校验 min(1) 会让任意字符串进入设备记录，直到后续签名验证才失败。
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/, '设备公钥 x 不合法'),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/, '设备公钥 y 不合法'),
})

const DEFAULT_SCOPES = [
  'sessions:read',
  'sessions:write',
  'models:read',
  'models:write',
  'permissions:read',
  'permissions:write',
  'attention:read',
  'attention:decide',
  'workbench:read',
]

function pairingCodeHash(pairingId: string, code: string): string {
  return sha256(`${pairingId}:${code}`)
}

type DeviceJwk = z.infer<typeof deviceJwkSchema>

/**
 * 设备建档 + 授权 + 签发 pairingGrant 的公共落库。
 * 配对码确认和「登录后免码恢复绑定」两条入口共用，避免授权逻辑分叉后两边不一致。
 */
async function authorizeDevice(
  app: Parameters<FastifyPluginAsyncZod>[0],
  input: {
    userId: string
    workbench: typeof workbenches.$inferSelect
    deviceName: string
    devicePublicKey: DeviceJwk
    /** 写进 pairingGrant 的会话标识：配对码用 pairingId，免码绑定用一次性 id。 */
    pairId: string
  },
) {
  const { userId, workbench, deviceName, devicePublicKey, pairId } = input
  const publicKeyJson = JSON.stringify(devicePublicKey)
  // 同一台手机重复配对/重新绑定同一账号时复用设备记录，避免设备列表里堆重复项。
  const existingDevices = await app.db
    .select()
    .from(devices)
    .where(and(eq(devices.userId, userId), eq(devices.publicKey, publicKeyJson), isNull(devices.revokedAt)))
    .limit(1)
  let deviceId = existingDevices[0]?.id
  if (deviceId) {
    // 只复用有效设备。撤销过的设备重新配对时使用新 ID，旧凭据永久失效。
    await app.db
      .update(devices)
      .set({ name: deviceName, lastSeenAt: new Date() })
      .where(eq(devices.id, deviceId))
  } else {
    deviceId = newId('dev')
    await app.db.insert(devices).values({
      id: deviceId,
      userId,
      name: deviceName,
      publicKey: publicKeyJson,
      lastSeenAt: new Date(),
    })
  }

  // 同一设备重复授权同一工作台时复用授权，避免出现两条重复记录
  const grantRows = await app.db
    .select()
    .from(grants)
    .where(and(eq(grants.deviceId, deviceId), eq(grants.workbenchId, workbench.id)))
    .limit(1)
  if (grantRows[0]) {
    await app.db
      .update(grants)
      .set({ scopes: DEFAULT_SCOPES, revokedAt: null })
      .where(eq(grants.id, grantRows[0].id))
  } else {
    await app.db.insert(grants).values({
      id: newId('grant'),
      deviceId,
      workbenchId: workbench.id,
      scopes: DEFAULT_SCOPES,
    })
  }

  const pairingGrant = await app.signing.signPairingGrant({
    issuer: app.appConfig.issuer,
    audience: workbench.id,
    subject: deviceId,
    pairId,
    devicePublicKey: publicKeyJson,
    ttlSeconds: app.appConfig.pairingGrantTtlSeconds,
  })

  // 旧客户端也只收到按工作台隔离的中继地址。
  const relayUrl = relayGatewayUrl(app.appConfig.publicUrl, workbench.id)
  return {
    pairingGrant,
    grantExpiresIn: app.appConfig.pairingGrantTtlSeconds,
    workbench: {
      id: workbench.id,
      name: workbench.name,
      gatewayUrl: relayUrl,
      relayGatewayUrl: relayUrl,
    },
    device: { id: deviceId, name: deviceName },
    scopes: DEFAULT_SCOPES,
  }
}

/**
 * 配对确认的公共落库：一次性抢占配对码、授权设备、标记配对已确认。
 * 两条入口（手机已知工作台 / 只拿到 6 位码）共用。
 */
async function finalizePairing(
  app: Parameters<FastifyPluginAsyncZod>[0],
  input: {
    userId: string
    pairing: typeof pairings.$inferSelect
    deviceName: string
    devicePublicKey: DeviceJwk
  },
) {
  const { userId, pairing, deviceName, devicePublicKey } = input
  // 一次性配对码：先用带 status='pending' 条件的原子更新抢占，
  // 并发确认时只有一个请求能抢到，避免同一个码换出多台设备。
  const claimed = await app.db
    .update(pairings)
    .set({ status: 'confirmed', confirmedAt: new Date() })
    .where(and(eq(pairings.id, pairing.id), eq(pairings.status, 'pending')))
    .returning({ id: pairings.id })
  if (claimed.length === 0) {
    throw errors.conflict('pair_already_used', '配对码已被使用或已过期')
  }

  const workbenchRows = await app.db
    .select()
    .from(workbenches)
    .where(eq(workbenches.id, pairing.workbenchId))
    .limit(1)
  const workbench = workbenchRows[0]
  if (!workbench) throw errors.notFound('工作台不存在')

  const result = await authorizeDevice(app, {
    userId,
    workbench,
    deviceName,
    devicePublicKey,
    pairId: pairing.id,
  })

  await app.db
    .update(pairings)
    .set({ deviceId: result.device.id })
    .where(eq(pairings.id, pairing.id))
  await writeAudit(app.db, {
    actorId: userId,
    action: 'pairing.confirm',
    targetType: 'workbench',
    targetId: pairing.workbenchId,
    meta: { deviceId: result.device.id, pairingId: pairing.id },
  })

  return result
}

export const pairingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/workbenches/:id/pairings',
    {
      schema: {
        tags: ['pairing'],
        summary: '桌面创建配对会话（生成 6 位一次性码）',
        params: z.object({ id: z.string() }),
        response: {
          201: z.object({
            pairingId: z.string(),
            code: z.string(),
            expiresAt: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const secret = request.headers['x-workbench-secret']
      const workbench = await assertWorkbenchSecret(
        app,
        request.params.id,
        Array.isArray(secret) ? secret[0] : secret,
      )
      const pairingId = newId('pair')
      const code = String(randomInt(100_000, 1_000_000))
      const expiresAt = new Date(Date.now() + app.appConfig.pairingCodeTtlSeconds * 1000)
      await app.db.insert(pairings).values({
        id: pairingId,
        workbenchId: workbench.id,
        userId: workbench.userId,
        codeHash: pairingCodeHash(pairingId, code),
        status: 'pending',
        expiresAt,
      })
      reply.code(201)
      return { pairingId, code, expiresAt: expiresAt.toISOString() }
    },
  )

  app.get(
    '/workbenches/:id/pairings/:pairingId',
    {
      schema: {
        tags: ['pairing'],
        summary: '桌面轮询配对状态',
        params: z.object({ id: z.string(), pairingId: z.string() }),
        response: {
          200: z.object({
            status: z.enum(['pending', 'confirmed', 'expired']),
            deviceId: z.string().nullable(),
            deviceName: z.string().nullable(),
            confirmedAt: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const secret = request.headers['x-workbench-secret']
      await assertWorkbenchSecret(app, request.params.id, Array.isArray(secret) ? secret[0] : secret)
      const rows = await app.db
        .select()
        .from(pairings)
        .where(
          and(eq(pairings.id, request.params.pairingId), eq(pairings.workbenchId, request.params.id)),
        )
        .limit(1)
      const pairing = rows[0]
      if (!pairing) throw errors.notFound('配对会话不存在')
      const expired = pairing.status === 'pending' && pairing.expiresAt.getTime() <= Date.now()
      if (expired) {
        await app.db.update(pairings).set({ status: 'expired' }).where(eq(pairings.id, pairing.id))
      }
      let deviceName: string | null = null
      if (pairing.deviceId) {
        const deviceRows = await app.db.select().from(devices).where(eq(devices.id, pairing.deviceId)).limit(1)
        deviceName = deviceRows[0]?.name ?? null
      }
      return {
        status: (expired ? 'expired' : pairing.status) as 'pending' | 'confirmed' | 'expired',
        deviceId: pairing.deviceId,
        deviceName,
        confirmedAt: pairing.confirmedAt?.toISOString() ?? null,
      }
    },
  )

  app.post(
    '/pair/confirm',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['pairing'],
        summary: '手机确认配对，换取 pairingGrant',
        body: z.object({
          // 手机只拿得到工作台 ID 和 6 位码（二维码/手输都不带服务端配对记录 ID），
          // 因此按工作台定位待确认配对，避免把内部配对记录 ID 泄露给客户端。
          workbenchId: z.string().min(1),
          code: z.string().regex(/^\d{6}$/, '配对码为 6 位数字'),
          deviceName: z.string().trim().min(1).max(32),
          devicePublicKey: deviceJwkSchema,
        }),
        response: {
          200: z.object({
            pairingGrant: z.string(),
            grantExpiresIn: z.number(),
            // 少了 gatewayUrl 会被 Fastify 序列化剥掉，手机端就拿不到网关地址。
            workbench: z.object({ id: z.string(), name: z.string(), gatewayUrl: z.string().nullable(), relayGatewayUrl: z.string().nullable() }),
            device: z.object({ id: z.string(), name: z.string() }),
            scopes: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const { workbenchId, code, deviceName, devicePublicKey } = request.body
      try {
        await importJWK(devicePublicKey, 'ES256')
      } catch {
        throw errors.invalidRequest('设备公钥格式不正确')
      }

      // 同一工作台可能多次生成配对码，确认时只认最新一条 pending：
      // 旧码即使未过期也不能再用，否则工作台刷新二维码后旧码仍可配对。
      const rows = await app.db
        .select()
        .from(pairings)
        .where(
          and(
            eq(pairings.workbenchId, workbenchId),
            eq(pairings.userId, userId),
            eq(pairings.status, 'pending'),
          ),
        )
        .orderBy(desc(pairings.createdAt))
        .limit(1)
      const pairing = rows[0]
      if (!pairing) {
        throw new ApiError('pair_not_found', 404, '没有待确认的配对码，请在工作台重新生成', {
          retryable: true,
        })
      }
      if (pairing.status !== 'pending' || pairing.expiresAt.getTime() <= Date.now()) {
        await app.db.update(pairings).set({ status: 'expired' }).where(eq(pairings.id, pairing.id))
        throw new ApiError('pair_expired', 410, '配对码已过期，请在工作台重新生成', { retryable: true })
      }
      if (pairing.lockedUntil && pairing.lockedUntil.getTime() > Date.now()) {
        throw errors.tooMany('pair_locked', '配对码错误次数过多，请稍后再试')
      }

      const expected = pairingCodeHash(pairing.id, code)
      if (!constantTimeEqualHex(expected, pairing.codeHash)) {
        const attempts = pairing.attempts + 1
        const locked = attempts >= 5
        await app.db
          .update(pairings)
          .set({
            attempts: locked ? 0 : attempts,
            lockedUntil: locked ? new Date(Date.now() + 5 * 60_000) : null,
          })
          .where(eq(pairings.id, pairing.id))
        await writeAudit(app.db, {
          actorId: userId,
          action: locked ? 'pairing.locked' : 'pairing.code_invalid',
          targetType: 'pairing',
          targetId: pairing.id,
          meta: { attempts },
        })
        throw errors.invalidRequest('配对码不正确')
      }

      return finalizePairing(app, { userId, pairing, deviceName, devicePublicKey })
    },
  )

  app.post(
    '/pair/confirm-code',
    {
      preHandler: [app.requireAuth],
      // 只凭 6 位码确认时没有工作台 ID 可以定位配对记录，必须严格限流防爆破；
      // 上限压到每分钟 10 次，正常用户在电脑前输码远用不到。
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        tags: ['pairing'],
        summary: '手机仅凭配对码确认（自动匹配账号下的工作台）',
        body: z.object({
          code: z.string().regex(/^\d{6}$/, '配对码为 6 位数字'),
          deviceName: z.string().trim().min(1).max(32),
          devicePublicKey: deviceJwkSchema,
        }),
        response: {
          200: z.object({
            pairingGrant: z.string(),
            grantExpiresIn: z.number(),
            // 少了 gatewayUrl 会被 Fastify 序列化剥掉，手机端就拿不到网关地址。
            workbench: z.object({ id: z.string(), name: z.string(), gatewayUrl: z.string().nullable(), relayGatewayUrl: z.string().nullable() }),
            device: z.object({ id: z.string(), name: z.string() }),
            scopes: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const { code, deviceName, devicePublicKey } = request.body
      try {
        await importJWK(devicePublicKey, 'ES256')
      } catch {
        throw errors.invalidRequest('设备公钥格式不正确')
      }

      // 配对码哈希带 pairingId 盐，无法反查，只能在该账号名下所有待确认配对里逐一比对。
      // 候选按创建时间取最新 20 条：账号下正常不会同时挂大量待确认码，超过说明在反复生成，旧的本来也不该再用。
      const workbenchRows = await app.db
        .select({ id: workbenches.id })
        .from(workbenches)
        .where(eq(workbenches.userId, userId))
      const workbenchIds = workbenchRows.map((row) => row.id)
      if (workbenchIds.length === 0) {
        throw new ApiError('pair_not_found', 404, '账号下还没有工作台，请先在电脑端登录并开启手机远程', {
          retryable: true,
        })
      }

      const candidates = await app.db
        .select()
        .from(pairings)
        .where(
          and(
            eq(pairings.userId, userId),
            eq(pairings.status, 'pending'),
            inArray(pairings.workbenchId, workbenchIds),
          ),
        )
        .orderBy(desc(pairings.createdAt))
        .limit(20)

      const matched = candidates.find((row) =>
        constantTimeEqualHex(pairingCodeHash(row.id, code), row.codeHash),
      )
      if (!matched) {
        // 仅凭 6 位码确认时，错误码无法定位到具体 pairingId；如果只做
        // 每分钟 10 次的 IP 限流，换 IP 就能继续爆破。这里对本次候选集
        // 全部累计失败次数，连续 5 次错误后统一锁定，和 /pair/confirm 一致。
        const now = Date.now()
        const nextAttempts = candidates.map((row) => ({
          id: row.id,
          attempts: row.attempts + 1,
          locked: row.attempts + 1 >= 5,
        }))
        await Promise.all(
          nextAttempts.map((row) =>
            app.db
              .update(pairings)
              .set({
                attempts: row.locked ? 0 : row.attempts,
                lockedUntil: row.locked ? new Date(now + 5 * 60_000) : null,
              })
              .where(eq(pairings.id, row.id)),
          ),
        )
        const locked = nextAttempts.some((row) => row.locked)
        await writeAudit(app.db, {
          actorId: userId,
          action: locked ? 'pairing.locked' : 'pairing.code_invalid',
          targetType: 'pairing',
          meta: { mode: 'code', candidates: candidates.length, locked },
        })
        if (locked) throw errors.tooMany('pair_locked', '配对码错误次数过多，请稍后再试')
        throw errors.invalidRequest('配对码不正确，请核对电脑端显示的 6 位数字')
      }
      if (matched.lockedUntil && matched.lockedUntil.getTime() > Date.now()) {
        throw errors.tooMany('pair_locked', '配对码错误次数过多，请稍后再试')
      }
      if (matched.expiresAt.getTime() <= Date.now()) {
        await app.db.update(pairings).set({ status: 'expired' }).where(eq(pairings.id, matched.id))
        throw new ApiError('pair_expired', 410, '配对码已过期，请在工作台重新生成', { retryable: true })
      }

      return finalizePairing(app, { userId, pairing: matched, deviceName, devicePublicKey })
    },
  )

  app.post(
    '/workbenches/:id/bind',
    {
      preHandler: [app.requireAuth],
      // 登录后免码绑定等于用账号令牌换工作台授权，必须比普通读接口更严地限流，
      // 避免账号令牌泄露后被用来批量枚举/绑定。
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['pairing'],
        summary: '登录后免配对码绑定自己账号下的工作台（重装/换机恢复）',
        params: z.object({ id: z.string() }),
        body: z.object({
          deviceName: z.string().trim().min(1).max(32),
          devicePublicKey: deviceJwkSchema,
        }),
        response: {
          200: z.object({
            pairingGrant: z.string(),
            grantExpiresIn: z.number(),
            workbench: z.object({
              id: z.string(),
              name: z.string(),
              gatewayUrl: z.string().nullable(),
              relayGatewayUrl: z.string().nullable(),
            }),
            device: z.object({ id: z.string(), name: z.string() }),
            scopes: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const { deviceName, devicePublicKey } = request.body
      try {
        await importJWK(devicePublicKey, 'ES256')
      } catch {
        throw errors.invalidRequest('设备公钥格式不正确')
      }

      // 只允许绑定自己账号下的工作台：别人的工作台一律按不存在处理，避免泄露 id 是否存在。
      const rows = await app.db
        .select()
        .from(workbenches)
        .where(and(eq(workbenches.id, request.params.id), eq(workbenches.userId, userId)))
        .limit(1)
      const workbench = rows[0]
      if (!workbench) throw errors.notFound('工作台不存在')

      const result = await authorizeDevice(app, {
        userId,
        workbench,
        deviceName,
        devicePublicKey,
        // 免码绑定没有配对记录，用一次性 id 充当 grant 里的会话标识。
        pairId: `bind-${newId('bind')}`,
      })
      await writeAudit(app.db, {
        actorId: userId,
        action: 'device.bind',
        targetType: 'workbench',
        targetId: workbench.id,
        meta: { deviceId: result.device.id },
      })
      return result
    },
  )

  app.get(
    '/devices',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['devices'],
        summary: '我的设备列表（含授权工作台）',
        response: {
          200: z.object({
            devices: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                revoked: z.boolean(),
                lastSeenAt: z.string().nullable(),
                createdAt: z.string(),
                workbenches: z.array(z.object({ id: z.string(), name: z.string(), scopes: z.array(z.string()) })),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const userId = request.auth!.userId
      const deviceRows = await app.db.select().from(devices).where(eq(devices.userId, userId))
      const grantRows = await app.db.select().from(grants)
      const workbenchRows = await app.db.select().from(workbenches)
      const wbName = new Map(workbenchRows.map((row) => [row.id, row.name]))
      const byDevice = new Map<string, { id: string; name: string; scopes: string[] }[]>()
      for (const grant of grantRows) {
        if (grant.revokedAt) continue
        const list = byDevice.get(grant.deviceId) ?? []
        list.push({ id: grant.workbenchId, name: wbName.get(grant.workbenchId) ?? grant.workbenchId, scopes: grant.scopes })
        byDevice.set(grant.deviceId, list)
      }
      return {
        devices: deviceRows
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map((device) => ({
            id: device.id,
            name: device.name,
            revoked: Boolean(device.revokedAt),
            lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
            createdAt: device.createdAt.toISOString(),
            workbenches: byDevice.get(device.id) ?? [],
          })),
      }
    },
  )

  /**
   * 只撤销某台设备对单个工作台的授权（“仅断开本台”）：
   * 设备本身和其它工作台的授权继续有效；工作台下一次心跳会拿到这个 deviceId 并清掉本地令牌。
   */
  app.delete(
    '/workbenches/:workbenchId/devices/:deviceId',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['devices'],
        summary: '撤销某台设备对单个工作台的授权',
        params: z.object({ workbenchId: z.string(), deviceId: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const workbenchRows = await app.db
        .select({ id: workbenches.id })
        .from(workbenches)
        .where(and(eq(workbenches.id, request.params.workbenchId), eq(workbenches.userId, userId)))
        .limit(1)
      if (!workbenchRows[0]) throw errors.notFound('工作台不存在')
      const deviceRows = await app.db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, request.params.deviceId), eq(devices.userId, userId)))
        .limit(1)
      if (!deviceRows[0]) throw errors.notFound('设备不存在')
      const grantRows = await app.db
        .select()
        .from(grants)
        .where(and(
          eq(grants.deviceId, request.params.deviceId),
          eq(grants.workbenchId, request.params.workbenchId),
        ))
        .limit(1)
      if (!grantRows[0]) throw errors.notFound('授权不存在')
      if (!grantRows[0].revokedAt) {
        await app.db
          .update(grants)
          .set({ revokedAt: new Date() })
          .where(eq(grants.id, grantRows[0].id))
      }
      await writeAudit(app.db, {
        actorId: userId,
        action: 'device.revoke_grant',
        targetType: 'workbench',
        targetId: request.params.workbenchId,
        meta: { deviceId: request.params.deviceId },
      })
      reply.code(204)
      return null
    },
  )

  app.delete(
    '/devices/:id',
    {
      preHandler: [app.requireAuth],
      schema: {
        tags: ['devices'],
        summary: '吊销设备（断开该设备全部工作台授权）',
        params: z.object({ id: z.string() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const userId = request.auth!.userId
      const rows = await app.db
        .select()
        .from(devices)
        .where(and(eq(devices.id, request.params.id), eq(devices.userId, userId)))
        .limit(1)
      if (!rows[0]) throw errors.notFound('设备不存在')
      await app.db.transaction(async (tx) => {
        const revokedAt = new Date()
        await tx.update(devices).set({ revokedAt }).where(eq(devices.id, request.params.id))
        await tx.update(grants).set({ revokedAt }).where(eq(grants.deviceId, request.params.id))
      })
      await writeAudit(app.db, {
        actorId: userId,
        action: 'device.revoke',
        targetType: 'device',
        targetId: request.params.id,
      })
      reply.code(204)
      return null
    },
  )
}
