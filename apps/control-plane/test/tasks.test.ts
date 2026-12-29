import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { eq, sql } from 'drizzle-orm'
import { tasks } from '../src/db/schema.js'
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
  async function register(username: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/cp/v1/auth/register',
      payload: { username, password: 'password-123', deviceLabel: 'test' },
    })
    expect(response.statusCode).toBe(201)
    const body = response.json()
    return { token: body.accessToken as string, user: body.user as { id: string } }
  }
  async function registerWorkbench(token: string) {
    const { publicKey } = await generateKeyPair('ES256', { extractable: true })
    const secret = randomBytes(32).toString('base64url')
    const response = await app.inject({
      method: 'POST',
      url: '/cp/v1/workbenches',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: '电脑', publicKey: await exportJWK(publicKey), secret },
    })
    expect(response.statusCode).toBe(201)
    return { id: response.json().workbench.id as string, secret }
  }
  return { built, app, register, registerWorkbench }
}

function event(eventId: string, patch: Record<string, unknown> = {}) {
  return {
    eventId,
    taskId: 'task-1',
    sessionId: 'session-1',
    project: 'D:/project/alpha',
    type: 'state',
    state: 'running',
    title: '修复登录',
    summary: '正在运行',
    data: { turn: 2 },
    createdAt: '2026-12-26T06:00:00.000Z',
    ...patch,
  }
}

describe('tasks 事件流', () => {
  it('工作台上报事件后，账号任务流按游标返回并去重', async () => {
    const { built, app, register, registerWorkbench } = await setup()
    try {
      const owner = await register('task-owner')
      const workbench = await registerWorkbench(owner.token)
      const headers = { 'x-workbench-secret': workbench.secret }

      const first = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers,
        payload: {
          events: [
            event('e1', { state: 'running', summary: '正在运行', createdAt: '2026-12-26T06:00:00.000Z' }),
            event('e2', { state: 'completed', summary: '已完成', createdAt: '2026-12-26T06:01:00.000Z' }),
          ],
        },
      })
      expect(first.statusCode).toBe(200)
      expect(first.json()).toMatchObject({ ok: true, accepted: 2, duplicates: 0 })
      expect(first.json().cursor).toBeGreaterThan(0)

      // 同一 eventId 重试不会重复写入，也不会回退任务状态。
      const retry = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers,
        payload: { events: [event('e2', { state: 'running' })] },
      })
      expect(retry.json()).toMatchObject({ ok: true, accepted: 0, duplicates: 1 })

      const feed = await app.inject({
        method: 'GET',
        url: '/cp/v1/tasks?cursor=0',
        headers: { authorization: `Bearer ${owner.token}` },
      })
      expect(feed.statusCode).toBe(200)
      const body = feed.json()
      expect(body.events.map((item: { eventId: string }) => item.eventId)).toEqual(['e1', 'e2'])
      expect(body.cursor).toBeGreaterThan(0)
      expect(body.tasks).toHaveLength(1)
      expect(body.tasks[0]).toMatchObject({
        workbenchId: workbench.id,
        taskId: 'task-1',
        state: 'completed',
        title: '修复登录',
        summary: '已完成',
        evidence: { turn: 2 },
      })

      // 用返回游标继续拉取时没有新事件。
      const next = await app.inject({
        method: 'GET',
        url: `/cp/v1/tasks?cursor=${body.cursor}`,
        headers: { authorization: `Bearer ${owner.token}` },
      })
      expect(next.json().events).toEqual([])
      expect(next.json().cursor).toBe(body.cursor)
    } finally {
      await built.close()
    }
  })

  it('其他账号看不到任务事件，非法状态与缺失凭据被拒绝', async () => {
    const { built, app, register, registerWorkbench } = await setup()
    try {
      const owner = await register('task-owner-2')
      const stranger = await register('task-stranger')
      const workbench = await registerWorkbench(owner.token)
      const publish = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers: { 'x-workbench-secret': workbench.secret },
        payload: { events: [event('e1')] },
      })
      expect(publish.statusCode).toBe(200)

      const strangerFeed = await app.inject({
        method: 'GET',
        url: '/cp/v1/tasks',
        headers: { authorization: `Bearer ${stranger.token}` },
      })
      expect(strangerFeed.statusCode).toBe(200)
      expect(strangerFeed.json().events).toEqual([])
      expect(strangerFeed.json().tasks).toEqual([])

      const badState = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers: { 'x-workbench-secret': workbench.secret },
        payload: { events: [event('e2', { state: 'doing' })] },
      })
      expect(badState.statusCode).toBe(400)

      const noSecret = await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        payload: { events: [event('e3')] },
      })
      expect(noSecret.statusCode).toBe(401)

      const noAuth = await app.inject({ method: 'GET', url: '/cp/v1/tasks' })
      expect(noAuth.statusCode).toBe(401)
    } finally {
      await built.close()
    }
  })

  it('同一会话更换 taskId 时只保留最新任务快照，不产生重复运行中任务', async () => {
    const { built, app, register, registerWorkbench } = await setup()
    try {
      const owner = await register('task-owner-3')
      const workbench = await registerWorkbench(owner.token)
      const headers = { 'x-workbench-secret': workbench.secret }
      await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers,
        payload: { events: [event('e1', { taskId: 'session-1:100', state: 'running' })] },
      })
      await app.inject({
        method: 'POST',
        url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers,
        payload: { events: [event('e2', { taskId: 'session-1:200', state: 'running', createdAt: '2026-12-26T06:02:00.000Z' })] },
      })
      const feed = await app.inject({
        method: 'GET',
        url: '/cp/v1/tasks?cursor=0',
        headers: { authorization: `Bearer ${owner.token}` },
      })
      expect(feed.json().tasks).toHaveLength(1)
      expect(feed.json().tasks[0]).toMatchObject({ taskId: 'session-1:200', state: 'running' })
      await app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/tasks/events`, headers,
        payload: { events: [event('e3', { taskId: 'session-1', state: 'completed', createdAt: '2026-12-26T06:03:00.000Z' })] },
      })
      await app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/tasks/events`, headers,
        payload: { events: [event('e4', { taskId: 'session-1:100', state: 'running' }),
          event('e5', { taskId: 'session-1', state: 'running' })] },
      })
      const current = await app.inject({ method: 'GET', url: '/cp/v1/tasks?cursor=0', headers: { authorization: `Bearer ${owner.token}` } })
      expect(current.json().tasks).toHaveLength(1)
      expect(current.json().tasks[0]).toMatchObject({ taskId: 'session-1', state: 'completed' })
      expect(current.json().events).toHaveLength(5)
    } finally {
      await built.close()
    }
  })

  it('保留无会话的独立任务，并从事件日志恢复历史迁移误删的快照', async () => {
    const { built, app, register, registerWorkbench } = await setup()
    try {
      const owner = await register('task-owner-independent')
      const workbench = await registerWorkbench(owner.token)
      const response = await app.inject({
        method: 'POST', url: `/cp/v1/workbenches/${workbench.id}/tasks/events`,
        headers: { 'x-workbench-secret': workbench.secret },
        payload: { events: [event('i1', { taskId: 'independent-1', sessionId: '' }),
          event('i2', { taskId: 'independent-2', sessionId: '' })] },
      })
      expect(response.statusCode).toBe(200)
      const cleanup = readFileSync(new URL('../drizzle/0010_cleanup_duplicate_tasks.sql', import.meta.url), 'utf8')
      const recover = readFileSync(new URL('../drizzle/0011_restore_independent_tasks.sql', import.meta.url), 'utf8')
      await app.db.execute(sql.raw(cleanup))
      expect(await app.db.select().from(tasks)).toHaveLength(2)
      await app.db.delete(tasks).where(eq(tasks.taskId, 'independent-1'))
      await app.db.execute(sql.raw(recover))
      await app.db.execute(sql.raw(cleanup))
      await app.db.execute(sql.raw(recover))
      expect(await app.db.select().from(tasks)).toHaveLength(2)
    } finally {
      await built.close()
    }
  })
})
