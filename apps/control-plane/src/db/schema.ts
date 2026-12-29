import {
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core'

/**
 * 账号属于当前控制面实例。用户名统一小写，避免大小写导致重复账号。
 * 首个注册账号写 instance_role=admin，之后默认 member。
 */
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    email: text('email'),
    phone: text('phone'),
    instanceRole: text('instance_role').notNull().default('member'),
    status: text('status').notNull().default('active'),
    failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('users_username_uq').on(table.username),
    uniqueIndex('users_email_uq').on(table.email),
    uniqueIndex('users_phone_uq').on(table.phone),
  ],
)

/** 个人空间也落 orgs，保证 P2 团队/公司不需要换 owner 模型。 */
export const orgs = pgTable('orgs', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  name: text('name').notNull(),
  parentId: text('parent_id'),
  ownerId: text('owner_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const memberships = pgTable(
  'memberships',
  {
    userId: text('user_id').notNull(),
    orgId: text('org_id').notNull(),
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.orgId] })],
)

export const workbenches = pgTable(
  'workbenches',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    publicKey: text('public_key').notNull(),
    installationId: text('installation_id'),
    secretHash: text('secret_hash').notNull(),
    version: text('version'),
    // 手机配对后直连这个地址的网关；工作台注册/心跳时上报，用户不再手填。
    gatewayUrl: text('gateway_url'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('workbenches_user_idx').on(table.userId),
    uniqueIndex('workbenches_user_installation_uq').on(table.userId, table.installationId),
  ],
)

export const devices = pgTable(
  'devices',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    publicKey: text('public_key').notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('devices_user_idx').on(table.userId)],
)

export const grants = pgTable(
  'grants',
  {
    id: text('id').primaryKey(),
    deviceId: text('device_id').notNull(),
    workbenchId: text('workbench_id').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    index('grants_workbench_idx').on(table.workbenchId),
    uniqueIndex('grants_device_workbench_uq').on(table.deviceId, table.workbenchId),
  ],
)

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    deviceLabel: text('device_label'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('refresh_tokens_hash_uq').on(table.tokenHash),
    index('refresh_tokens_user_idx').on(table.userId),
  ],
)

/**
 * 配对码只存哈希，且和 pairId 一起参与哈希：同一个 6 位码在不同配对会话之间不可复用。
 * attempts/locked_until 实现“连续错 5 次锁 5 分钟”。
 */
export const pairings = pgTable(
  'pairings',
  {
    id: text('id').primaryKey(),
    workbenchId: text('workbench_id').notNull(),
    userId: text('user_id').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    status: text('status').notNull().default('pending'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    deviceId: text('device_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  },
  (table) => [index('pairings_workbench_idx').on(table.workbenchId)],
)

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id'),
    orgId: text('org_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    meta: jsonb('meta'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_logs_created_idx').on(table.createdAt)],
)

export const projects = pgTable('projects', {
  id: text('id').primaryKey(),
  ownerOrgId: text('owner_org_id').notNull(),
  name: text('name').notNull(),
  gitUrl: text('git_url').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  visibility: text('visibility').notNull().default('private'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
})

export const projectShares = pgTable(
  'project_shares',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    granteeType: text('grantee_type').notNull(),
    granteeId: text('grantee_id').notNull(),
    role: text('role').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('project_shares_unique_idx').on(table.projectId, table.granteeType, table.granteeId),
  ],
)

export type UserRow = typeof users.$inferSelect
export type WorkbenchRow = typeof workbenches.$inferSelect
export type DeviceRow = typeof devices.$inferSelect

/**
 * 任务快照：桌面端按会话上报的当前任务状态，按工作台 + 任务 id 唯一。
 * 服务端只保存必要摘要和证据字段，不保存会话正文、代码或命令输出。
 */
export const tasks = pgTable(
  'tasks',
  {
    workbenchId: text('workbench_id').notNull(),
    taskId: text('task_id').notNull(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull().default(''),
    project: text('project').notNull().default(''),
    title: text('title').notNull().default(''),
    state: text('state').notNull(),
    summary: text('summary').notNull().default(''),
    evidence: jsonb('evidence').$type<Record<string, unknown>>(),
    lastEventId: text('last_event_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workbenchId, table.taskId] }),
    index('tasks_user_idx').on(table.userId),
    index('tasks_user_updated_idx').on(table.userId, table.updatedAt),
  ],
)

/**
 * 任务事件流：seq 是服务端全局递增游标，手机按游标补齐并去重；
 * eventId 由桌面端生成，(workbenchId, eventId) 唯一，重试不会重复写入。
 */
export const taskEvents = pgTable(
  'task_events',
  {
    seq: serial('seq').primaryKey(),
    workbenchId: text('workbench_id').notNull(),
    userId: text('user_id').notNull(),
    eventId: text('event_id').notNull(),
    taskId: text('task_id').notNull(),
    sessionId: text('session_id').notNull().default(''),
    project: text('project').notNull().default(''),
    type: text('type').notNull().default('state'),
    state: text('state').notNull(),
    title: text('title').notNull().default(''),
    summary: text('summary').notNull().default(''),
    data: jsonb('data').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_events_workbench_event_uq').on(table.workbenchId, table.eventId),
    index('task_events_user_seq_idx').on(table.userId, table.seq),
    index('task_events_workbench_idx').on(table.workbenchId),
  ],
)

/** UniPush 等推送通道的客户端标识：同一 clientId 只归属最近登录的账号。 */
export const pushDevices = pgTable(
  'push_devices',
  {
    clientId: text('client_id').primaryKey(),
    userId: text('user_id').notNull(),
    platform: text('platform').notNull().default('android'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('push_devices_user_idx').on(table.userId)],
)

/** 团队工作项：挂在团队项目下的任务/需求，可分配给组织成员并走提交/评审。 */
export const workItems = pgTable(
  'work_items',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    ownerOrgId: text('owner_org_id').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('todo'),
    assigneeUserId: text('assignee_user_id'),
    createdBy: text('created_by').notNull(),
    reviewNote: text('review_note').notNull().default(''),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (table) => [
    index('work_items_project_idx').on(table.projectId),
    index('work_items_assignee_idx').on(table.assigneeUserId),
  ],
)

/**
 * 离线任务队列：电脑离线时手机把要发给某个会话的提示词排到控制面，
 * 工作台上线后领取执行一次（requestId = 任务 id，供 DSH 幂等去重）。
 */
export const queuedTasks = pgTable(
  'queued_tasks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    workbenchId: text('workbench_id').notNull(),
    sessionId: text('session_id').notNull(),
    prompt: text('prompt').notNull(),
    title: text('title').notNull().default(''),
    status: text('status').notNull().default('queued'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    dispatchStartedAt: timestamp('dispatch_started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    error: text('error').notNull().default(''),
  },
  (table) => [
    index('queued_tasks_workbench_status_idx').on(table.workbenchId, table.status),
    index('queued_tasks_user_idx').on(table.userId),
  ],
)

/** 工作项评论：团队成员围绕一个工作项的讨论。 */
export const workItemComments = pgTable(
  'work_item_comments',
  {
    id: text('id').primaryKey(),
    workItemId: text('work_item_id').notNull(),
    authorId: text('author_id').notNull(),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('work_item_comments_item_idx').on(table.workItemId)],
)
