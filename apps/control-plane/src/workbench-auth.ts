import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { workbenches } from './db/schema.js'
import { errors } from './errors.js'
import { sha256, constantTimeEqualHex } from './ids.js'

/** 校验 x-workbench-secret；心跳、配对、中继轮询共用同一套凭据。 */
export async function assertWorkbenchSecret(
  app: FastifyInstance,
  workbenchId: string,
  secret: string | undefined,
) {
  if (!secret) throw errors.unauthorized('缺少工作台凭据')
  const rows = await app.db.select().from(workbenches).where(eq(workbenches.id, workbenchId)).limit(1)
  const workbench = rows[0]
  if (!workbench || !constantTimeEqualHex(sha256(secret), workbench.secretHash)) {
    throw errors.unauthorized('工作台凭据无效')
  }
  return workbench
}