import { createMiddleware } from "hono/factory"
import { eq, and } from "drizzle-orm"
import { db } from "../db"
import { licenses, characters } from "../db/schema"
import type { Character, License } from "../db/schema"

export type AuthContext = {
  license:   License
  character: Character
  isSysAdmin: boolean
}

declare module "hono" {
  interface ContextVariableMap {
    auth: AuthContext
  }
}

export const authMiddleware = createMiddleware(async (c, next) => {
  const authHeader   = c.req.header("Authorization")
  const characterName = c.req.header("X-Character")

  if (!authHeader?.startsWith("Bearer ") || !characterName) {
    return c.json({ error: "Não autorizado." }, 401)
  }

  const token = authHeader.slice(7)

  const license = await db.query.licenses.findFirst({
    where: and(
      eq(licenses.token, token),
      eq(licenses.active, true),
    ),
  })

  if (!license) {
    return c.json({ error: "Licença inválida ou inativa." }, 401)
  }

  if (license.expiresAt && license.expiresAt < new Date()) {
    return c.json({ error: "Licença expirada." }, 401)
  }

  const character = await db.query.characters.findFirst({
    where: and(
      eq(characters.licenseId, license.id),
      eq(characters.nickname, characterName),
      eq(characters.active, true),
    ),
  })

  if (!character) {
    return c.json({ error: "Personagem não encontrado nesta licença." }, 403)
  }

  c.set("auth", { license, character, isSysAdmin: license.isSysAdmin })
  await next()
})
