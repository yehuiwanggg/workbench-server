export class ApiError extends Error {
  readonly code: string
  readonly statusCode: number
  readonly retryable: boolean
  readonly details?: unknown

  constructor(
    code: string,
    statusCode: number,
    message: string,
    options: { retryable?: boolean; details?: unknown } = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.statusCode = statusCode
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export const errors = {
  invalidRequest: (message = '请求参数不合法', details?: unknown) =>
    new ApiError('invalid_request', 400, message, { details }),
  unauthorized: (message = '登录已失效，请重新登录') =>
    new ApiError('unauthorized', 401, message),
  forbidden: (message = '没有权限执行这个操作') =>
    new ApiError('forbidden', 403, message),
  notFound: (message = '请求的资源不存在') => new ApiError('not_found', 404, message),
  conflict: (code: string, message: string) => new ApiError(code, 409, message),
  tooMany: (code: string, message: string, retryable = true) =>
    new ApiError(code, 429, message, { retryable }),
  internal: (message = '服务内部错误') =>
    new ApiError('internal', 500, message, { retryable: true }),
}
