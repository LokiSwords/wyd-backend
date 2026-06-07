import "dotenv/config"
import { serve } from "@hono/node-server"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"

process.on("uncaughtException", (err) => {
  console.error("[FATAL] uncaughtException:", err)
})
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] unhandledRejection:", reason)
})

import authRoutes      from "./routes/auth"
import agentRoutes     from "./routes/agent"
import characterRoutes from "./routes/characters"
import macrosRoutes    from "./routes/macros"
import adminRoutes     from "./routes/admin"

const app = new Hono()

app.use("*", logger())
app.use("*", cors({ origin: "*" }))

app.get("/health", (c) => c.json({ ok: true }))

app.route("/auth",       authRoutes)
app.route("/agent",      agentRoutes)
app.route("/characters", characterRoutes)
app.route("/macros",     macrosRoutes)
app.route("/admin",      adminRoutes)

const port = Number(process.env.PORT ?? 3000)

serve({ fetch: app.fetch, port }, () => {
  console.log(`Backend rodando em http://localhost:${port}`)
})
