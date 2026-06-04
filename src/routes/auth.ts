import { Hono } from "hono"
import { eq, and } from "drizzle-orm"
import { db } from "../db"
import { licenses, characters } from "../db/schema"

const app = new Hono()

// POST /auth/validate
// Usado pelo Desktop App no login: valida token + nome do personagem
app.post("/validate", async (c) => {
  const { token, characterName } = await c.req.json<{
    token: string
    characterName: string
  }>()

  if (!token || !characterName) {
    return c.json({ error: "token e characterName são obrigatórios." }, 400)
  }

  const license = await db.query.licenses.findFirst({
    where: and(eq(licenses.token, token), eq(licenses.active, true)),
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

  return c.json({ ok: true, characterName: character.nickname })
})

export default app
