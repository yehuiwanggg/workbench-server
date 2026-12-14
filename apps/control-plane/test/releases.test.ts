import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createReleaseApp(manifest: Record<string, unknown> | null) {
  const releaseDir = await mkdtemp(path.join(os.tmpdir(), 'workbench-release-'))
  tempDirs.push(releaseDir)
  const platformDir = path.join(releaseDir, '__UNI__99DA4AF', 'android')
  await mkdir(platformDir, { recursive: true })
  if (manifest) {
    await writeFile(path.join(platformDir, 'latest.json'), JSON.stringify(manifest))
    if (typeof manifest.fileName === 'string') {
      await writeFile(path.join(platformDir, manifest.fileName), Buffer.from('fake-apk'))
    }
    const wgt = manifest.wgt as { fileName?: unknown } | undefined
    if (wgt && typeof wgt.fileName === 'string') {
      await writeFile(path.join(platformDir, wgt.fileName), Buffer.from('fake-wgt'))
    }
  }
  const built = await buildApp({
    config: {
      ...loadConfig({
        CP_ACCESS_SECRET: 'test-secret-test-secret-test-secret',
        CP_RATE_LIMIT_MAX: '0',
        CP_PUBLIC_URL: 'http://127.0.0.1:8790',
      } as NodeJS.ProcessEnv),
      dataDir: '',
      releaseDir,
    },
  })
  return built
}

describe('App 版本发布接口', () => {
  it('返回最新版本和可下载地址', async () => {
    const built: BuiltApp = await createReleaseApp({
      versionCode: 101,
      versionName: '0.1.1',
      fileName: '__UNI__99DA4AF__20261213000000.apk',
      minSupportedVersionCode: 100,
      sha256: 'a'.repeat(64),
      changelog: ['修复登录跳转'],
      force: false,
      publishedAt: '2026-12-13T00:00:00.000Z',
    })
    try {
      const response = await built.app.inject({
        method: 'GET',
        url: '/cp/v1/apps/__UNI__99DA4AF/releases/latest?platform=android',
      })
      expect(response.statusCode).toBe(200)
      const release = response.json().release
      expect(release).toMatchObject({
        appId: '__UNI__99DA4AF',
        platform: 'android',
        versionCode: 101,
        versionName: '0.1.1',
        minSupportedVersionCode: 100,
        fileName: '__UNI__99DA4AF__20261213000000.apk',
        changelog: ['修复登录跳转'],
        force: false,
      })
      expect(release.downloadUrl).toBe(
        'http://127.0.0.1:8790/cp/v1/apps/__UNI__99DA4AF/releases/android/__UNI__99DA4AF__20261213000000.apk',
      )
      expect(release.fileSize).toBe(8)
    } finally {
      await built.close()
    }
  })

  it('下载清单登记的安装包', async () => {
    const built = await createReleaseApp({
      versionCode: 101,
      versionName: '0.1.1',
      fileName: '__UNI__99DA4AF__20261213000000.apk',
      sha256: 'c'.repeat(64),
      changelog: [],
      force: true,
    })
    try {
      const response = await built.app.inject({
        method: 'GET',
        url: '/cp/v1/apps/__UNI__99DA4AF/releases/android/__UNI__99DA4AF__20261213000000.apk',
      })
      expect(response.statusCode).toBe(200)
      expect(response.headers['content-type']).toContain('application/vnd.android.package-archive')
      expect(response.rawPayload.toString()).toBe('fake-apk')
    } finally {
      await built.close()
    }
  })

  it('清单带热更新资源包时返回 wgt 地址并可下载', async () => {
    const built = await createReleaseApp({
      versionCode: 115,
      versionName: '0.1.15',
      fileName: '__UNI__99DA4AF__20261213000000.apk',
      sha256: 'd'.repeat(64),
      changelog: [],
      force: false,
      wgt: {
        versionCode: 116,
        fileName: '__UNI__99DA4AF__20261213120000.wgt',
        sha256: 'b'.repeat(64),
      },
    })
    try {
      const response = await built.app.inject({
        method: 'GET',
        url: '/cp/v1/apps/__UNI__99DA4AF/releases/latest?platform=android',
      })
      expect(response.statusCode).toBe(200)
      const release = response.json().release
      expect(release.wgt).toMatchObject({
        versionCode: 116,
        fileName: '__UNI__99DA4AF__20261213120000.wgt',
        sha256: 'b'.repeat(64),
      })
      expect(release.wgt.downloadUrl).toContain('/__UNI__99DA4AF__20261213120000.wgt')

      const download = await built.app.inject({
        method: 'GET',
        url: '/cp/v1/apps/__UNI__99DA4AF/releases/android/__UNI__99DA4AF__20261213120000.wgt',
      })
      expect(download.statusCode).toBe(200)
      expect(download.headers['content-type']).toContain('application/octet-stream')
      expect(download.rawPayload.toString()).toBe('fake-wgt')
    } finally {
      await built.close()
    }
  })

  it('没有版本清单时返回 404', async () => {
    const built = await createReleaseApp(null)
    try {
      const response = await built.app.inject({
        method: 'GET',
        url: '/cp/v1/apps/__UNI__99DA4AF/releases/latest?platform=android',
      })
      expect(response.statusCode).toBe(404)
      expect(response.json().error.code).toBe('not_found')
    } finally {
      await built.close()
    }
  })
})
