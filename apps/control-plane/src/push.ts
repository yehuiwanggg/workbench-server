export interface PushMessage {
  title: string
  body: string
  data: Record<string, string>
  clientIds: string[]
}

export interface PushResult {
  sent: number
  error?: string
}

/**
 * 系统推送分发：把消息 POST 给部署时配置的推送网关（UniPush 云函数或自建代理）。
 * 控制面不直接持有厂商密钥，未配置 CP_PUSH_ENDPOINT 时静默跳过；失败不影响任务事件落库。
 */
export class PushDispatcher {
  private readonly endpoint: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch

  constructor(options: { endpoint: string; token: string; fetchImpl?: typeof fetch }) {
    this.endpoint = (options.endpoint ?? '').trim()
    this.token = (options.token ?? '').trim()
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  get configured(): boolean {
    return this.endpoint !== ''
  }

  async send(message: PushMessage): Promise<PushResult> {
    if (!this.configured || message.clientIds.length === 0) return { sent: 0 }
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token !== '' ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) return { sent: 0, error: `push gateway HTTP ${response.status}` }
      return { sent: message.clientIds.length }
    } catch (error) {
      return { sent: 0, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
