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
    expect(response.statusCode).toBe(201)
    const body = response.json()
    return {
      token: body.accessToken as string,
      user: body.user as { id: string; username: string; personalOrgId: string },
    }
  }
  return { built, app, register }
}

describe('团队成员管理', () => {
  it('所有者添加成员、改角色、成员查看列表、移除成员', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('team-owner')
      const member = await register('team-member')
      const orgId = owner.user.personalOrgId
      const ownerAuth = { authorization: `Bearer ${owner.token}` }
      const memberAuth = { authorization: `Bearer ${member.token}` }

      const added = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'team-member', role: 'member' },
      })
      expect(added.statusCode).toBe(201)
      expect(added.json().member).toMatchObject({ username: 'team-member', role: 'member' })

      const listAsMember = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: memberAuth,
      })
      expect(listAsMember.statusCode).toBe(200)
      expect(listAsMember.json().myRole).toBe('member')
      expect(listAsMember.json().members.map((item: { username: string }) => item.username)).toEqual([
        'team-owner',
        'team-member',
      ])

      // 普通成员不能添加别人。
      const denied = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: memberAuth,
        payload: { username: 'someone', role: 'member' },
      })
      expect(denied.statusCode).toBe(403)

      // 所有者提升为管理员，管理员可以管理普通成员。
      const promoted = await app.inject({
        method: 'PATCH',
        url: `/cp/v1/orgs/${orgId}/members/${member.user.id}`,
        headers: ownerAuth,
        payload: { role: 'admin' },
      })
      expect(promoted.statusCode).toBe(200)
      expect(promoted.json().member.role).toBe('admin')

      const third = await register('team-third')
      const addedByAdmin = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: memberAuth,
        payload: { username: 'team-third', role: 'member' },
      })
      expect(addedByAdmin.statusCode).toBe(201)

      // 管理员不能移除所有者，也不能改所有者角色。
      const removeOwner = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/orgs/${orgId}/members/${owner.user.id}`,
        headers: memberAuth,
      })
      expect(removeOwner.statusCode).toBe(403)

      const removed = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/orgs/${orgId}/members/${third.user.id}`,
        headers: memberAuth,
      })
      expect(removed.statusCode).toBe(204)

      // 被移除后不再是成员，看不到成员列表。
      const removedList = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: { authorization: `Bearer ${third.token}` },
      })
      expect(removedList.statusCode).toBe(404)
    } finally {
      await built.close()
    }
  })

  it('非成员访问组织成员列表返回 404，重复添加会更新角色', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('team-owner-2')
      const stranger = await register('team-stranger')
      const orgId = owner.user.personalOrgId
      const ownerAuth = { authorization: `Bearer ${owner.token}` }

      const hidden = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: { authorization: `Bearer ${stranger.token}` },
      })
      expect(hidden.statusCode).toBe(404)

      const missingUser = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'nobody-here', role: 'member' },
      })
      expect(missingUser.statusCode).toBe(404)

      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'team-stranger', role: 'member' },
      })
      const again = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'team-stranger', role: 'admin' },
      })
      expect(again.statusCode).toBe(201)
      expect(again.json().member.role).toBe('admin')

      // 成员可以主动退出（所有者除外）。
      const left = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/orgs/${orgId}/members/${stranger.user.id}`,
        headers: { authorization: `Bearer ${stranger.token}` },
      })
      expect(left.statusCode).toBe(204)
    } finally {
      await built.close()
    }
  })

  it('组织审计日志仅所有者/管理员可见，包含成员与项目动作', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('audit-owner')
      const member = await register('audit-member')
      const orgId = owner.user.personalOrgId
      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { username: 'audit-member', role: 'member' },
      })
      await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { name: '审计项目' },
      })
      const ownerView = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/audit`,
        headers: { authorization: `Bearer ${owner.token}` },
      })
      expect(ownerView.statusCode).toBe(200)
      const actions = ownerView.json().entries.map((entry: { action: string }) => entry.action)
      expect(actions).toContain('org.member_add')
      expect(actions).toContain('project.create')
      expect(ownerView.json().entries[0].actorUsername).toBe('audit-owner')

      const memberView = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/audit`,
        headers: { authorization: `Bearer ${member.token}` },
      })
      expect(memberView.statusCode).toBe(403)
      const strangerView = await app.inject({
        method: 'GET',
        url: `/cp/v1/orgs/${orgId}/audit`,
        headers: { authorization: `Bearer ${(await register('audit-stranger')).token}` },
      })
      expect(strangerView.statusCode).toBe(404)
    } finally {
      await built.close()
    }
  })

  it('管理员不能通过添加成员接口设置或修改其他管理员', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('role-owner')
      const admin = await register('role-admin')
      const admin2 = await register('role-admin-2')
      await register('role-member')
      const orgId = owner.user.personalOrgId
      const ownerAuth = { authorization: `Bearer ${owner.token}` }
      const adminAuth = { authorization: `Bearer ${admin.token}` }
      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'role-admin', role: 'admin' },
      })
      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'role-admin-2', role: 'admin' },
      })

      const promoteSelf = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: adminAuth,
        payload: { username: 'role-owner', role: 'member' },
      })
      expect(promoteSelf.statusCode).toBe(409)

      const demoteAdmin = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: adminAuth,
        payload: { username: 'role-admin-2', role: 'member' },
      })
      expect(demoteAdmin.statusCode).toBe(403)

      const addAdmin = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: adminAuth,
        payload: { username: 'role-admin-2', role: 'admin' },
      })
      expect(addAdmin.statusCode).toBe(403)

      const addMember = await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: adminAuth,
        payload: { username: 'role-member', role: 'member' },
      })
      expect(addMember.statusCode).toBe(201)
    } finally {
      await built.close()
    }
  })
})
