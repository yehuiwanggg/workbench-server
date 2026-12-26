import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { createServer } from 'node:http'
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'
import { buildApp, type BuiltApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'

function baseConfig(extra: Record<string, string> = {}) {
  return {
    ...loadConfig({
      CP_ACCESS_SECRET: 'test-secret-test-secret-test-secret',
      CP_RATE_LIMIT_MAX: '0',
      CP_PUBLIC_URL: 'http://127.0.0.1:8790',
      ...extra,
    } as NodeJS.ProcessEnv),
    dataDir: '',
  }
}

async function withPushEndpoint(run: (endpoint: string, received: unknown[]) => Promise<void>) {
  const received: unknown[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try {
    await run(`http://127.0.0.1:${address.port}/push`, received)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function setup(endpoint: string) {
  const built: BuiltApp = await buildApp({
    config: baseConfig({ CP_PUSH_ENDPOINT: endpoint, CP_PUSH_TOKEN: 'push-token' }),
  })
  const app = built.app as FastifyInstance
  const registered = await app.inject({
    method: 'POST',
    url: '/cp/v1/auth/register',
    payload: { username: 'push-owner', password: 'password-123', deviceLabel: 'test' },
  })
  const token = registered.json().accessToken as string
  const auth = { authorization: `Bearer ${token}` }
  const { publicKey } = await generateKeyPair('ES256', { extractable: true })
  const secret = randomBytes(32).toString('base64url')
  const workbench = await app.inject({
    method: 'POST',
    url: '/cp/v1/workbenches',
    headers: auth,
    payload: { name: '电脑', publicKey: await exportJWK(publicKey), secret },
  })
  return { built, app, auth, workbench: { id: workbench.json().workbench.id as string, secret } }
}

function event(state: string, eventId: string, taskId = 'task-1') {
  return {
    eventId,
    taskId,
    sessionId: 'session-1',
    project: 'D:/a',
    type: 'state',
    state,
    title: '私密任务标题',
    summary: '私密摘要',
    createdAt: '2026-12-26T06:00:00.000Z',
  }
}

describe('系统推送', () => {
  it('任务进入待处理/完成状态时向已注册的推送客户端发送摘要，不泄露任务标题', async () => {
    await withPushEndpoint(async (endpoint, received) => {
      const { built, app, auth, workbench } = await setup(endpoint)
      try {
        const registered = await app.inject({
          method: 'POST',
          url: '/cp/v1/push/devices',
          headers: auth,
          payload: { clientId: 'push-client-1', platform: 'android' },
        })
        expect(registered.statusCode).toBe(201)

        // running 不发推送。
        const running = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: { events: [event('running', 'e1')] },
        })
        expect(running.statusCode).toBe(200)
        expect(received).toHaveLength(0)

        const completed = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: { events: [event('completed', 'e2')] },
        })
        expect(completed.statusCode).toBe(200)
        expect(received).toHaveLength(1)
        const message = received[0] as { url: string; auth: string; body: { title: string; body: string; clientIds: string[]; data: Record<string, string> } }
        expect(message.url).toBe('/push')
        expect(message.auth).toBe('Bearer push-token')
        expect(message.body).toMatchObject({
          title: 'Workbench',
          body: '有任务已完成',
          clientIds: ['push-client-1'],
          data: { workbenchId: workbench.id, taskId: 'task-1', sessionId: 'session-1', state: 'completed' },
        })
        expect(JSON.stringify(message.body)).not.toContain('私密任务标题')

        // 同一批多个状态只按任务最终状态发一次。
        const batch = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: {
            events: [
              event('waiting_input', 'e3', 'task-2'),
              event('completed', 'e4', 'task-2'),
            ],
          },
        })
        expect(batch.statusCode).toBe(200)
        expect(received).toHaveLength(2)
        expect((received[1] as { body: { body: string } }).body.body).toBe('有任务已完成')
      } finally {
        await built.close()
      }
    })
  })

  it('注销推送标识后不再发送，未注册时不发送', async () => {
    await withPushEndpoint(async (endpoint, received) => {
      const { built, app, auth, workbench } = await setup(endpoint)
      try {
        const unregistered = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: { events: [event('failed', 'e1')] },
        })
        expect(unregistered.statusCode).toBe(200)
        expect(received).toHaveLength(0)

        await app.inject({
          method: 'POST',
          url: '/cp/v1/push/devices',
          headers: auth,
          payload: { clientId: 'push-client-2', platform: 'android' },
        })
        const removed = await app.inject({
          method: 'DELETE',
          url: '/cp/v1/push/devices/push-client-2',
          headers: auth,
        })
        expect(removed.statusCode).toBe(204)
        await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: { events: [event('failed', 'e2')] },
        })
        expect(received).toHaveLength(0)
      } finally {
        await built.close()
      }
    })
  })

  it('离线任务完成/失败时推送摘要（不含提示词）', async () => {
    await withPushEndpoint(async (endpoint, received) => {
      const { built, app, auth, workbench } = await setup(endpoint)
      try {
        await app.inject({
          method: 'POST',
          url: '/cp/v1/push/devices',
          headers: auth,
          payload: { clientId: 'push-client-qtask', platform: 'android' },
        })
        const created = await app.inject({
          method: 'POST',
          url: '/cp/v1/queued-tasks',
          headers: auth,
          payload: { workbenchId: workbench.id, sessionId: 'session-9', prompt: '私密的离线提示词', expiresInMinutes: 30 },
        })
        expect(created.statusCode).toBe(201)
        const taskId = created.json().task.id as string
        const claim = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
          headers: { 'x-workbench-secret': workbench.secret },
        })
        expect(claim.json().task.id).toBe(taskId)
        const complete = await app.inject({
          method: 'POST',
          url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/${taskId}/complete`,
          headers: { 'x-workbench-secret': workbench.secret },
          payload: { ok: true },
        })
        expect(complete.statusCode).toBe(200)
        expect(received).toHaveLength(1)
        const message = received[0] as { body: { body: string; data: Record<string, string> } }
        expect(message.body.body).toBe('离线任务已完成')
        expect(message.body.data).toMatchObject({
          workbenchId: workbench.id,
          sessionId: 'session-9',
          queuedTaskId: taskId,
          state: 'queued_task_done',
        })
        expect(JSON.stringify(message.body)).not.toContain('私密的离线提示词')
      } finally {
        await built.close()
      }
    })
  })
})
