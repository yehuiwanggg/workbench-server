import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from './db/index.js'
import type { AppConfig } from './config.js'
import type { SigningKeyPair } from './signing.js'
import type { WorkbenchRelay } from './relay.js'
import type { PushDispatcher } from './push.js'

declare module 'fastify' {
  interface FastifyInstance {
    db: Database
    appConfig: AppConfig
    signing: SigningKeyPair
    relay: WorkbenchRelay
    push: PushDispatcher
    requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  }
  interface FastifyRequest {
    /** requireAuth 通过后填入；公开路由为 null。 */
    auth: { userId: string; instanceRole: string } | null
  }
}

export {}
