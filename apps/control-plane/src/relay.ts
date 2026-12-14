import { SocketRelay } from './socket-relay.js'
import { randomUUID } from 'node:crypto'

/**
 * 工作台中继。
 *
 * 桌面端主动建立 WebSocket，连接不可用时用下方队列承接 HTTP 长轮询。
 * 这套设计不需要用户开端口、配隧道或安装任何额外工具。
 */

export interface RelayRequest {
  id: string
  method: string
  /** 网关上的完整路径，例如 /remote-gateway/sessions。 */
  path: string
  headers: Record<string, string>
  /** base64；GET 为 null。 */
  body: string | null
}

export interface RelayResponse {
  id: string
  status: number
  headers: Record<string, string>
  body: string | null
}

export class RelayTimeoutError extends Error {
  constructor() {
    super('工作台响应超时')
    this.name = 'RelayTimeoutError'
  }
}

interface Waiter {
  resolve: (requests: RelayRequest[]) => void
  timer: NodeJS.Timeout
}

interface PendingRequest {
  workbenchId: string
  resolve: (response: RelayResponse) => void
  timer: NodeJS.Timeout
}

/** 队列满时立即回 503，避免被丢弃的请求让手机白等满超时。 */
function busyResponse(id: string): RelayResponse {
  const body = JSON.stringify({
    error: { code: 'workbench_busy', message: '工作台排队已满，请稍后重试', retryable: true },
  })
  return {
    id,
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.from(body, 'utf8').toString('base64'),
  }
}

const MAX_QUEUED_PER_WORKBENCH = 50
const ONLINE_WINDOW_MS = 45_000

export class WorkbenchRelay {
  readonly sockets = new SocketRelay()
  private readonly queues = new Map<string, RelayRequest[]>()
  private readonly waiters = new Map<string, Waiter[]>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly lastPollAt = new Map<string, number>()

  /** WebSocket 活跃或 45 秒内有长轮询。 */
  isOnline(workbenchId: string): boolean {
    if (this.sockets.peers.has(workbenchId)) return true
    const last = this.lastPollAt.get(workbenchId) ?? 0
    return Date.now() - last < ONLINE_WINDOW_MS
  }

  /** 手机请求入队，挂起到桌面端执行完回传结果。 */
  enqueue(workbenchId: string, request: Omit<RelayRequest, 'id'>, timeoutMs = 30_000): Promise<RelayResponse> {
    const id = randomUUID()
    return new Promise<RelayResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const queue = this.queues.get(workbenchId)
        if (queue) {
          const index = queue.findIndex((item) => item.id === id)
          if (index >= 0) queue.splice(index, 1)
          if (!queue.length) this.queues.delete(workbenchId)
        }
        resolveTimeout(resolve)
      }, timeoutMs)
      this.pending.set(id, { workbenchId, resolve, timer })

      const full: RelayRequest = { ...request, id }
      const waiter = this.takeWaiter(workbenchId)
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.resolve([full])
        return
      }
      const queue = this.queues.get(workbenchId) ?? []
      // 队列无限增长会把内存吃满；满了直接回忙碌，不静默丢弃让手机干等。
      if (queue.length >= MAX_QUEUED_PER_WORKBENCH) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(busyResponse(id))
        return
      }
      queue.push(full)
      this.queues.set(workbenchId, queue)
    })
  }

  /** 桌面端长轮询：有请求立即返回，没有就挂起到 waitMs 或新请求到达。 */
  poll(workbenchId: string, waitMs: number, signal?: AbortSignal): Promise<RelayRequest[]> {
    this.lastPollAt.set(workbenchId, Date.now())

    const queue = this.queues.get(workbenchId) ?? []
    const queued = queue.splice(0, 4)
    if (queue.length === 0) this.queues.delete(workbenchId)
    if (queued.length > 0) return Promise.resolve(queued)

    return new Promise<RelayRequest[]>((resolve) => {
      const cancel = () => {
        this.removeWaiter(workbenchId, waiter)
        waiter.resolve([])
      }
      const waiter: Waiter = {
        resolve: (requests) => {
          signal?.removeEventListener('abort', cancel)
          clearTimeout(waiter.timer)
          resolve(requests)
        },
        timer: setTimeout(cancel, waitMs),
      }
      signal?.addEventListener('abort', cancel, { once: true })
      const list = this.waiters.get(workbenchId) ?? []
      list.push(waiter)
      this.waiters.set(workbenchId, list)
    })
  }

  /** 桌面端回传执行结果；找不到对应请求说明已超时，直接丢弃。 */
  complete(workbenchId: string, response: RelayResponse): boolean {
    const pending = this.pending.get(response.id)
    // 只有最初入队的那台工作台能回传结果，防止跨工作台响应注入。
    if (!pending || pending.workbenchId !== workbenchId) return false
    clearTimeout(pending.timer)
    this.pending.delete(response.id)
    pending.resolve(response)
    return true
  }

  private takeWaiter(workbenchId: string): Waiter | undefined {
    const list = this.waiters.get(workbenchId)
    if (!list || list.length === 0) return undefined
    const waiter = list.shift()
    if (list.length === 0) this.waiters.delete(workbenchId)
    return waiter
  }

  private removeWaiter(workbenchId: string, waiter: Waiter): void {
    const list = this.waiters.get(workbenchId)
    if (!list) return
    const index = list.indexOf(waiter)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) this.waiters.delete(workbenchId)
  }
}

function resolveTimeout(resolve: (response: RelayResponse) => void): void {
  // 超时用 504 体现，错误体和路由层保持一致，便于手机端按 code 提示。
  resolve({
    id: '',
    status: 504,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(
      JSON.stringify({ error: { code: 'workbench_timeout', message: '工作台响应超时', retryable: true } }),
    ).toString('base64'),
  })
}

/** 手机访问这台工作台的中继地址。 */
export function relayGatewayUrl(publicUrl: string, workbenchId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/cp/v1/gateway/${encodeURIComponent(workbenchId)}/remote-gateway`
}