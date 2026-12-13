import { z } from 'zod'
import { errorResponseSchema } from './schemas.js'

type OpenApiDoc = Record<string, unknown> & {
  paths?: Record<string, Record<string, unknown>>
  components?: Record<string, unknown>
}

/**
 * 给导出的 OpenAPI 补上统一错误响应：
 * 路由只需要声明成功响应，错误结构在这里统一挂成 default 响应，
 * 避免每个接口重复写 400/401/404/429/500，也防止新接口漏文档。
 */
export function decorateOpenApi(input: unknown): OpenApiDoc {
  const spec = (input ?? {}) as OpenApiDoc
  const errorSchema = z.toJSONSchema(errorResponseSchema, { io: 'output' })
  const components = { ...(spec.components ?? {}) }
  components.schemas = { ...((components.schemas as Record<string, unknown> | undefined) ?? {}), ErrorResponse: errorSchema }
  spec.components = components

  const errorResponse = {
    description: '统一错误响应（code/message/retryable/requestId/details）',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
  }
  for (const path of Object.values(spec.paths ?? {})) {
    for (const operation of Object.values(path)) {
      if (!operation || typeof operation !== 'object') continue
      const responses = (operation as { responses?: Record<string, unknown> }).responses
      if (!responses) continue
      if (!responses.default) responses.default = errorResponse
    }
  }
  return spec
}