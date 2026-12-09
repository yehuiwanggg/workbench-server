import type { Database } from './db/index.js'
import { auditLogs } from './db/schema.js'
import { newId } from './ids.js'

/** 安全相关动作统一落审计：配对、登录失败、设备吊销都从这里写。 */
export async function writeAudit(
  db: Database,
  entry: {
    actorId?: string | null
    orgId?: string | null
    action: string
    targetType?: string
    targetId?: string
    meta?: unknown
  },
): Promise<void> {
  await db.insert(auditLogs).values({
    id: newId('aud'),
    actorId: entry.actorId ?? null,
    orgId: entry.orgId ?? null,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    meta: entry.meta ?? null,
  })
}
