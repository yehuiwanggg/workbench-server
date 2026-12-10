import { readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import type { PgDatabase } from 'drizzle-orm/pg-core'
import pg from 'pg'
import * as schema from './schema.js'

/**
 * PGlite 与 node-postgres 共用同一套 Drizzle schema 和查询代码。
 * 本地开发默认 PGlite（真 Postgres SQL 语义、无需 Docker），生产用 DATABASE_URL 切到 Postgres。
 */
export type Database = PgDatabase<any, typeof schema>

export type DbHandle = {
  db: Database
  kind: 'pglite' | 'postgres'
  exec: (sql: string) => Promise<void>
  close: () => Promise<void>
}

export async function createDatabase(options: {
  databaseUrl?: string
  dataDir?: string
}): Promise<DbHandle> {
  if (options.databaseUrl) {
    const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 10 })
    const db = drizzlePg(pool, { schema })
    return {
      db: db as unknown as Database,
      kind: 'postgres',
      exec: async (sql) => {
        await pool.query(sql)
      },
      close: async () => {
        await pool.end()
      },
    }
  }

  if (options.dataDir) mkdirSync(options.dataDir, { recursive: true })
  const pglite = options.dataDir ? new PGlite(options.dataDir) : new PGlite()
  const db = drizzlePglite(pglite, { schema })
  return {
    db: db as unknown as Database,
    kind: 'pglite',
    exec: async (sql) => {
      await pglite.exec(sql)
    },
    close: async () => {
      await pglite.close()
    },
  }
}

export async function migrate(handle: DbHandle): Promise<void> {
  // 迁移文件按文件名顺序执行，每个文件自身必须可重复执行（IF NOT EXISTS / 幂等语句）：
  // 生产环境每次重启都会跑一遍，不能依赖“只跑一次”的状态。
  const dir = new URL('../../drizzle/', import.meta.url)
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  for (const name of files) {
    const sql = readFileSync(new URL(name, dir), 'utf8')
    await handle.exec(sql)
  }
}
