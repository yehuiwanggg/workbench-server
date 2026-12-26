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
  dataDir: '',
}

async function setup() {
  const built: BuiltApp = await buildApp({ config })
  const app = built.app as FastifyInstance
  const registered = await app.inject({
    method: 'POST',
    url: '/cp/v1/auth/register',
    payload: { username: 'grant-owner', password: 'password-123', deviceLabel: 'test' },
  })
  expect(registered.statusCode).toBe(201)
  const token = registered.json().accessToken as string
  const auth = { authorization: `Bearer ${token}` }
  async function createWorkbench(name: string) {
    const { publicKey } = await generateKeyPair('ES256', { extractable: true })
    const secret = randomBytes(32).toString('base64url')
    const response = await app.inject({
      method: 'POST',
      url: '/cp/v1/workbenches',
      headers: auth,
      payload: { name, publicKey: await exportJWK(publicKey), secret },
    })
    expect(response.statusCode).toBe(201)
    return { id: response.json().workbench.id as string, secret }
  }
  return { built, app, auth, createWorkbench }
}

describe('按工作台撤销设备授权', () => {
  it('撤销 A 后 A 心跳拿到失效设备 id，B 仍保留授权', async () => {
    const { built, app, auth, createWorkbench } = await setup()
    try {
      const a = await createWorkbench('电脑A')
      const b = await createWorkbench('电脑B')
      const { publicKey } = await generateKeyPair('ES256', { extractable: true })
      const deviceJwk = await exportJWK(publicKey)
      const bindA = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${a.id}/bind`,
        headers: auth,
        payload: { deviceName: '手机', devicePublicKey: deviceJwk },
      })
      expect(bindA.statusCode).toBe(200)
      const deviceId = bindA.json().device.id as string
      const bindB = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${b.id}/bind`,
        headers: auth,
        payload: { deviceName: '手机', devicePublicKey: deviceJwk },
      })
      expect(bindB.json().device.id).toBe(deviceId)

      const revoke = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/workbenches/${a.id}/devices/${deviceId}`,
        headers: auth,
      })
      expect(revoke.statusCode).toBe(204)

      const heartbeatA = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${a.id}/heartbeat`,
        headers: { 'x-workbench-secret': a.secret },
        payload: {},
      })
      expect(heartbeatA.json().revokedDeviceIds).toContain(deviceId)
      const heartbeatB = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${b.id}/heartbeat`,
        headers: { 'x-workbench-secret': b.secret },
        payload: {},
      })
      expect(heartbeatB.json().revokedDeviceIds).not.toContain(deviceId)

      // 设备列表里仍能看到 B 的授权，A 的授权已消失。
      const devices = await app.inject({ method: 'GET', url: '/cp/v1/devices', headers: auth })
      const device = devices.json().devices.find((item: { id: string }) => item.id === deviceId)
      expect(device.workbenches.map((item: { id: string }) => item.id)).toEqual([b.id])

      // 其他账号不能撤销；重复撤销不报错（幂等）。
      const stranger = await app.inject({
        method: 'POST',
        url: '/cp/v1/auth/register',
        payload: { username: 'grant-stranger', password: 'password-123', deviceLabel: 'test' },
      })
      const strangerAuth = { authorization: `Bearer ${stranger.json().accessToken}` }
      const denied = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/workbenches/${b.id}/devices/${deviceId}`,
        headers: strangerAuth,
      })
      expect(denied.statusCode).toBe(404)

      const again = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/workbenches/${a.id}/devices/${deviceId}`,
        headers: auth,
      })
      expect(again.statusCode).toBe(204)
    } finally {
      await built.close()
    }
  })
})
