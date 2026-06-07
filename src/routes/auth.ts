import { Hono }   from "hono"
import { eq, and } from "drizzle-orm"
import bcrypt      from "bcrypt"
import { db }      from "../db"
import { licenses } from "../db/schema"
import { sendLicenseEmail } from "./admin"

const app = new Hono()

// POST /auth/validate — login com token + senha
app.post("/validate", async (c) => {
  const { token, password } = await c.req.json<{ token: string; password: string }>()

  if (!token?.trim() || !password?.trim()) {
    return c.json({ error: "Token e senha são obrigatórios." }, 400)
  }

  const license = await db.query.licenses.findFirst({
    where: and(eq(licenses.token, token), eq(licenses.active, true)),
  })

  if (!license) {
    return c.json({ error: "Token de licença inválido ou inativo." }, 401)
  }

  if (license.expiresAt && license.expiresAt < new Date()) {
    return c.json({ error: "Sua licença expirou. Entre em contato com o suporte." }, 401)
  }

  if (!license.passwordHash) {
    return c.json({ error: "Senha não configurada para esta licença. Contate o suporte." }, 401)
  }

  const valid = await bcrypt.compare(password, license.passwordHash)
  if (!valid) {
    return c.json({ error: "Senha incorreta." }, 401)
  }

  return c.json({ ok: true, isSysAdmin: license.isSysAdmin })
})

// POST /auth/forgot-password — gera nova senha e envia ao email da licença
app.post("/forgot-password", async (c) => {
  const { token } = await c.req.json<{ token: string }>()

  if (!token?.trim()) {
    return c.json({ error: "Token é obrigatório." }, 400)
  }

  const license = await db.query.licenses.findFirst({
    where: eq(licenses.token, token),
  })

  if (!license) {
    return c.json({ error: "Token não encontrado." }, 404)
  }

  if (!license.ownerEmail) {
    return c.json({ error: "Não há email cadastrado para esta licença. Contate o suporte." }, 400)
  }

  const newPassword = generatePassword()
  const hash        = await bcrypt.hash(newPassword, 10)

  await db.update(licenses).set({ passwordHash: hash }).where(eq(licenses.token, token))

  const expiresAt = license.expiresAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
  await sendLicenseEmail(license.ownerEmail, license.token, expiresAt, false, newPassword)

  return c.json({ ok: true, message: "Nova senha enviada para o email cadastrado." })
})

export function generatePassword(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
  return Array.from({ length: 10 }, () => chars[Math.floor(Math.random() * chars.length)]).join("")
}

export default app
