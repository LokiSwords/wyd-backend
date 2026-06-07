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

import authRoutes                              from "./routes/auth"
import agentRoutes                             from "./routes/agent"
import macrosRoutes                            from "./routes/macros"
import adminRoutes                             from "./routes/admin"
import { templateRoutes, adminTemplateRoutes } from "./routes/templates"
import { db }          from "./db"
import { activeSessions, passwordResetCodes } from "./db/schema"
import { lt }          from "drizzle-orm"

const app = new Hono()

app.use("*", logger((str) =>
  // Redact tokens nos logs para não vazar credenciais
  console.log(str.replace(/Bearer\s+[^\s"']+/g, "Bearer [REDACTED]"))
))
app.use("*", secureHeaders())
app.use("*", bodyLimit({ maxSize: 512 * 1024 })) // 512 KB máximo por request

// Origens permitidas: Electron (app://) + localhost (dev) + ALLOWED_ORIGINS env var
const ALLOWED_ORIGINS = [
  "app://.",          // Electron renderer (produção)
  "http://localhost:5173", // Vite dev server
  "http://localhost:3000",
  ...(process.env.ALLOWED_ORIGINS?.split(",").map((o) => o.trim()).filter(Boolean) ?? []),
]
app.use("*", cors({
  origin: (origin) => {
    if (!origin) return null
    // app:// usa startsWith (protocolo Electron pode ter subpaths); demais usam match exato
    const ok = ALLOWED_ORIGINS.some((o) =>
      o === "app://." ? origin.startsWith("app://") : origin === o
    )
    return ok ? origin : null
  },
}))

app.get("/health", (c) => c.json({ ok: true }))

app.route("/auth",            authRoutes)
app.route("/agent",           agentRoutes)
app.route("/macros",          macrosRoutes)
app.route("/templates",       templateRoutes)
app.route("/admin",           adminRoutes)
app.route("/admin/templates", adminTemplateRoutes)

const port = Number(process.env.PORT ?? 3000)

serve({ fetch: app.fetch, port }, () => {
  console.log(`Backend rodando em http://localhost:${port}`)
})

// Limpeza periódica de sessões e reset codes expirados (a cada 60s)
setInterval(async () => {
  const now = new Date()
  await Promise.all([
    db.delete(activeSessions).where(lt(activeSessions.expiresAt, now)).catch(() => {}),
    db.delete(passwordResetCodes).where(lt(passwordResetCodes.expiresAt, now)).catch(() => {}),
  ])
}, 60_000).unref()
