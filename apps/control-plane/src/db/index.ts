import { readFileSync, mkdirSync } from 'node:fs'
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
  const sql = readFileSync(new URL('../../drizzle/0001_init.sql', import.meta.url), 'utf8')
  await handle.exec(sql)
}
