import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'
import { buildApp, type BuiltApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'

const config = {
  ...loadConfig({
    CP_ACCESS_SECRET: 'test-secret-test-secret-test-secret',
    CP_RATE_LIMIT_MAX: '0',
    CP_PUBLIC_URL: 'http://127.0.0.1:8790',
  } as NodeJS.ProcessEnv),
  // 测试用内存 PGlite：每个用例独立，不共享磁盘文件
  dataDir: '',
}

type Session = {
  accessToken: string
  refreshToken: string
  user: { id: string; username: string; personalOrgId: string | null }
}

async function createClient() {
  const built: BuiltApp = await buildApp({ config })
  const client = {
    built,
    app: built.app as FastifyInstance,
    async register(username: string): Promise<Session> {
      const response = await built.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/register',
        payload: { username, password: 'password-123', deviceLabel: 'test' },
      })
      expect(response.statusCode).toBe(201)
      const body = response.json()
      return { accessToken: body.accessToken, refreshToken: body.refreshToken, user: body.user }
    },
    auth(token: string) {
      return { authorization: `Bearer ${token}` }
    },
  }
  return client
}

async function workbenchKeys() {
  const { publicKey } = await generateKeyPair('ES256', { extractable: true })
  return { publicKey: await exportJWK(publicKey), secret: randomBytes(32).toString('base64url') }
}

describe('control plane', () => {
  it('健康检查与 OpenAPI 文档可用', async () => {
    const { built } = await createClient()
    try {
      const health = await built.app.inject({ method: 'GET', url: '/health' })
      expect(health.statusCode).toBe(200)
      expect(health.json().ok).toBe(true)

      const docs = await built.app.inject({ method: 'GET', url: '/openapi.json' })
      expect(docs.statusCode).toBe(200)
      const spec = docs.json()
      expect(spec.openapi).toBe('3.1.0')
      expect(Object.keys(spec.paths)).toEqual(
        expect.arrayContaining(['/cp/v1/auth/register', '/cp/v1/pair/confirm']),
      )
    } finally {
      await built.close()
    }
  })

  it('带 content-type 但没有 body 的请求按空对象处理', async () => {
    const client = await createClient()
    try {
      const session = await client.register('emptybody')
      const jsonHeader = { 'content-type': 'application/json' }
      const deleted = await client.app.inject({
        method: 'DELETE',
        url: '/cp/v1/devices/dev_missing',
        headers: { ...client.auth(session.accessToken), ...jsonHeader },
      })
      // 手机端 uni.request 会在 DELETE 上带 content-type 却不带 body；
      // 能走到路由（404 设备不存在）说明空 body 没被 JSON 解析器拦成 400/500。
      expect(deleted.statusCode).toBe(404)

      const badJson = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/login',
        headers: jsonHeader,
        payload: '{"username":',
      })
      expect(badJson.statusCode).toBe(400)
      expect(badJson.json().error.code).toBe('invalid_request')
    } finally {
      await client.built.close()
    }
  })

  it('注册即登录：首个账号是 admin，并自动建个人空间', async () => {
    const client = await createClient()
    try {
      const session = await client.register('alice')
      expect(session.user.personalOrgId).toBeTruthy()
      const me = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/me',
        headers: client.auth(session.accessToken),
      })
      expect(me.statusCode).toBe(200)
      expect(me.json().user.instanceRole).toBe('admin')
      expect(me.json().user.username).toBe('alice')

      const duplicate = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/register',
        payload: { username: 'ALICE', password: 'password-123' },
      })
      expect(duplicate.statusCode).toBe(409)
      expect(duplicate.json().error.code).toBe('username_taken')
    } finally {
      await client.built.close()
    }
  })

  it('登录失败 5 次锁定 5 分钟', async () => {
    const client = await createClient()
    try {
      await client.register('bob')
      for (let i = 0; i < 5; i += 1) {
        const response = await client.app.inject({
          method: 'POST',
          url: '/cp/v1/auth/login',
          payload: { username: 'bob', password: 'wrong-password' },
        })
        expect(response.statusCode).toBe(401)
      }
      const locked = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/login',
        payload: { username: 'bob', password: 'password-123' },
      })
      expect(locked.statusCode).toBe(429)
      expect(locked.json().error.code).toBe('account_locked')
    } finally {
      await client.built.close()
    }
  })

  it('刷新令牌一次性轮换，旧令牌立即失效', async () => {
    const client = await createClient()
    try {
      const session = await client.register('carol')
      const first = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/refresh',
        payload: { refreshToken: session.refreshToken },
      })
      expect(first.statusCode).toBe(200)
      const rotated = first.json()
      expect(rotated.refreshToken).not.toBe(session.refreshToken)

      const replay = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/refresh',
        payload: { refreshToken: session.refreshToken },
      })
      expect(replay.statusCode).toBe(401)
      const concurrent = await Promise.all([1, 2].map(() => client.app.inject({
        method: 'POST', url: '/cp/v1/auth/refresh', payload: { refreshToken: rotated.refreshToken },
      })))
      expect(concurrent.map(response => response.statusCode).sort()).toEqual([200, 401])
    } finally {
      await client.built.close()
    }
  })

  it('工作台注册、心跳与列表在线状态', async () => {
    const client = await createClient()
    try {
      const session = await client.register('dave')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: '我的电脑', publicKey: keys.publicKey, secret: keys.secret, version: '0.1.0' },
      })
      expect(registered.statusCode).toBe(201)
      const workbench = registered.json().workbench

      const heartbeat = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/heartbeat`,
        headers: { 'x-workbench-secret': keys.secret },
        payload: { version: '0.1.1' },
      })
      expect(heartbeat.statusCode).toBe(200)

      const list = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
      })
      expect(list.json().workbenches).toHaveLength(1)
      expect(list.json().workbenches[0]).toMatchObject({ name: '我的电脑', online: true, version: '0.1.1' })

      const wrongSecret = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/heartbeat`,
        headers: { 'x-workbench-secret': 'wrong' },
        payload: {},
      })
      expect(wrongSecret.statusCode).toBe(401)

      // 手机端删除工作台时带 content-type 但没有 body：必须走到路由（204），
      // 不能被 JSON 解析器拦成 400 再被兜底成 500。
      const removed = await client.app.inject({
        method: 'DELETE',
        url: `/cp/v1/workbenches/${workbench.id}`,
        headers: { ...client.auth(session.accessToken), 'content-type': 'application/json' },
      })
      expect(removed.statusCode).toBe(204)
      const afterRemove = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
      })
      expect(afterRemove.json().workbenches).toHaveLength(0)
    } finally {
      await client.built.close()
    }
  })

  it('完整配对链路：建码 → 确认 → 设备授权 → 吊销', async () => {
    const client = await createClient()
    try {
      const session = await client.register('erin')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: '书房主机', publicKey: keys.publicKey, secret: keys.secret },
      })
      const workbench = registered.json().workbench

      const created = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/pairings`,
        headers: { 'x-workbench-secret': keys.secret },
      })
      expect(created.statusCode).toBe(201)
      const pairing = created.json()
      expect(pairing.code).toMatch(/^\d{6}$/)

      const wrong = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm',
        headers: client.auth(session.accessToken),
        payload: {
          workbenchId: workbench.id,
          code: pairing.code === '000000' ? '111111' : '000000',
          deviceName: 'Pixel',
          devicePublicKey: (await workbenchKeys()).publicKey,
        },
      })
      expect(wrong.statusCode).toBe(400)

      const phoneKeys = await workbenchKeys()
      const confirmed = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm',
        headers: client.auth(session.accessToken),
        payload: {
          workbenchId: workbench.id,
          code: pairing.code,
          deviceName: 'Pixel',
          devicePublicKey: phoneKeys.publicKey,
        },
      })
      expect(confirmed.statusCode).toBe(200)
      const result = confirmed.json()
      expect(result.pairingGrant.split('.')).toHaveLength(3)
      expect(result.scopes).toContain('sessions:read')

      const status = await client.app.inject({
        method: 'GET',
        url: `/cp/v1/workbenches/${workbench.id}/pairings/${pairing.pairingId}`,
        headers: { 'x-workbench-secret': keys.secret },
      })
      expect(status.json()).toMatchObject({ status: 'confirmed', deviceId: result.device.id })

      const devices = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/devices',
        headers: client.auth(session.accessToken),
      })
      expect(devices.json().devices[0]).toMatchObject({
        name: 'Pixel',
        workbenches: [expect.objectContaining({ id: workbench.id })],
      })

      const revoked = await client.app.inject({
        method: 'DELETE',
        url: `/cp/v1/devices/${result.device.id}`,
        headers: client.auth(session.accessToken),
      })
      expect(revoked.statusCode).toBe(204)
      const pulse = await client.app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/heartbeat`,
        headers: { 'x-workbench-secret': keys.secret }, payload: {},
      })
      expect(pulse.json().revokedDeviceIds).toEqual([result.device.id])

      const devicesAfter = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/devices',
        headers: client.auth(session.accessToken),
      })
      expect(devicesAfter.json().devices[0]).toMatchObject({ revoked: true, workbenches: [] })
    } finally {
      await client.built.close()
    }
  })

  it('配对码错误 5 次后锁定', async () => {
    const client = await createClient()
    try {
      const session = await client.register('frank')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', publicKey: keys.publicKey, secret: keys.secret },
      })
      const workbench = registered.json().workbench
      const pairing = (
        await client.app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/pairings`,
          headers: { 'x-workbench-secret': keys.secret },
        })
      ).json()
      const phoneKeys = await workbenchKeys()
      const wrongCode = pairing.code === '000000' ? '111111' : '000000'
      for (let i = 0; i < 5; i += 1) {
        await client.app.inject({
          method: 'POST',
          url: '/cp/v1/pair/confirm',
          headers: client.auth(session.accessToken),
          payload: {
            workbenchId: workbench.id,
            code: wrongCode,
            deviceName: 'Pixel',
            devicePublicKey: phoneKeys.publicKey,
          },
        })
      }
      const locked = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm',
        headers: client.auth(session.accessToken),
        payload: {
          workbenchId: workbench.id,
          code: pairing.code,
          deviceName: 'Pixel',
          devicePublicKey: phoneKeys.publicKey,
        },
      })
      expect(locked.statusCode).toBe(429)
      expect(locked.json().error.code).toBe('pair_locked')
    } finally {
      await client.built.close()
    }
  })

  it('仅凭配对码直接添加工作台（confirm-code）', async () => {
    const client = await createClient()
    try {
      const session = await client.register('gina')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', publicKey: keys.publicKey, secret: keys.secret },
      })
      const workbench = registered.json().workbench
      // 旧桌面端上报的直连地址不能覆盖中继。
      const gatewayUrl = 'http://192.168.1.20:8791/remote-gateway'
      const beat = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/heartbeat`,
        headers: { 'x-workbench-secret': keys.secret },
        payload: { version: '0.1.0', gatewayUrl },
      })
      expect(beat.statusCode).toBe(200)
      const pairing = (
        await client.app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/pairings`,
          headers: { 'x-workbench-secret': keys.secret },
        })
      ).json()
      const phoneKeys = await workbenchKeys()
      const wrongCode = pairing.code === '000000' ? '111111' : '000000'

      const wrong = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm-code',
        headers: client.auth(session.accessToken),
        payload: { code: wrongCode, deviceName: 'Pixel 8', devicePublicKey: phoneKeys.publicKey },
      })
      expect(wrong.statusCode).toBe(400)

      const confirmed = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm-code',
        headers: client.auth(session.accessToken),
        payload: { code: pairing.code, deviceName: 'Pixel 8', devicePublicKey: phoneKeys.publicKey },
      })
      expect(confirmed.statusCode).toBe(200)
      expect(confirmed.json().workbench).toMatchObject({
        id: workbench.id,
        name: 'PC',
        gatewayUrl: `http://127.0.0.1:8790/cp/v1/gateway/${workbench.id}/remote-gateway`,
        relayGatewayUrl: `http://127.0.0.1:8790/cp/v1/gateway/${workbench.id}/remote-gateway`,
      })
      expect(confirmed.json().pairingGrant.split('.')).toHaveLength(3)

      // 已确认的配对码不能复用
      const reused = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm-code',
        headers: client.auth(session.accessToken),
        payload: { code: pairing.code, deviceName: 'Pixel 8', devicePublicKey: phoneKeys.publicKey },
      })
      expect(reused.statusCode).toBe(400)
    } finally {
      await client.built.close()
    }
  })

  it('仅凭配对码错误 5 次后锁定', async () => {
    const client = await createClient()
    try {
      const session = await client.register('gina-lock')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', publicKey: keys.publicKey, secret: keys.secret },
      })
      const workbench = registered.json().workbench
      const pairing = (
        await client.app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/pairings`,
          headers: { 'x-workbench-secret': keys.secret },
        })
      ).json()
      const phoneKeys = await workbenchKeys()
      const wrongCode = pairing.code === '000000' ? '111111' : '000000'
      for (let i = 0; i < 5; i += 1) {
        const wrong = await client.app.inject({
          method: 'POST',
          url: '/cp/v1/pair/confirm-code',
          headers: client.auth(session.accessToken),
          payload: { code: wrongCode, deviceName: 'Pixel', devicePublicKey: phoneKeys.publicKey },
        })
        expect(wrong.statusCode).toBe(i === 4 ? 429 : 400)
      }
      const locked = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/pair/confirm-code',
        headers: client.auth(session.accessToken),
        payload: { code: pairing.code, deviceName: 'Pixel', devicePublicKey: phoneKeys.publicKey },
      })
      expect(locked.statusCode).toBe(429)
      expect(locked.json().error.code).toBe('pair_locked')
    } finally {
      await client.built.close()
    }
  })

  it('登录后免码绑定自己的工作台（重装/换机恢复）', async () => {
    const client = await createClient()
    try {
      const session = await client.register('henry')
      const keys = await workbenchKeys()
      const registered = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', publicKey: keys.publicKey, secret: keys.secret },
      })
      const workbench = registered.json().workbench
      const phoneKeys = await workbenchKeys()

      const first = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/bind`,
        headers: client.auth(session.accessToken),
        payload: { deviceName: 'Pixel 9', devicePublicKey: phoneKeys.publicKey },
      })
      expect(first.statusCode).toBe(200)
      const bound = first.json()
      expect(bound.pairingGrant.split('.')).toHaveLength(3)
      expect(bound.workbench).toMatchObject({ id: workbench.id, name: 'PC' })
      expect(bound.scopes).toContain('sessions:read')

      // 同一设备重复绑定复用设备与授权，不产生重复记录
      const again = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/bind`,
        headers: client.auth(session.accessToken),
        payload: { deviceName: 'Pixel 9', devicePublicKey: phoneKeys.publicKey },
      })
      expect(again.statusCode).toBe(200)
      expect(again.json().device.id).toBe(bound.device.id)
      const devices = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/devices',
        headers: client.auth(session.accessToken),
      })
      expect(devices.json().devices).toHaveLength(1)
      expect(devices.json().devices[0].workbenches).toEqual([
        expect.objectContaining({ id: workbench.id }),
      ])

      // 设备被吊销后重新登录绑定，要恢复授权而不是返回空工作台列表
      await client.app.inject({
        method: 'DELETE',
        url: `/cp/v1/devices/${bound.device.id}`,
        headers: client.auth(session.accessToken),
      })
      const restored = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/bind`,
        headers: client.auth(session.accessToken),
        payload: { deviceName: 'Pixel 9', devicePublicKey: phoneKeys.publicKey },
      })
      expect(restored.statusCode).toBe(200)
      const devicesAfter = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/devices',
        headers: client.auth(session.accessToken),
      })
      expect(restored.json().device.id).not.toBe(bound.device.id)
      expect(devicesAfter.json().devices.find((row: { id: string }) => row.id === restored.json().device.id)).toMatchObject({
        revoked: false,
        workbenches: [expect.objectContaining({ id: workbench.id })],
      })

      // 别的账号不能绑定我的工作台，且不能通过状态码探测工作台是否存在
      const other = await client.register('ivan')
      const foreign = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/bind`,
        headers: client.auth(other.accessToken),
        payload: { deviceName: 'Other', devicePublicKey: (await workbenchKeys()).publicKey },
      })
      expect(foreign.statusCode).toBe(404)
      expect(foreign.json().error.code).toBe('not_found')

      // 未登录不能绑定
      const anonymous = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/bind`,
        payload: { deviceName: 'Anon', devicePublicKey: (await workbenchKeys()).publicKey },
      })
      expect(anonymous.statusCode).toBe(401)
    } finally {
      await client.built.close()
    }
  })

  it('健康检查不占用限流额度，业务接口仍然限流', async () => {
    const built = await buildApp({ config: { ...config, rateLimitMax: 2 } })
    try {
      for (let index = 0; index < 6; index += 1) {
        const health = await built.app.inject({ method: 'GET', url: '/health' })
        expect(health.statusCode).toBe(200)
      }
      let limited = false
      for (let index = 0; index < 6; index += 1) {
        const response = await built.app.inject({ method: 'GET', url: '/cp/v1/workbenches' })
        if (response.statusCode === 429) {
          limited = true
          break
        }
      }
      expect(limited).toBe(true)
    } finally {
      await built.close()
    }
  })

  it('错误响应统一，OpenAPI 每个操作都声明默认错误响应', async () => {
    const { built } = await createClient()
    try {
      const docs = (await built.app.inject({ method: 'GET', url: '/openapi.json' })).json()
      expect(docs.components?.schemas?.ErrorResponse).toBeTruthy()
      expect(docs.components.schemas.ErrorResponse.required).toContain('error')
      for (const [path, item] of Object.entries(docs.paths ?? {})) {
        for (const [method, operation] of Object.entries(item as Record<string, unknown>)) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue
          const responses = (operation as { responses?: Record<string, unknown> }).responses
          expect(responses?.default, `${method} ${path} 缺少默认错误响应`).toBeTruthy()
        }
      }

      const missing = await built.app.inject({ method: 'GET', url: '/cp/v1/not-exist' })
      expect(missing.statusCode).toBe(404)
      expect(missing.json().error).toMatchObject({ code: 'not_found', retryable: false })
      expect(typeof missing.json().error.requestId).toBe('string')

      const invalid = await built.app.inject({
        method: 'POST',
        url: '/cp/v1/auth/login',
        payload: {},
      })
      expect(invalid.statusCode).toBe(400)
      expect(invalid.json().error).toMatchObject({ code: 'invalid_request', retryable: false })
      expect(Array.isArray(invalid.json().error.details)).toBe(true)
    } finally {
      await built.close()
    }
  })

  it('同一安装实例轮换密钥，同名不同实例保留独立记录', async () => {
    const client = await createClient()
    try {
      const session = await client.register('bob')
      const first = await workbenchKeys()
      const created = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', installationId: 'e1a646cc-fab0-4b82-bca7-ebfab7fa2588', publicKey: first.publicKey, secret: first.secret },
      })
      expect(created.statusCode).toBe(201)
      const id = created.json().workbench.id

      const second = await workbenchKeys()
      const again = await client.app.inject({
        method: 'POST',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
        payload: { name: 'PC', installationId: 'e1a646cc-fab0-4b82-bca7-ebfab7fa2588', publicKey: second.publicKey, secret: second.secret },
      })
      expect(again.statusCode).toBe(201)
      expect(again.json().workbench.id).toBe(id)
      const other = await client.app.inject({
        method: 'POST', url: '/cp/v1/workbenches', headers: client.auth(session.accessToken),
        payload: { name: 'PC', installationId: '645f713f-6d89-46f0-838b-46621300525f',
          publicKey: first.publicKey, secret: first.secret },
      })
      expect(other.json().workbench.id).not.toBe(id)
      await client.app.relay.poll(id, 0)
      const listing = await client.app.inject({
        method: 'GET', url: '/cp/v1/workbenches', headers: client.auth(session.accessToken),
      })
      const otherId = other.json().workbench.id
      expect(listing.json().workbenches).toEqual(expect.arrayContaining([
        expect.objectContaining({ id, online: true, relayOnline: true,
          gatewayUrl: `http://127.0.0.1:8790/cp/v1/gateway/${id}/remote-gateway` }),
        expect.objectContaining({ id: otherId, online: true, relayOnline: false,
          gatewayUrl: `http://127.0.0.1:8790/cp/v1/gateway/${otherId}/remote-gateway` }),
      ]))

      const newSecret = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${id}/heartbeat`,
        headers: { 'x-workbench-secret': second.secret },
        payload: {},
      })
      expect(newSecret.statusCode).toBe(200)
      const oldSecret = await client.app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${id}/heartbeat`,
        headers: { 'x-workbench-secret': first.secret },
        payload: {},
      })
      expect(oldSecret.statusCode).toBe(401)

      const list = await client.app.inject({
        method: 'GET',
        url: '/cp/v1/workbenches',
        headers: client.auth(session.accessToken),
      })
      expect(list.json().workbenches).toHaveLength(2)
    } finally {
      await client.built.close()
    }
  })
})
