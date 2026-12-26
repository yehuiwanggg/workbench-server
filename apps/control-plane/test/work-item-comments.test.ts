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
      user: body.user as { id: string; personalOrgId: string },
    }
  }
  return { built, app, register }
}

describe('工作项评论', () => {
  it('可编辑成员评论，只读分享可看不能写，作者或管理员可删', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('wic-owner')
      const member = await register('wic-member')
      const guest = await register('wic-guest')
      const orgId = owner.user.personalOrgId
      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: owner.auth,
        payload: { username: 'wic-member', role: 'member' },
      })
      const project = (await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: owner.auth,
        payload: { name: '评论项目' },
      })).json().project
      await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/shares`,
        headers: owner.auth,
        payload: { username: 'wic-guest', role: 'viewer' },
      })
      const item = (await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/work-items`,
        headers: owner.auth,
        payload: { title: '需要评论的任务' },
      })).json().item

      const memberComment = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: member.auth,
        payload: { body: '我先看一下' },
      })
      expect(memberComment.statusCode).toBe(201)
      const first = memberComment.json().comment
      expect(first).toMatchObject({ body: '我先看一下', authorUsername: 'wic-member' })

      const ownerComment = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: owner.auth,
        payload: { body: '尽快处理' },
      })
      expect(ownerComment.statusCode).toBe(201)

      const guestList = await app.inject({
        method: 'GET',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: guest.auth,
      })
      expect(guestList.statusCode).toBe(200)
      expect(guestList.json().comments.map((entry: { body: string }) => entry.body)).toEqual(['我先看一下', '尽快处理'])

      const guestComment = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: guest.auth,
        payload: { body: '只读用户不能评论' },
      })
      expect(guestComment.statusCode).toBe(403)

      // 成员不能删别人的评论，可以删自己的。
      const deleteOwner = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/work-items/${item.id}/comments/${ownerComment.json().comment.id}`,
        headers: member.auth,
      })
      expect(deleteOwner.statusCode).toBe(403)
      const deleteOwn = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/work-items/${item.id}/comments/${first.id}`,
        headers: member.auth,
      })
      expect(deleteOwn.statusCode).toBe(204)

      // 管理员（所有者）可以删成员的评论。
      const second = await app.inject({
        method: 'POST',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: member.auth,
        payload: { body: '补充说明' },
      })
      const adminDelete = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/work-items/${item.id}/comments/${second.json().comment.id}`,
        headers: owner.auth,
      })
      expect(adminDelete.statusCode).toBe(204)

      const finalList = await app.inject({
        method: 'GET',
        url: `/cp/v1/work-items/${item.id}/comments`,
        headers: owner.auth,
      })
      expect(finalList.json().comments.map((entry: { body: string }) => entry.body)).toEqual(['尽快处理'])
    } finally {
      await built.close()
    }
  })
})
