import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

/**
 * 控制面验签公钥。
 * 网关校验手机带来的 pairingGrant 时只需要公钥，不需要访问数据库；公钥随签名密钥一起落库，
 * 重启后不变，网关可以长期缓存（按 kid 失效）。
 */
export const jwksRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/jwks',
    {
      schema: {
        tags: ['auth'],
        summary: '控制面验签公钥（网关校验配对凭证用）',
        response: {
          200: z.object({
            keys: z.array(
              z.object({
                kty: z.string(),
                crv: z.string().optional(),
                x: z.string().optional(),
                kid: z.string(),
                use: z.string(),
                alg: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async () => ({
      keys: [
        {
          ...(app.signing.publicJwk as { kty: string; crv?: string; x?: string; y?: string }),
          kid: app.signing.kid,
          use: 'sig',
          alg: 'EdDSA',
        },
      ],
    }),
  )
}