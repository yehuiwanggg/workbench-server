/**
 * 真实 HTTP 冒烟：对已启动的控制面走完整链路（注册 → 工作台 → 心跳 → 配对 → 设备列表）。
 * 用法：pnpm -C apps/control-plane smoke
 */
import { generateKeyPair, exportJWK } from 'jose'
import { randomBytes } from 'node:crypto'

const base = process.env.CP_PUBLIC_URL ?? 'http://127.0.0.1:8790'
const suffix = Date.now().toString(36)

async function call<T>(method: string, path: string, options: { token?: string; secret?: string; body?: unknown } = {}) {
  const response = await fetch(`${base}/cp/v1/${path}`, {
    method,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.secret ? { 'x-workbench-secret': options.secret } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  const json = text ? JSON.parse(text) : null
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`)
  return json as T
}

async function ecKey() {
  const { publicKey } = await generateKeyPair('ES256', { extractable: true })
  return exportJWK(publicKey)
}

const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean }
console.log('1. health', health.ok)

const username = `smoke_${suffix}`
const registered = await call<{ accessToken: string; refreshToken: string; user: { id: string } }>('POST', 'auth/register', {
  body: { username, password: 'smoke-password-123', displayName: '冒烟账号', deviceLabel: 'smoke' },
})
console.log('2. register', username, registered.user.id)

const me = await call<{ user: { username: string; instanceRole: string } }>('GET', 'me', { token: registered.accessToken })
console.log('3. me', me.user.username, me.user.instanceRole)

const workbenchSecret = randomBytes(32).toString('base64url')
const workbench = await call<{ workbench: { id: string } }>('POST', 'workbenches', {
  token: registered.accessToken,
  body: { name: '冒烟主机', publicKey: await ecKey(), secret: workbenchSecret, version: 'smoke' },
})
console.log('4. workbench', workbench.workbench.id)

const heartbeat = await call<{ ok: boolean }>('POST', `workbenches/${workbench.workbench.id}/heartbeat`, {
  secret: workbenchSecret,
  body: { version: 'smoke-2' },
})
console.log('5. heartbeat', heartbeat.ok)

const pairing = await call<{ pairingId: string; code: string }>('POST', `workbenches/${workbench.workbench.id}/pairings`, {
  secret: workbenchSecret,
})
console.log('6. pairing', pairing.pairingId, pairing.code)

const confirmed = await call<{ pairingGrant: string; device: { id: string }; scopes: string[] }>('POST', 'pair/confirm', {
  token: registered.accessToken,
  body: { pairingId: pairing.pairingId, code: pairing.code, deviceName: '冒烟手机', devicePublicKey: await ecKey() },
})
console.log('7. confirm', confirmed.device.id, `scopes=${confirmed.scopes.length}`, `grantParts=${confirmed.pairingGrant.split('.').length}`)

const devices = await call<{ devices: Array<{ name: string; workbenches: unknown[] }> }>('GET', 'devices', {
  token: registered.accessToken,
})
console.log('8. devices', devices.devices.map((item) => `${item.name}(${item.workbenches.length})`).join(','))

const refreshed = await call<{ refreshToken: string }>('POST', 'auth/refresh', {
  body: { refreshToken: registered.refreshToken },
})
console.log('9. refresh rotated', refreshed.refreshToken !== registered.refreshToken)

await call('POST', 'auth/logout', { token: registered.accessToken, body: { refreshToken: refreshed.refreshToken } })
console.log('10. logout ok')
