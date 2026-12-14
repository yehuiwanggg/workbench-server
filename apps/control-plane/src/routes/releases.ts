import { createReadStream } from 'node:fs'
import { stat, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { errors } from '../errors.js'

const appIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, 'appId 不合法')
const platformSchema = z.enum(['android', 'ios'])

const wgtSchema = z.object({
  /** 资源包自身的版本；仅当高于手机 APK 的 versionCode 时才应用。 */
  versionCode: z.number().int().positive(),
  versionName: z.string().trim().min(1).max(32).optional(),
  fileName: z.string().trim().regex(/^[A-Za-z0-9._-]+\.wgt$/i, '资源包文件名不合法'),
  fileSize: z.number().int().positive().optional(),
  // 旧版本清单可能没有哈希；有值时客户端强制校验，缺值时客户端拒绝安装。
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  changelog: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  publishedAt: z.string().datetime().optional(),
})

const latestManifestSchema = z.object({
  versionCode: z.number().int().positive(),
  versionName: z.string().trim().min(1).max(32),
  fileName: z.string().trim().regex(/^[A-Za-z0-9._-]+\.(apk|ipa)$/i, '文件名不合法'),
  fileSize: z.number().int().positive().optional(),
  /** 64 位十六进制；客户端安装前强制校验，旧清单可缺失但客户端会拒绝更新。 */
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  /** 低于这个 versionCode 的客户端必须强制更新。 */
  minSupportedVersionCode: z.number().int().positive().optional(),
  changelog: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  force: z.boolean().default(false),
  publishedAt: z.string().datetime().optional(),
  /** 可选的热更新资源包：只改 JS/CSS 时不必重新出 APK。 */
  wgt: wgtSchema.optional(),
})

type LatestManifest = z.infer<typeof latestManifestSchema>

async function readLatestManifest(
  releaseDir: string,
  appId: string,
  platform: 'android' | 'ios',
): Promise<LatestManifest | null> {
  const file = path.join(releaseDir, appId, platform, 'latest.json')
  try {
    const raw = await readFile(file, 'utf8')
    return latestManifestSchema.parse(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw errors.internal('版本清单读取失败')
  }
}

function downloadPath(appId: string, platform: string, fileName: string): string {
  return `/cp/v1/apps/${encodeURIComponent(appId)}/releases/${platform}/${encodeURIComponent(fileName)}`
}

export const releaseRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/apps/:appId/releases/latest',
    {
      schema: {
        tags: ['releases'],
        summary: '查询 App 最新版本（无需登录）',
        params: z.object({ appId: appIdSchema }),
        querystring: z.object({ platform: platformSchema.default('android') }),
        response: {
          200: z.object({
            release: z.object({
              appId: z.string(),
              platform: platformSchema,
              versionCode: z.number().int(),
              versionName: z.string(),
              minSupportedVersionCode: z.number().int().nullable(),
              fileName: z.string(),
              fileSize: z.number().int().nullable(),
              sha256: z.string().nullable(),
              changelog: z.array(z.string()),
              force: z.boolean(),
              publishedAt: z.string().nullable(),
              downloadUrl: z.string(),
              wgt: z
                .object({
                  versionCode: z.number().int(),
                  versionName: z.string().nullable(),
                  fileName: z.string(),
                  fileSize: z.number().int().nullable(),
                  sha256: z.string().nullable(),
                  changelog: z.array(z.string()),
                  publishedAt: z.string().nullable(),
                  downloadUrl: z.string(),
                })
                .nullable(),
            }),
          }),
        },
      },
    },
    async (request) => {
      const { appId } = request.params
      const { platform } = request.query
      const manifest = await readLatestManifest(app.appConfig.releaseDir, appId, platform)
      if (!manifest) throw errors.notFound('暂无可用版本')

      const filePath = path.join(app.appConfig.releaseDir, appId, platform, manifest.fileName)
      let fileSize = manifest.fileSize ?? null
      let publishedAt = manifest.publishedAt ?? null
      try {
        const info = await stat(filePath)
        fileSize ??= info.size
        publishedAt ??= info.mtime.toISOString()
      } catch {
        // 清单存在但安装包丢了，返回明确错误，避免客户端拿到一个 404 下载地址。
        throw errors.internal('安装包文件不存在')
      }

      const base = app.appConfig.publicUrl.replace(/\/+$/, '')
      let wgt = null
      if (manifest.wgt) {
        const wgtPath = path.join(app.appConfig.releaseDir, appId, platform, manifest.wgt.fileName)
        try {
          const info = await stat(wgtPath)
          wgt = {
            versionCode: manifest.wgt.versionCode,
            versionName: manifest.wgt.versionName ?? null,
            fileName: manifest.wgt.fileName,
            fileSize: manifest.wgt.fileSize ?? info.size,
            sha256: manifest.wgt.sha256 ?? null,
            changelog: manifest.wgt.changelog,
            publishedAt: manifest.wgt.publishedAt ?? info.mtime.toISOString(),
            downloadUrl: `${base}${downloadPath(appId, platform, manifest.wgt.fileName)}`,
          }
        } catch {
          // 清单登记了资源包但文件丢了：忽略 wgt，APK 更新仍然可用。
          wgt = null
        }
      }
      return {
        release: {
          appId,
          platform,
          versionCode: manifest.versionCode,
          versionName: manifest.versionName,
          minSupportedVersionCode: manifest.minSupportedVersionCode ?? null,
          fileName: manifest.fileName,
          fileSize,
          sha256: manifest.sha256 ?? null,
          changelog: manifest.changelog,
          force: manifest.force,
          publishedAt,
          downloadUrl: `${base}${downloadPath(appId, platform, manifest.fileName)}`,
          wgt,
        },
      }
    },
  )

  app.get(
    '/apps/:appId/releases/:platform/:fileName',
    {
      schema: {
        tags: ['releases'],
        summary: '下载 App 安装包',
        params: z.object({
          appId: appIdSchema,
          platform: platformSchema,
          fileName: z.string().regex(/^[A-Za-z0-9._-]+\.(apk|ipa|wgt)$/i, '文件名不合法'),
        }),
      },
    },
    async (request, reply) => {
      const { appId, platform, fileName } = request.params
      const manifest = await readLatestManifest(app.appConfig.releaseDir, appId, platform)
      // 只允许下载清单登记的当前 APK/资源包，避免任意路径下载。
      const allowed = manifest !== null && (manifest.fileName === fileName || manifest.wgt?.fileName === fileName)
      if (!allowed) throw errors.notFound('安装包不存在')

      const filePath = path.join(app.appConfig.releaseDir, appId, platform, fileName)
      let info
      try {
        info = await stat(filePath)
      } catch {
        throw errors.notFound('安装包不存在')
      }

      reply
        .header(
          'content-type',
          platform === 'android' && fileName.toLowerCase().endsWith('.apk')
            ? 'application/vnd.android.package-archive'
            : 'application/octet-stream',
        )
        .header('content-length', String(info.size))
        .header('content-disposition', `attachment; filename="${fileName}"`)
        .header('cache-control', 'public, max-age=31536000, immutable')
      return reply.send(createReadStream(filePath))
    },
  )
}
