import { z } from 'zod'

/**
 * 控制面所有错误接口的统一响应体。字段与 App 的 ApiErrorBody 一一对应，
 * OpenAPI 里作为错误响应组件被每个操作引用。
 */
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string().describe('稳定的机器可读错误码'),
    message: z.string().describe('可直接展示给用户的中文提示'),
    retryable: z.boolean().describe('调用方是否可以原样重试'),
    requestId: z.string().describe('服务端请求 id，便于排查'),
    details: z.unknown().optional().describe('字段级校验信息等附加数据'),
  }),
})