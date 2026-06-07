import { createMiddleware } from "hono/factory"
import { eq, and } from "drizzle-orm"
import { db } from "../db"
import { licenses } from "../db/schema"
import type { License } from "../db/schema"

export type AuthContext = {
  license:    License
  instanceId: string
  isSysAdmin: boolean
}

declare module "hono" {
  interface ContextVariableMap {
    auth: AuthContext
  }
}

export const authMiddleware = createMiddleware(async (c, next) => {
  const authHeader = c.req.header("Authorization")
  const instanceId = c.req.header("X-Instance-ID")

  if (!authHeader?.startsWith("Bearer ") || !instanceId || instanceId.length > 100) {
    return c.json({ error: "Não autorizado." }, 401)
  }

  const token = authHeader.slice(7)

  const license = await db.query.licenses.findFirst({
    where: and(eq(licenses.token, token), eq(licenses.active, true)),
  })

  if (!license) {
    return c.json({ error: "Licença inválida ou inativa." }, 401)
  }

  if (license.expiresAt && license.expiresAt < new Date()) {
    return c.json({ error: "Licença expirada." }, 401)
  }

  c.set("auth", { license, instanceId, isSysAdmin: license.isSysAdmin })
  await next()
})
