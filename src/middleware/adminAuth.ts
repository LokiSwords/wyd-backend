import { createMiddleware } from "hono/factory"
import jwt from "jsonwebtoken"

const ADMIN_USERNAME = process.env.ADMIN_USERNAME ?? ""
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? ""
const JWT_SECRET     = process.env.ADMIN_JWT_SECRET ?? "change-me-in-production"
const TOKEN_TTL      = "8h"

export function signAdminToken(): string {
  return jwt.sign({ role: "admin" }, JWT_SECRET, { expiresIn: TOKEN_TTL })
}

export function verifyAdminCredentials(username: string, password: string): boolean {
  if (!ADMIN_USERNAME || !ADMIN_PASSWORD) return false
  return username === ADMIN_USERNAME && password === ADMIN_PASSWORD
}

export const adminAuthMiddleware = createMiddleware(async (c, next) => {
  const authHeader = c.req.header("Authorization")

  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "Não autorizado." }, 401)
  }

  const token = authHeader.slice(7)
  try {
    jwt.verify(token, JWT_SECRET)
  } catch {
    return c.json({ error: "Token de admin inválido ou expirado." }, 401)
  }

  await next()
})
