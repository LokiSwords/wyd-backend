import { Hono }   from "hono"
import { eq }     from "drizzle-orm"
import bcrypt     from "bcrypt"
import { z }      from "zod"
import { db }     from "../db"
import { licenses } from "../db/schema"
import { adminAuthMiddleware, signAdminToken, verifyAdminCredentials } from "../middleware/adminAuth"
import { generatePassword } from "./auth"
import { sendLicenseEmail } from "../lib/mailer"
import { authRateLimiter } from "../middleware/rateLimiter"

const LicenseFieldsSchema = z.object({
  ownerEmail:   z.string().email("Email inválido.").optional().nullable(),
  maxInstances: z.number().int().min(1).max(50).optional(),
  durationDays: z.number().int().min(1).max(3650).optional(),
  isSysAdmin:   z.boolean().optional(),
  active:       z.boolean().optional(),
})

const app = new Hono()

// POST /admin/auth — login com credenciais de env, retorna JWT
app.post("/auth", authRateLimiter, async (c) => {
  const { username, password } = await c.req.json<{ username: string; password: string }>()

  if (!verifyAdminCredentials(username, password)) {
    return c.json({ error: "Credenciais inválidas." }, 401)
  }

  return c.json({ token: signAdminToken() })
})

// Todas as rotas abaixo exigem JWT de admin
app.use("*", adminAuthMiddleware)

// GET /admin/licenses — lista todas as licenças
app.get("/licenses", async (c) => {
  const rows = await db.select().from(licenses).orderBy(licenses.createdAt)
  return c.json(rows)
})

// POST /admin/licenses — cria nova licença com senha gerada automaticamente
app.post("/licenses", async (c) => {
  const raw    = await c.req.json().catch(() => null)
  const parsed = LicenseFieldsSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: "Dados inválidos.", details: parsed.error.flatten() }, 400)
  const body = parsed.data

  const durationDays = body.durationDays ?? 30
  const expiresAt    = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000)

  const plainPassword  = generatePassword()
  const passwordHash   = await bcrypt.hash(plainPassword, 10)

  const [license] = await db.insert(licenses).values({
    token:        crypto.randomUUID(),
    ownerEmail:   body.ownerEmail ?? null,
    maxInstances: body.maxInstances ?? 1,
    durationDays,
    expiresAt,
    isSysAdmin:   body.isSysAdmin ?? false,
    passwordHash,
    active:       true,
  }).returning()

  let emailSent = false
  let emailError: string | undefined
  if (body.ownerEmail) {
    const r = await sendLicenseEmail(body.ownerEmail, license.token, expiresAt, false, plainPassword)
    emailSent = r.sent
    emailError = r.error
  }

  return c.json({ ...license, emailSent, emailError }, 201)
})

// PATCH /admin/licenses/:id — edita campos da licença
app.patch("/licenses/:id", async (c) => {
  const id     = c.req.param("id")
  const raw    = await c.req.json().catch(() => null)
  const parsed = LicenseFieldsSchema.safeParse(raw)
  if (!parsed.success) return c.json({ error: "Dados inválidos.", details: parsed.error.flatten() }, 400)
  const body = parsed.data

  const existing = await db.query.licenses.findFirst({ where: eq(licenses.id, id) })
  if (!existing) return c.json({ error: "Licença não encontrada." }, 404)

  const updates: Partial<typeof licenses.$inferInsert> = {}
  if (body.maxInstances !== undefined) updates.maxInstances = body.maxInstances
  if (body.active       !== undefined) updates.active       = body.active
  if (body.isSysAdmin   !== undefined) updates.isSysAdmin   = body.isSysAdmin
  if (body.ownerEmail   !== undefined) updates.ownerEmail   = body.ownerEmail

  if (body.durationDays !== undefined) {
    updates.durationDays = body.durationDays
    updates.expiresAt    = new Date(existing.createdAt.getTime() + body.durationDays * 24 * 60 * 60 * 1000)
  }

  const [updated] = await db.update(licenses).set(updates).where(eq(licenses.id, id)).returning()
  return c.json(updated)
})

// POST /admin/licenses/:id/renew — renova licença (reseta createdAt + recalcula expiresAt)
app.post("/licenses/:id/renew", async (c) => {
  const id     = c.req.param("id")
  const raw    = await c.req.json().catch(() => ({}))
  const parsed = z.object({ durationDays: z.number().int().min(1).max(3650).optional() }).safeParse(raw)
  if (!parsed.success) return c.json({ error: "Dados inválidos.", details: parsed.error.flatten() }, 400)
  const body = parsed.data
  const now  = new Date()

  const existing = await db.query.licenses.findFirst({ where: eq(licenses.id, id) })
  if (!existing) return c.json({ error: "Licença não encontrada." }, 404)

  const durationDays = body.durationDays ?? existing.durationDays
  const expiresAt    = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000)

  const [renewed] = await db.update(licenses)
    .set({ createdAt: now, expiresAt, durationDays, active: true })
    .where(eq(licenses.id, id))
    .returning()

  let emailSent = false
  let emailError: string | undefined
  if (renewed.ownerEmail) {
    const r = await sendLicenseEmail(renewed.ownerEmail, renewed.token, expiresAt, true)
    emailSent = r.sent
    emailError = r.error
  }

  return c.json({ ...renewed, emailSent, emailError })
})

// POST /admin/licenses/:id/reset-password — gera nova senha e retorna em texto plano
app.post("/licenses/:id/reset-password", async (c) => {
  const id = c.req.param("id")

  const existing = await db.query.licenses.findFirst({ where: eq(licenses.id, id) })
  if (!existing) return c.json({ error: "Licença não encontrada." }, 404)

  const plainPassword = generatePassword()
  const passwordHash  = await bcrypt.hash(plainPassword, 10)

  await db.update(licenses).set({ passwordHash }).where(eq(licenses.id, id))

  return c.json({ password: plainPassword })
})

// DELETE /admin/licenses/:id — desativa licença
app.delete("/licenses/:id", async (c) => {
  const id = c.req.param("id")

  const existing = await db.query.licenses.findFirst({ where: eq(licenses.id, id) })
  if (!existing) return c.json({ error: "Licença não encontrada." }, 404)

  const [deactivated] = await db.update(licenses)
    .set({ active: false })
    .where(eq(licenses.id, id))
    .returning()

  return c.json(deactivated)
})

export default app
