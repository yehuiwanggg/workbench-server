import { SignJWT, jwtVerify } from 'jose'
import { errors } from '../errors.js'

export type AccessClaims = {
  userId: string
  instanceRole: string
}

export async function signAccessToken(options: {
  userId: string
  instanceRole: string
  secret: string
  issuer: string
  ttlSeconds: number
}): Promise<{ token: string; expiresIn: number }> {
  const token = await new SignJWT({ role: options.instanceRole })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(options.userId)
    .setIssuer(options.issuer)
    .setAudience('control-plane')
    .setIssuedAt()
    .setExpirationTime(`${options.ttlSeconds}s`)
    .sign(new TextEncoder().encode(options.secret))
  return { token, expiresIn: options.ttlSeconds }
}

export async function verifyAccessToken(
  token: string,
  options: { secret: string; issuer: string },
): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(options.secret), {
      issuer: options.issuer,
      audience: 'control-plane',
      algorithms: ['HS256'],
    })
    if (typeof payload.sub !== 'string') throw new Error('missing sub')
    return { userId: payload.sub, instanceRole: String(payload.role ?? 'member') }
  } catch {
    throw errors.unauthorized('访问令牌无效或已过期')
  }
}
