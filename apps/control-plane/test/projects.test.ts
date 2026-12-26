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

describe('团队项目与分享', () => {
  it('组织成员可见可编辑，分享用户按 viewer/editor 控制，所有者可归档', async () => {
    const { built, app, register } = await setup()
    try {
      const owner = await register('proj-owner')
      const member = await register('proj-member')
      const guest = await register('proj-guest')
      const ownerAuth = { authorization: `Bearer ${owner.token}` }
      const memberAuth = { authorization: `Bearer ${member.token}` }
      const guestAuth = { authorization: `Bearer ${guest.token}` }
      const orgId = owner.user.personalOrgId

      await app.inject({
        method: 'POST',
        url: `/cp/v1/orgs/${orgId}/members`,
        headers: ownerAuth,
        payload: { username: 'proj-member', role: 'member' },
      })

      const created = await app.inject({
        method: 'POST',
        url: '/cp/v1/projects',
        headers: ownerAuth,
        payload: { name: '工作台项目', gitUrl: 'https://example.com/repo.git', defaultBranch: 'main' },
      })
      expect(created.statusCode).toBe(201)
      const project = created.json().project
      expect(project).toMatchObject({
        name: '工作台项目',
        gitUrl: 'https://example.com/repo.git',
        defaultBranch: 'main',
        role: 'owner',
        source: 'org',
      })

      const memberList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: memberAuth })
      expect(memberList.json().projects.map((item: { id: string }) => item.id)).toEqual([project.id])
      expect(memberList.json().projects[0].role).toBe('member')

      const strangerList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: guestAuth })
      expect(strangerList.json().projects).toEqual([])

      // 普通成员不能分享。
      const memberShare = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/shares`,
        headers: memberAuth,
        payload: { username: 'proj-guest', role: 'viewer' },
      })
      expect(memberShare.statusCode).toBe(403)

      const shared = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/shares`,
        headers: ownerAuth,
        payload: { username: 'proj-guest', role: 'viewer' },
      })
      expect(shared.statusCode).toBe(201)
      const shareId = shared.json().share.id

      const guestList = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: guestAuth })
      expect(guestList.json().projects[0]).toMatchObject({ id: project.id, role: 'viewer', source: 'share' })

      const deniedEdit = await app.inject({
        method: 'PATCH',
        url: `/cp/v1/projects/${project.id}`,
        headers: guestAuth,
        payload: { name: '被改了' },
      })
      expect(deniedEdit.statusCode).toBe(403)

      // 升级为 editor 后可修改项目名称。
      const upgraded = await app.inject({
        method: 'POST',
        url: `/cp/v1/projects/${project.id}/shares`,
        headers: ownerAuth,
        payload: { username: 'proj-guest', role: 'editor' },
      })
      expect(upgraded.statusCode).toBe(201)
      const edited = await app.inject({
        method: 'PATCH',
        url: `/cp/v1/projects/${project.id}`,
        headers: guestAuth,
        payload: { name: '改名后的项目' },
      })
      expect(edited.statusCode).toBe(200)
      expect(edited.json().project.name).toBe('改名后的项目')

      const detail = await app.inject({
        method: 'GET',
        url: `/cp/v1/projects/${project.id}`,
        headers: ownerAuth,
      })
      expect(detail.json().shares.map((item: { username: string; role: string }) => [item.username, item.role]))
        .toEqual([['proj-guest', 'editor']])

      const removed = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/projects/${project.id}/shares/${shareId}`,
        headers: ownerAuth,
      })
      expect(removed.statusCode).toBe(204)
      const guestAfter = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: guestAuth })
      expect(guestAfter.json().projects).toEqual([])

      // 成员不能归档；所有者归档后成员列表里消失。
      const memberArchive = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/projects/${project.id}`,
        headers: memberAuth,
      })
      expect(memberArchive.statusCode).toBe(403)
      const archived = await app.inject({
        method: 'DELETE',
        url: `/cp/v1/projects/${project.id}`,
        headers: ownerAuth,
      })
      expect(archived.statusCode).toBe(204)
      const memberAfter = await app.inject({ method: 'GET', url: '/cp/v1/projects', headers: memberAuth })
      expect(memberAfter.json().projects).toEqual([])
    } finally {
      await built.close()
    }
  })
})
