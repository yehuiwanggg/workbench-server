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
      auth: { authorization: `Bearer ${body.accessToken as string}` },
      user: body.user as { id: string; personalOrgId: string },
    }
  }
  return { built, app, register }
}

describe('团队多账号与跨项目隔离', () => {
  it('两个账号、两个项目互相隔离；移除成员与取消分享后权限立即回收', async () => {
    const { built, app, register } = await setup()
    try {
      const alice = await register('iso-alice')
      const aliceMember = await register('iso-alice-member')
      const bob = await register('iso-bob')

      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${alice.user.personalOrgId}/members`,
        headers: alice.auth,
        payload: { username: 'iso-alice-member', role: 'member' },
      })

      const projectA1 = (await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: alice.auth,
        payload: { name: 'A 的共享项目' },
      })).json().project
      const projectA2 = (await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: alice.auth,
        payload: { name: 'A 的私有项目' },
      })).json().project
      const projectB = (await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: bob.auth,
        payload: { name: 'B 的项目' },
      })).json().project

      // A 只把 A1 以只读分享给 B；A2 完全不共享。
      const share = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${projectA1.id}/shares`,
        headers: alice.auth,
        payload: { username: 'iso-bob', role: 'viewer' },
      })
      expect(share.statusCode).toBe(201)

      // B 的列表只包含自己的项目 + A1。
      const bobList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: bob.auth })
      expect(bobList.json().projects.map((item: { id: string }) => item.id).sort())
        .toEqual([projectA1.id, projectB.id].sort())

      // B 看不到也访问不了 A2（跨项目隔离）。
      const bobP2 = await app.inject({ method: 'GET', url: `/cp/v1/projects/${projectA2.id}`, headers: bob.auth })
      expect(bobP2.statusCode).toBe(404)
      const bobP2Items = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${projectA2.id}/work-items`,
        headers: bob.auth,
      })
      expect(bobP2Items.statusCode).toBe(404)
      const bobP2Create = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${projectA2.id}/work-items`,
        headers: bob.auth,
        payload: { title: '越权创建' },
      })
      expect(bobP2Create.statusCode).toBe(404)

      // A 看不到 B 的项目。
      const aliceList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: alice.auth })
      expect(aliceList.json().projects.map((item: { id: string }) => item.id).sort())
        .toEqual([projectA1.id, projectA2.id].sort())

      // A 组织成员能看到两个项目，移除成员后立即失去访问。
      const memberList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: aliceMember.auth })
      expect(memberList.json().projects).toHaveLength(2)
      const removed = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/orgs/${alice.user.personalOrgId}/members/${aliceMember.user.id}`,
        headers: alice.auth,
      })
      expect(removed.statusCode).toBe(204)
      const memberAfter = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: aliceMember.auth })
      expect(memberAfter.json().projects).toEqual([])
      const memberItemsAfter = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${projectA1.id}/work-items`,
        headers: aliceMember.auth,
      })
      expect(memberItemsAfter.statusCode).toBe(404)

      // 取消分享后 B 立即失去 A1 的访问。
      const removedShare = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/projects/${projectA1.id}/shares/${share.json().share.id}`,
        headers: alice.auth,
      })
      expect(removedShare.statusCode).toBe(204)
      const bobAfter = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: bob.auth })
      expect(bobAfter.json().projects.map((item: { id: string }) => item.id)).toEqual([projectB.id])
      const bobP1 = await app.inject({ method: 'GET', url: `/cp/v1/projects/${projectA1.id}`, headers: bob.auth })
      expect(bobP1.statusCode).toBe(404)

      // “我的工作项”只返回自己账号可见项目里的项。
      await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${projectB.id}/work-items`,
        headers: bob.auth,
        payload: { title: 'B 自己的任务' },
      })
      const bobMine = await app.inject({ method: 'GET', url: '/cp/v1/work-items/mine', headers: bob.auth })
      expect(bobMine.json().items.map((item: { title: string }) => item.title)).toEqual(['B 自己的任务'])
      const aliceMine = await app.inject({ method: 'GET', url: '/cp/v1/work-items/mine', headers: alice.auth })
      expect(aliceMine.json().items).toEqual([])
    } finally {
      await built.close()
    }
  })
})
