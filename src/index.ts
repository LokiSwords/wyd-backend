import "dotenv/config"
import { serve } from "@hono/node-server"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"
import { secureHeaders } from "hono/secure-headers"
import { bodyLimit } from "hono/body-limit"

process.on("uncaughtException", (err) => {
  console.error("[FATAL] uncaughtException:", err)
})
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] unhandledRejection:", reason)
})

import { loadHeightMap }                        from "./routes/agent/heightmap"
import authRoutes                              from "./routes/auth"
import agentRoutes                             from "./routes/agent"
import macrosRoutes                            from "./routes/macros"
import adminRoutes                             from "./routes/admin"
import { templateRoutes, adminTemplateRoutes } from "./routes/templates"
import { itemIconRoutes, adminItemIconRoutes } from "./routes/item-icons"
import { db }          from "./db"
import { activeSessions, passwordResetCodes } from "./db/schema"
import { lt, sql }     from "drizzle-orm"

loadHeightMap()

const app = new Hono()

app.use("*", logger((str) =>
  // Redact tokens nos logs para não vazar credenciais
  console.log(str.replace(/Bearer\s+[^\s"']+/g, "Bearer [REDACTED]"))
))
app.use("*", secureHeaders())
app.use("*", bodyLimit({ maxSize: 2 * 1024 * 1024 })) // 2 MB máximo por request

// Origens permitidas: Electron (app://) + localhost apenas em dev + ALLOWED_ORIGINS env var
const isDev = process.env.NODE_ENV !== "production"
const ALLOWED_ORIGINS = [
  "app://.",          // Electron renderer (produção)
  ...(isDev ? ["http://localhost:5173", "http://localhost:5174", "http://localhost:3000"] : []),
  ...(process.env.ALLOWED_ORIGINS?.split(",").map((o) => o.trim()).filter(Boolean) ?? []),
]
app.use("*", cors({
  origin: (origin) => {
    if (!origin) return null
    if (isDev && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return origin
    const ok = ALLOWED_ORIGINS.some((o) =>
      o === "app://." ? origin.startsWith("app://") : origin === o
    )
    return ok ? origin : null
  },
}))

app.get("/health", async (c) => {
  try {
    await db.execute(sql`SELECT 1`)
    return c.json({ ok: true })
  } catch (e) {
    return c.json({ ok: false, error: "database unavailable" }, 503)
  }
})

app.post("/agent/compute-path", async (c) => {
  const { fromX, fromY, toX, toY } = await c.req.json<{ fromX: number; fromY: number; toX: number; toY: number }>()
  const { findPath } = await import("./routes/agent/heightmap")
  const path = findPath(fromX, fromY, toX, toY)
  return c.json({ path })
})

app.route("/auth",            authRoutes)
app.route("/agent",           agentRoutes)
app.route("/macros",          macrosRoutes)
app.route("/templates",        templateRoutes)
app.route("/item-icons",       itemIconRoutes)
app.route("/admin",            adminRoutes)
app.route("/admin/templates",  adminTemplateRoutes)
app.route("/admin/item-icons", adminItemIconRoutes)

const port = Number(process.env.PORT ?? 3000)

const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`[server] Rodando na porta ${port} (NODE_ENV=${process.env.NODE_ENV ?? "development"})`)
})

// Limpeza periódica de sessões e reset codes expirados (a cada 60s)
setInterval(async () => {
  const now = new Date()
  await Promise.all([
    db.delete(activeSessions).where(lt(activeSessions.expiresAt, now)).catch(() => {}),
    db.delete(passwordResetCodes).where(lt(passwordResetCodes.expiresAt, now)).catch(() => {}),
  ])
}, 60_000).unref()

// Graceful shutdown — Railway envia SIGTERM antes de derrubar o container
function shutdown(signal: string): void {
  console.log(`[server] ${signal} recebido, encerrando...`)
  server.close(() => {
    console.log("[server] Servidor encerrado.")
    process.exit(0)
  })
  // Força saída após 10s se conexões não fecharem
  setTimeout(() => process.exit(1), 10_000).unref()
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT",  () => shutdown("SIGINT"))
