import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

const SECRET = 'test-secret-test-secret-test-secret'

describe('loadConfig 启动期校验', () => {
  it('缺少 CP_ACCESS_SECRET 且未显式允许开发密钥时拒绝启动', () => {
    expect(() => loadConfig({} as NodeJS.ProcessEnv)).toThrow(/CP_ACCESS_SECRET/)
  })

  it('显式 CP_ALLOW_DEV_SECRET=1 时才允许开发兜底密钥', () => {
    const config = loadConfig({ CP_ALLOW_DEV_SECRET: '1' } as NodeJS.ProcessEnv)
    expect(config.accessSecret).toBe('dev-only-access-secret-change-me')
  })

  it('生产环境缺少 DATABASE_URL 时拒绝启动', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', CP_ACCESS_SECRET: SECRET } as NodeJS.ProcessEnv),
    ).toThrow(/DATABASE_URL/)
  })

  it('生产单机 PGlite 部署需显式 CP_ALLOW_PGLITE=1', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        CP_ACCESS_SECRET: SECRET,
        CP_ALLOW_PGLITE: '1',
        CP_DATA_DIR: '/data/pglite',
      } as NodeJS.ProcessEnv),
    ).not.toThrow()
  })

  it('数值环境变量非法时在启动期报错', () => {
    expect(() =>
      loadConfig({ CP_ACCESS_SECRET: SECRET, CP_ACCESS_TTL: 'abc' } as NodeJS.ProcessEnv),
    ).toThrow(/CP_ACCESS_TTL/)
    expect(() =>
      loadConfig({ CP_ACCESS_SECRET: SECRET, CP_PAIRING_CODE_TTL: '-1' } as NodeJS.ProcessEnv),
    ).toThrow(/CP_PAIRING_CODE_TTL/)
  })
})