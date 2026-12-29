import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'
import { buildApp, type BuiltApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { queuedTasks } from '../src/db/schema.js'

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
  async function register(username: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/cp/v1/auth/register',
      payload: { username, password: 'password-123', deviceLabel: 'test' },
    })
    const body = response.json()
    return { token: body.accessToken as string, auth: { authorization: `Bearer ${body.accessToken as string}` } }
  }
  async function createWorkbench(auth: Record<string, string>) {
    const { publicKey } = await generateKeyPair('ES256', { extractable: true })
    const secret = randomBytes(32).toString('base64url')
    const response = await app.inject({
      method: 'POST',
      url: '/cp/v1/workbenches',
      headers: auth,
      payload: { name: '电脑', publicKey: await exportJWK(publicKey), secret },
    })
    return { id: response.json().workbench.id as string, secret }
  }
  return { built, app, register, createWorkbench }
}

describe('离线任务队列', () => {
  it('创建、领取、完成一次；其他账号不可见；已领取不可取消', async () => {
    const { built, app, register, createWorkbench } = await setup()
    try {
      const owner = await register('qt-owner')
      const stranger = await register('qt-stranger')
      const workbench = await createWorkbench(owner.auth)

      const created = await app.inject({
        method: 'POST',
        url: '/cp/v1/queued-tasks',
        headers: owner.auth,
        payload: { workbenchId: workbench.id, sessionId: 'session-1', prompt: '写日报', expiresInMinutes: 30 },
      })
      expect(created.statusCode).toBe(201)
      const task = created.json().task
      expect(task).toMatchObject({ status: 'queued', prompt: '写日报', sessionId: 'session-1' })

      // 其他账号看不到也取消不了。
      const strangerList = await app.inject({ method: 'GET', url: '/cp/v1/queued-tasks', headers: stranger.auth })
      expect(strangerList.json().tasks).toEqual([])
      const strangerCancel = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/queued-tasks/${task.id}`,
        headers: stranger.auth,
      })
      expect(strangerCancel.statusCode).toBe(404)

      const claimed = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
        headers: { 'x-workbench-secret': workbench.secret },
      })
      expect(claimed.statusCode).toBe(200)
      expect(claimed.json().task).toMatchObject({ id: task.id, sessionId: 'session-1', prompt: '写日报' })

      const again = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
        headers: { 'x-workbench-secret': workbench.secret },
      })
      expect(again.json().task).toBeNull()

      const cancelClaimed = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/queued-tasks/${task.id}`,
        headers: owner.auth,
      })
      expect(cancelClaimed.statusCode).toBe(409)

      const done = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/${task.id}/complete`,
        headers: { 'x-workbench-secret': workbench.secret },
        payload: { ok: true },
      })
      expect(done.statusCode).toBe(200)
      const doneAgain = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/${task.id}/complete`,
        headers: { 'x-workbench-secret': workbench.secret },
        payload: { ok: false, error: '迟到的失败' },
      })
      expect(doneAgain.statusCode).toBe(200)

      const list = await app.inject({ method: 'GET', url: '/cp/v1/queued-tasks', headers: owner.auth })
      expect(list.json().tasks[0].status).toBe('done')
      expect(list.json().tasks[0].error).toBe('')
    } finally {
      await built.close()
    }
  })

  it('取消、过期与卡住的 claimed 任务可重新领取', async () => {
    const { built, app, register, createWorkbench } = await setup()
    try {
      const owner = await register('qt-owner-2')
      const workbench = await createWorkbench(owner.auth)

      async function create(prompt: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/cp/v1/queued-tasks',
          headers: owner.auth,
          payload: { workbenchId: workbench.id, sessionId: 's1', prompt, expiresInMinutes: 30 },
        })
        return response.json().task as { id: string }
      }
      const cancelMe = await create('取消我')
      const cancelled = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/queued-tasks/${cancelMe.id}`,
        headers: owner.auth,
      })
      expect(cancelled.json().task.status).toBe('cancelled')

      const expired = await create('过期我')
      await app.db.update(queuedTasks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(queuedTasks.id, expired.id))

      const stale = await create('卡住的任务')
      const firstClaim = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
        headers: { 'x-workbench-secret': workbench.secret },
      })
      expect(firstClaim.json().task.id).toBe(stale.id)
      await app.db
        .update(queuedTasks)
        .set({ claimedAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(queuedTasks.id, stale.id))

      const reclaim = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
        headers: { 'x-workbench-secret': workbench.secret },
      })
      expect(reclaim.json().task.id).toBe(stale.id)

      const renewed = await app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/${stale.id}/renew`,
        headers: { 'x-workbench-secret': workbench.secret }, payload: {},
      })
      expect(renewed.json()).toEqual({ ok: true })
      await app.db.update(queuedTasks).set({
        claimedAt: new Date(Date.now() - 10 * 60_000),
        expiresAt: new Date(Date.now() - 1000),
      }).where(eq(queuedTasks.id, stale.id))
      const resume = await app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/queued-tasks/claim`,
        headers: { 'x-workbench-secret': workbench.secret },
      })
      expect(resume.json().task.id).toBe(stale.id)

      const list = await app.inject({ method: 'GET', url: '/cp/v1/queued-tasks', headers: owner.auth })
      const statusById = Object.fromEntries(list.json().tasks.map((item: { id: string; status: string }) => [item.id, item.status]))
      expect(statusById[cancelMe.id]).toBe('cancelled')
      expect(statusById[expired.id]).toBe('expired')
      expect(statusById[stale.id]).toBe('claimed')
    } finally {
      await built.close()
    }
  })
})
