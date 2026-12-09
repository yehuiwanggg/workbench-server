import { Algorithm, hash, verify } from '@node-rs/argon2'

/** OWASP 推荐的低成本基线；工作台控制面是单机部署，参数不宜过高拖慢登录。 */
const ARGON_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTIONS)
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password)
  } catch {
    // 哈希格式损坏时按验证失败处理，不把内部错误暴露给调用方
    return false
  }
}

export function assertPasswordPolicy(password: string, username: string): void {
  if (password.length < 8 || password.length > 128) {
    throw new Error('密码长度需在 8–128 个字符之间')
  }
  if (password.toLowerCase() === username.toLowerCase()) {
    throw new Error('密码不能与用户名相同')
  }
}
