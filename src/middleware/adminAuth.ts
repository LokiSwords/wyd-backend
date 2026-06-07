import { createMiddleware } from "hono/factory"
import jwt from "jsonwebtoken"
import { timingSafeEqual } from "crypto"

const ADMIN_USERNAME = process.env.ADMIN_USERNAME
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
const JWT_SECRET     = process.env.ADMIN_JWT_SECRET
const TOKEN_TTL      = "1h"

if (!JWT_SECRET)     throw new Error("ADMIN_JWT_SECRET env var é obrigatória")
if (!ADMIN_USERNAME) throw new Error("ADMIN_USERNAME env var é obrigatória")
if (!ADMIN_PASSWORD) throw new Error("ADMIN_PASSWORD env var é obrigatória")

function safeEqual(a: string, b: string): boolean {
  // Ambas as comparações (conteúdo E tamanho) em tempo constante.
  // Pad para 512 bytes garante mesmo length para timingSafeEqual.
  const bufA = Buffer.allocUnsafe(512).fill(0)
  const bufB = Buffer.allocUnsafe(512).fill(0)
  bufA.write(a.slice(0, 512))
  bufB.write(b.slice(0, 512))
  const contentMatch = timingSafeEqual(bufA, bufB)
  // Comprimento também comparado em tempo constante
  const lenA = Buffer.from([a.length & 0xff, (a.length >> 8) & 0xff])
  const lenB = Buffer.from([b.length & 0xff, (b.length >> 8) & 0xff])
  return timingSafeEqual(lenA, lenB) && contentMatch
}

export function signAdminToken(): string {
  return jwt.sign({ role: "admin" }, JWT_SECRET!, { expiresIn: TOKEN_TTL })
}

export function verifyAdminCredentials(username: string, password: string): boolean {
  return safeEqual(username, ADMIN_USERNAME!) && safeEqual(password, ADMIN_PASSWORD!)
}

export const adminAuthMiddleware = createMiddleware(async (c, next) => {
  const authHeader = c.req.header("Authorization")

  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "Não autorizado." }, 401)
  }

  const token = authHeader.slice(7)
  try {
    jwt.verify(token, JWT_SECRET!, { algorithms: ["HS256"] })
  } catch {
    return c.json({ error: "Token de admin inválido ou expirado." }, 401)
  }

  await next()
})
