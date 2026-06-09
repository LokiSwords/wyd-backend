import { Hono }   from "hono"
import { eq, and, lt } from "drizzle-orm"
import bcrypt      from "bcrypt"
import { randomBytes } from "crypto"
import { db }      from "../db"
import { licenses, passwordResetCodes } from "../db/schema"
import { sendLicenseEmail, sendResetCodeEmail } from "../lib/mailer"
import { authRateLimiter, forgotPasswordRateLimiter } from "../middleware/rateLimiter"

const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 5 * 60 * 1000 // 5 minutos

const app = new Hono()

// POST /auth/validate — login com token + senha
app.post("/validate", authRateLimiter, async (c) => {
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

  // Verificar bloqueio por tentativas falhas
  if (license.lockedUntil && license.lockedUntil > new Date()) {
    const secsLeft = Math.ceil((license.lockedUntil.getTime() - Date.now()) / 1000)
    return c.json({ error: `Licença bloqueada por excesso de tentativas. Tente novamente em ${secsLeft}s.` }, 429)
  }

  if (!license.passwordHash) {
    return c.json({ error: "Senha não configurada para esta licença. Contate o suporte." }, 401)
  }

  const valid = await bcrypt.compare(password, license.passwordHash)

  if (!valid) {
    const newAttempts = license.failedLoginAttempts + 1

    if (newAttempts >= MAX_FAILED_ATTEMPTS) {
      const wasAlreadyLocked = license.lockedUntil !== null
      if (wasAlreadyLocked) {
        // Segunda rodada de 5 falhas → desativar permanentemente
        await db.update(licenses)
          .set({ active: false, failedLoginAttempts: newAttempts, lockedUntil: null })
          .where(eq(licenses.id, license.id))
        return c.json({ error: "Licença desativada por excesso de tentativas. Entre em contato com o suporte." }, 401)
      } else {
        // Primeira rodada → bloquear por 5 minutos
        await db.update(licenses)
          .set({ failedLoginAttempts: newAttempts, lockedUntil: new Date(Date.now() + LOCKOUT_DURATION_MS) })
          .where(eq(licenses.id, license.id))
        return c.json({ error: `Muitas tentativas incorretas. Licença bloqueada por 5 minutos.` }, 429)
      }
    }

    await db.update(licenses)
      .set({ failedLoginAttempts: newAttempts })
      .where(eq(licenses.id, license.id))
    return c.json({ error: `Senha incorreta. ${MAX_FAILED_ATTEMPTS - newAttempts} tentativa(s) restante(s).` }, 401)
  }

  // Login bem-sucedido: resetar contadores
  await db.update(licenses)
    .set({ failedLoginAttempts: 0, lockedUntil: null })
    .where(eq(licenses.id, license.id))

  return c.json({ ok: true, isSysAdmin: license.isSysAdmin })
})

// POST /auth/forgot-password — envia código de reset de 8 dígitos por email
app.post("/forgot-password", forgotPasswordRateLimiter, async (c) => {
  const { token } = await c.req.json<{ token: string }>()

  if (!token?.trim()) {
    return c.json({ error: "Token é obrigatório." }, 400)
  }

  // Resposta genérica — evita enumeração de tokens válidos
  const genericOk = c.json({ ok: true, message: "Se o token for válido e tiver email cadastrado, um código de verificação será enviado." })

  const license = await db.query.licenses.findFirst({
    where: eq(licenses.token, token),
  })

  if (!license || !license.ownerEmail) {
    return genericOk
  }

  // Gera código de 8 caracteres criptograficamente seguro
  const code     = generateResetCode()
  const codeHash = await bcrypt.hash(code, 10)
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000) // 15 minutos

  // Invalida códigos anteriores desta licença antes de inserir novo
  await db.delete(passwordResetCodes).where(eq(passwordResetCodes.licenseId, license.id))

  await db.insert(passwordResetCodes).values({
    licenseId: license.id,
    codeHash,
    expiresAt,
  })

  await sendResetCodeEmail(license.ownerEmail, code)

  return genericOk
})

// POST /auth/reset-password — verifica código e define nova senha
app.post("/reset-password", forgotPasswordRateLimiter, async (c) => {
  const { token, resetCode, newPassword } = await c.req.json<{
    token:       string
    resetCode:   string
    newPassword: string
  }>()

  if (!token?.trim() || !resetCode?.trim() || !newPassword?.trim()) {
    return c.json({ error: "Todos os campos são obrigatórios." }, 400)
  }

  if (newPassword.length < 8) {
    return c.json({ error: "A nova senha deve ter pelo menos 8 caracteres." }, 400)
  }

  const license = await db.query.licenses.findFirst({
    where: and(eq(licenses.token, token), eq(licenses.active, true)),
  })

  if (!license) {
    return c.json({ error: "Token de licença inválido." }, 400)
  }

  const now = new Date()

  // Busca código válido (não expirado, não usado)
  const resetRow = await db.query.passwordResetCodes.findFirst({
    where: and(
      eq(passwordResetCodes.licenseId, license.id),
      eq(passwordResetCodes.used, false),
    ),
  })

  if (!resetRow || resetRow.expiresAt < now) {
    return c.json({ error: "Código inválido ou expirado. Solicite um novo." }, 400)
  }

  const codeMatch = await bcrypt.compare(resetCode.trim().toUpperCase(), resetRow.codeHash)
  if (!codeMatch) {
    return c.json({ error: "Código incorreto." }, 400)
  }

  // Aplica nova senha e marca código como usado
  const newHash = await bcrypt.hash(newPassword, 10)
  await Promise.all([
    db.update(licenses).set({ passwordHash: newHash }).where(eq(licenses.id, license.id)),
    db.update(passwordResetCodes).set({ used: true }).where(eq(passwordResetCodes.id, resetRow.id)),
  ])

  // Limpa demais códigos desta licença
  await db.delete(passwordResetCodes).where(
    and(eq(passwordResetCodes.licenseId, license.id), lt(passwordResetCodes.expiresAt, now)),
  )

  return c.json({ ok: true, message: "Senha redefinida com sucesso." })
})

export function generatePassword(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
  const bytes = randomBytes(16)
  return Array.from(bytes, (b) => chars[b % chars.length]).join("").slice(0, 16)
}

function generateResetCode(): string {
  // 8 dígitos uppercase — fácil de digitar, ~38 bits de entropia
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
  const bytes = randomBytes(8)
  return Array.from(bytes, (b) => chars[b % chars.length]).join("")
}

export default app
