import { SignJWT, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose'
import { eq } from 'drizzle-orm'
import type { Database } from './db/index.js'
import { settings } from './db/schema.js'
import { newId, sha256 } from './ids.js'

const SIGNING_KEY_SETTING = 'cp.signing-key'

type StoredKey = { privateJwk: JWK; publicJwk: JWK; kid: string }

export type SigningKeyPair = {
  kid: string
  publicJwk: JWK
  signPairingGrant: (claims: {
    issuer: string
    audience: string
    subject: string
    pairId: string
    devicePublicKey: string
    ttlSeconds: number
  }) => Promise<string>
}

async function readStoredKey(db: Database): Promise<StoredKey | null> {
  const rows = await db.select().from(settings).where(eq(settings.key, SIGNING_KEY_SETTING)).limit(1)
  return (rows[0]?.value as StoredKey | undefined) ?? null
}

/**
 * 控制面签名密钥只生成一次并落库，重启后不变：网关/手机缓存的公钥仍然有效。
 * 用 EdDSA（Ed25519），签名短、验签快，桌面端 Node 原生支持。
 */
export async function loadOrCreateSigningKey(db: Database): Promise<SigningKeyPair> {
  let stored = await readStoredKey(db)
  if (!stored) {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
    const privateJwk = await exportJWK(privateKey)
    const publicJwk = await exportJWK(publicKey)
    const kid = await crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(JSON.stringify(publicJwk)))
      .then((buf) => Buffer.from(buf).toString('base64url').slice(0, 16))
    // 并发首次启动时两个进程可能同时生成，onConflictDoNothing 保证只有一份生效
    await db.insert(settings).values({ key: SIGNING_KEY_SETTING, value: { privateJwk, publicJwk, kid } }).onConflictDoNothing()
    stored = await readStoredKey(db)
  }
  if (!stored) throw new Error('无法初始化控制面签名密钥')

  const privateKey = await importJWK(stored.privateJwk, 'EdDSA')
  return {
    kid: stored.kid,
    publicJwk: stored.publicJwk,
    signPairingGrant: async (claims) =>
      new SignJWT({
        pairId: claims.pairId,
        devicePublicKey: claims.devicePublicKey,
        kid: stored!.kid,
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT', kid: stored!.kid })
        .setSubject(claims.subject)
        .setIssuer(claims.issuer)
        .setAudience(claims.audience)
        .setJti(newId('grant'))
        .setIssuedAt()
        .setExpirationTime(`${claims.ttlSeconds}s`)
        .sign(privateKey),
  }
}

export function publicKeyThumbprint(publicJwk: JWK): string {
  return sha256(JSON.stringify(publicJwk))
}
