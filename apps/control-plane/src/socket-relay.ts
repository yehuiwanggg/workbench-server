import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { assertWorkbenchSecret } from './workbench-auth.js'
import type { RelayRequest } from './relay.js'

const frameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('head'),
    id: z.string(),
    status: z.number().int().min(200).max(599),
    sse: z.boolean(),
    /** 桌面端网关返回的真实内容类型；附件/下载不能一律按 JSON 回。 */
    contentType: z.string().max(200).optional(),
  }),
  z.object({ type: z.literal('data'), id: z.string(), body: z.string().max(90_000) }),
  z.object({ type: z.literal('end'), id: z.string() }),
  z.object({ type: z.literal('error'), id: z.string() }),
])
type Frame = z.infer<typeof frameSchema>
type Pending = { receive(frame: Frame): void; fail(status: number): void }

/** 只放行标准 mime 类型，桌面端被攻破也不能往手机响应里塞任意头。 */
function safeContentType(value: string | undefined): string {
  return value && /^[\w.+-]+\/[\w.+-]+(?:\s*;[^,\r\n]*)?$/.test(value) ? value : 'application/json; charset=utf-8'
}

// 每个连接拥有独立的请求表。换连接时只关闭旧请求，绝不重放已发送的写操作。
export class RelayPeer {
  private readonly pending = new Map<string, Pending>()
  private alive = true

  constructor(private readonly socket: WebSocket, readonly secretHash: string) {
    socket.on('pong', () => { this.alive = true })
    socket.on('error', () => this.close())
    socket.on('message', (data) => {
      try {
        const frame = frameSchema.parse(JSON.parse(data.toString()))
        this.pending.get(frame.id)?.receive(frame)
      } catch {
        this.close()
      }
    })
  }

  ping(): void {
    if (!this.alive) return this.close()
    this.alive = false
    this.socket.ping()
  }

  close(): void {
    this.socket.terminate()
    for (const request of this.pending.values()) request.fail(502)
  }

  forward(request: Omit<RelayRequest, 'id'>, reply: FastifyReply): void {
    const socket = this.socket
    if (this.pending.size >= 32 || socket.bufferedAmount > 2 * 1024 * 1024 || socket.readyState !== WebSocket.OPEN) {
      reply.code(503).send({ error: { code: 'relay_busy', message: '工作台连接繁忙，请稍后重试' } })
      return
    }
    const id = randomUUID()
    const res = reply.raw
    if (res.destroyed) {
      reply.hijack()
      return
    }
    const follow = request.method === 'GET' && /^\/remote-gateway\/sessions\/[^/?]+\/follow(?:\?|$)/.test(request.path)
    for (const [key, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) res.setHeader(key, value)
    }
    reply.hijack()
    const send = (type: 'cancel' | 'resume') => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, id }))
    }
    const finish = (cancel: boolean) => {
      if (!this.pending.delete(id)) return false
      clearTimeout(timer)
      res.off('close', disconnected)
      if (cancel) send('cancel')
      return true
    }
    const disconnected = () => { finish(true) }
    const fail = (status: number) => {
      if (!finish(true) || res.destroyed) return
      if (res.headersSent) return void res.destroy()
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'relay_interrupted', message: '工作台中继连接中断或超时' } }))
    }
    const timer = setTimeout(() => fail(504), 45_000)
    res.once('close', disconnected)
    let paused = false
    this.pending.set(id, {
      fail,
      receive(frame) {
        if (frame.type === 'error') return fail(502)
        if (frame.type === 'head') {
          if (res.headersSent || (frame.sse && !follow)) return fail(502)
          res.writeHead(frame.status, {
            'content-type': frame.sse ? 'text/event-stream; charset=utf-8' : safeContentType(frame.contentType),
            'cache-control': 'no-store, no-transform',
            'x-accel-buffering': 'no',
          })
          return
        }
        if (!res.headersSent) return fail(502)
        if (frame.type === 'end') {
          finish(false)
          res.end()
          return
        }
        timer.refresh()
        // 每段最多 64 KiB，手机读不及时就暂停对应请求，超限仅断开该请求。
        if (res.writableLength > 2 * 1024 * 1024) return fail(502)
        const writable = res.write(Buffer.from(frame.body, 'base64'))
        if (!writable && !paused) {
          paused = true
          socket.send(JSON.stringify({ type: 'pause', id }))
          res.once('drain', () => {
            paused = false
            if (!res.writableEnded) send('resume')
          })
        }
      },
    })
    socket.send(JSON.stringify({ ...request, type: 'request', id }), (err) => { if (err) fail(502) })
  }
}

export class SocketRelay {
  readonly peers = new Map<string, RelayPeer>()

  disconnect(id: string): void {
    const peer = this.peers.get(id)
    this.peers.delete(id)
    peer?.close()
  }

  attach(app: FastifyInstance): void {
    const server = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false })
    let closing = false
    const heartbeat = setInterval(() => {
      for (const peer of this.peers.values()) peer.ping()
    }, 15_000)
    heartbeat.unref()
    app.server.on('upgrade', (req, socket, head) => {
      const id = req.headers['x-workbench-id']
      const secret = req.headers['x-workbench-secret']
      const destroy = () => socket.destroy()
      socket.on('error', destroy)
      if (closing || req.url !== '/cp/v1/relay/ws' || typeof id !== 'string' || typeof secret !== 'string') {
        socket.destroy()
        return
      }
      const timeout = setTimeout(destroy, 5000)
      void assertWorkbenchSecret(app, id, secret).then((row) => {
        if (closing || socket.destroyed) return destroy()
        server.handleUpgrade(req, socket, head, (ws) => {
          socket.off('error', destroy)
          this.disconnect(id)
          const peer = new RelayPeer(ws, row.secretHash)
          this.peers.set(id, peer)
          ws.once('close', () => {
            if (this.peers.get(id) === peer) this.peers.delete(id)
            peer.close()
          })
        })
      }).catch(() => {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      }).finally(() => clearTimeout(timeout))
    })
    app.addHook('preClose', async () => {
      closing = true
      clearInterval(heartbeat)
      for (const id of this.peers.keys()) this.disconnect(id)
      server.close()
    })
  }
}
