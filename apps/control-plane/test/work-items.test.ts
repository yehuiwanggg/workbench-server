import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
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
    const body = response.json()
    return {
      token: body.accessToken as string,
      auth: { authorization: `Bearer ${body.accessToken as string}` },
      user: body.user as { id: string; username: string; personalOrgId: string },
    }
  }
  return { built, app, register }
}

describe('团队工作项分配与评审', () => {
  it('分配、开始、提交、退回、再提交、通过，以及分享只读', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('wi-owner')
      const member = await register('wi-member')
      const guest = await register('wi-guest')
      const orgId = owner.user.personalOrgId

      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: owner.auth,
        payload: { username: 'wi-member', role: 'member' },
      })
      const project = (await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: owner.auth,
        payload: { name: '工作项项目' },
      })).json().project

      // 只能分配给组织成员。
      const badAssignee = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: owner.auth,
        payload: { title: '任务', assigneeUserId: guest.user.id },
      })
      expect(badAssignee.statusCode).toBe(400)

      const created = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: owner.auth,
        payload: { title: '实现登录', description: '按设计稿实现', assigneeUserId: member.user.id },
      })
      expect(created.statusCode).toBe(201)
      const item = created.json().item
      expect(item).toMatchObject({
        title: '实现登录',
        status: 'todo',
        assigneeUserId: member.user.id,
        assigneeUsername: 'wi-member',
      })

      const list = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: member.auth,
      })
      expect(list.json().items.map((entry: { id: string }) => entry.id)).toEqual([item.id])

      const started = await app.inject({
        method: 'PATCH',
        url: `/cp/v1/work-items/${item.id}`,
        headers: member.auth,
        payload: { status: 'doing' },
      })
      expect(started.json().item.status).toBe('doing')

      const submitted = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/submit`,
        headers: member.auth,
      })
      expect(submitted.statusCode).toBe(200)
      expect(submitted.json().item.status).toBe('review')
      expect(submitted.json().item.submittedAt).not.toBeNull()

      // 普通成员不能评审；退回必须带修改意见。
      const memberReview = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/review`,
        headers: member.auth,
        payload: { decision: 'accept' },
      })
      expect(memberReview.statusCode).toBe(403)
      const rejectWithoutNote = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/review`,
        headers: owner.auth,
        payload: { decision: 'reject' },
      })
      expect(rejectWithoutNote.statusCode).toBe(400)

      const rejected = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/review`,
        headers: owner.auth,
        payload: { decision: 'reject', note: '缺少错误提示' },
      })
      expect(rejected.json().item).toMatchObject({ status: 'doing', reviewNote: '缺少错误提示' })

      await app.inject({ method: 'POST', url: `/cp/v1/work-items/${item.id}/submit`, headers: member.auth })
      const accepted = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/review`,
        headers: owner.auth,
        payload: { decision: 'accept', note: '通过' },
      })
      expect(accepted.json().item).toMatchObject({ status: 'done', reviewNote: '通过' })

      // 已完成不能直接改回 doing。
      const revert = await app.inject({
        method: 'PATCH',
        url: `/cp/v1/work-items/${item.id}`,
        headers: owner.auth,
        payload: { status: 'doing' },
      })
      expect(revert.statusCode).toBe(409)

      // 分享为只读的用户可以看工作项，但不能创建或提交。
      await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/shares`,
        headers: owner.auth,
        payload: { username: 'wi-guest', role: 'viewer' },
      })
      const guestList = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: guest.auth,
      })
      expect(guestList.json().items).toHaveLength(1)
      const guestCreate = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: guest.auth,
        payload: { title: '无权创建' },
      })
      expect(guestCreate.statusCode).toBe(403)

      // 归档后列表里消失。
      const archived = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/work-items/${item.id}`,
        headers: owner.auth,
      })
      expect(archived.statusCode).toBe(204)
      const afterArchive = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: owner.auth,
      })
      expect(afterArchive.json().items).toEqual([])

      // “我的工作项”只返回分配给我或我创建且仍可见的未归档项。
      const mineBefore = await app.inject({
        method: 'GET',
        url: '/cp/v1/work-items/mine',
        headers: member.auth,
      })
      expect(mineBefore.json().items).toEqual([])
      const secondItem = (await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: owner.auth,
        payload: { title: '分配给我的任务', assigneeUserId: member.user.id },
      })).json().item
      const mineForMember = await app.inject({
        method: 'GET',
        url: '/cp/v1/work-items/mine',
        headers: member.auth,
      })
      expect(mineForMember.json().items.map((entry: { id: string }) => entry.id)).toEqual([secondItem.id])
      expect(mineForMember.json().items[0]).toMatchObject({ projectName: '工作项项目', orgName: expect.any(String) })
      const mineForOwner = await app.inject({
        method: 'GET',
        url: '/cp/v1/work-items/mine',
        headers: owner.auth,
      })
      expect(mineForOwner.json().items.map((entry: { id: string }) => entry.id)).toEqual([secondItem.id])
      const mineForGuest = await app.inject({
        method: 'GET',
        url: '/cp/v1/work-items/mine',
        headers: guest.auth,
      })
      expect(mineForGuest.json().items).toEqual([])
    } finally {
      await built.close()
    }
  })
})
