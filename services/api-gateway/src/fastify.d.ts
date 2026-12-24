import type { User } from "@carebridge/shared-types";

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
    /** The `sessions.id` row id of the authenticated session. */
    sessionId?: string;
  }
}
