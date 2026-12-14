import WebSocket from 'ws'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { WorkbenchRelay, relayGatewayUrl } from '../src/relay.js'

const config = {
  ...loadConfig({
    CP_ACCESS_SECRET: 'test-secret-test-secret-test-secret',
    CP_RATE_LIMIT_MAX: '0',
    CP_PUBLIC_URL: 'http://127.0.0.1:8790',
  } as NodeJS.ProcessEnv),
  dataDir: '',
}

async function setup() {
  const built = await buildApp({ config })
  const register = await built.app.inject({
    method: 'POST',
    url: '/cp/v1/auth/register',
    payload: { username: 'relay-user', password: 'password-123', deviceLabel: 'test' },
  })
  expect(register.statusCode).toBe(201)
  const token = register.json().accessToken as string

  const { publicKey } = await generateKeyPair('ES256', { extractable: true })
  const secret = randomBytes(32).toString('base64url')
  const created = await built.app.inject({
    method: 'POST',
    url: '/cp/v1/workbenches',
    headers: { authorization: `Bearer ${token}` },
    payload: { name: 'TEST-PC', publicKey: await exportJWK(publicKey), secret },
  })
  expect(created.statusCode).toBe(201)
  const workbenchId = created.json().workbench.id as string
  return { built, workbenchId, secret }
}

describe('工作台中继', () => {
  it('只有入队的工作台能回传结果', async () => {
    const relay = new WorkbenchRelay()
    const pending = relay.enqueue('wb1', { method: 'GET', path: '/x', headers: {}, body: null }, 50)
    const request = (await relay.poll('wb1', 10))[0]!
    const forged = { id: request.id, status: 200, headers: {}, body: null }
    expect(relay.complete('wb2', forged)).toBe(false)
    expect(relay.complete('wb1', forged)).toBe(true)
    expect((await pending).status).toBe(200)
  })

  it('队列满时直接回 503 忙碌，不静默丢弃', async () => {
    const relay = new WorkbenchRelay()
    const request = { method: 'GET', path: '/x', headers: {}, body: null }
    const waiting = []
    for (let index = 0; index < 50; index += 1) waiting.push(relay.enqueue('wb1', request, 5))
    const overflow = await relay.enqueue('wb1', request, 5)
    expect(overflow.status).toBe(503)
    await Promise.all(waiting)
  })

  it('中继地址按工作台拼出控制面路径', () => {
    expect(relayGatewayUrl('http://cp.example:8790', 'wb_abc')).toBe(
      'http://cp.example:8790/cp/v1/gateway/wb_abc/remote-gateway',
    )
    expect(relayGatewayUrl('http://cp.example:8790/', 'wb_abc')).toBe(
      'http://cp.example:8790/cp/v1/gateway/wb_abc/remote-gateway',
    )
  })

  it('没有桌面端轮询时返回 503，而不是一直挂着', async () => {
    const { built, workbenchId } = await setup()
    try {
      const response = await built.app.inject({
        method: 'GET',
        url: `/cp/v1/gateway/${workbenchId}/remote-gateway/health`,
        headers: { authorization: 'Bearer device-token' },
      })
      expect(response.statusCode).toBe(503)
      expect(response.json().error.code).toBe('workbench_offline')
    } finally {
      await built.close()
    }
  })

  it('长轮询取到请求后，结果回传给手机请求', async () => {
    const { built, workbenchId, secret } = await setup()
    const headers = { 'x-workbench-id': workbenchId, 'x-workbench-secret': secret }
    try {
      const pollPromise = built.app.inject({
        method: 'POST',
        url: '/cp/v1/relay/poll',
        headers,
        payload: { waitMs: 5_000 },
      })
      await waitFor(() => built.app.relay.isOnline(workbenchId))

      const phonePromise = built.app.inject({
        method: 'GET',
        url: `/cp/v1/gateway/${workbenchId}/remote-gateway/health`,
        headers: { authorization: 'Bearer device-token' },
      })

      const polled = await pollPromise
      expect(polled.statusCode).toBe(200)
      const requests = polled.json().requests as Array<{
        id: string
        method: string
        path: string
        headers: Record<string, string>
      }>
      expect(requests).toHaveLength(1)
      expect(requests[0]!.method).toBe('GET')
      expect(requests[0]!.path).toBe('/remote-gateway/health')
      // 桌面端要拿手机的设备令牌去验，中继必须原样带过去
      expect(requests[0]!.headers.authorization).toBe('Bearer device-token')

      const image = Buffer.alloc(800 * 1024, 42).toString('base64')
      const body = Buffer.from(JSON.stringify({ ok: true, image })).toString('base64')
      const accepted = await built.app.inject({
        method: 'POST',
        url: '/cp/v1/relay/result',
        headers,
        payload: { id: requests[0]!.id, status: 200, headers: { 'content-type': 'application/json' }, body },
      })
      expect(accepted.statusCode).toBe(200)
      expect(accepted.json().accepted).toBe(true)

      const phone = await phonePromise
      expect(phone.statusCode).toBe(200)
      expect(phone.json()).toEqual({ ok: true, image })
    } finally {
      await built.close()
    }
  })

  it('轮询凭据不对时拒绝', async () => {
    const { built, workbenchId } = await setup()
    try {
      const response = await built.app.inject({
        method: 'POST',
        url: '/cp/v1/relay/poll',
        headers: { 'x-workbench-id': workbenchId, 'x-workbench-secret': 'wrong-secret' },
        payload: { waitMs: 10 },
      })
      expect(response.statusCode).toBe(401)
    } finally {
      await built.close()
    }
  })

  it('WebSocket 校验身份、先推送 SSE 分片、手机离开后取消且可降级', async () => {
    const { built, workbenchId, secret } = await setup()
    const { app } = built
    const url = await app.listen({ port: 0, host: '127.0.0.1' })
    const connect = (key: string) => new WebSocket(url.replace('http:', 'ws:') + '/cp/v1/relay/ws', {
      headers: { 'x-workbench-id': workbenchId, 'x-workbench-secret': key },
    })
    const path = `/cp/v1/gateway/${workbenchId}/remote-gateway/sessions/one/follow`
    try {
      const bad = connect('wrong')
      await expect(once(bad, 'open')).rejects.toThrow('401')
      const ws = connect(secret)
      await once(ws, 'open')
      const messages: Array<{ type: string; id: string; path?: string }> = []
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        messages.push(frame)
        if (frame.type === 'request') {
          if (frame.path.endsWith('/follow')) {
            ws.send(JSON.stringify({ type: 'head', id: frame.id, status: 200, sse: true }))
            ws.send(JSON.stringify({ type: 'data', id: frame.id, body: Buffer.from('data: first\n\n').toString('base64') }))
          } else {
            ws.send(JSON.stringify({ type: 'head', id: frame.id, status: 200, sse: false, contentType: 'image/png' }))
            ws.send(JSON.stringify({ type: 'data', id: frame.id, body: Buffer.from([0x89, 0x50]).toString('base64') }))
            ws.send(JSON.stringify({ type: 'end', id: frame.id }))
          }
        }
      })
      const response = await fetch(url + path, { signal: AbortSignal.timeout(3000) })
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(response.headers.get('x-accel-buffering')).toBe('no')
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
      expect(messages[0]?.path).toBe('/remote-gateway/sessions/one/follow')
      await reader.cancel()
      // 附件/下载必须保留网关给的内容类型，不能一律按 JSON 回。
      const file = await fetch(`${url}/cp/v1/gateway/${workbenchId}/remote-gateway/files/a.png`, {
        signal: AbortSignal.timeout(3000),
      })
      expect(file.headers.get('content-type')).toBe('image/png')
      expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50]))
      await waitFor(() => messages.some((m) => m.type === 'cancel' && m.id === messages[0]?.id))
      const replacement = connect(secret)
      await once(replacement, 'open')
      await waitFor(() => ws.readyState === WebSocket.CLOSED)
      expect(app.relay.isOnline(workbenchId)).toBe(true)
      replacement.terminate()
      await waitFor(() => !app.relay.isOnline(workbenchId))
      await app.relay.poll(workbenchId, 0)
      const fallback = await app.inject({ method: 'GET', url: path })
      expect(fallback.statusCode).toBe(503)
      expect(fallback.json().error.code).toBe('stream_unavailable')
    } finally {
      await built.close()
    }
  }, 12_000)

  it('中继中心在超时后给手机 504', async () => {
    const relay = new WorkbenchRelay()
    const started = Date.now()
    const response = await relay.enqueue('wb_test', { method: 'GET', path: '/x', headers: {}, body: null }, 50)
    expect(response.status).toBe(504)
    expect(Date.now() - started).toBeGreaterThanOrEqual(40)
  })
})

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}