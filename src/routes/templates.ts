import { Hono }                        from "hono"
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "fs"
import { basename, join, resolve }     from "path"
import { authMiddleware }              from "../middleware/auth"
import { adminAuthMiddleware }         from "../middleware/adminAuth"

export const TEMPLATES_DIR = resolve(process.env.TEMPLATES_DIR ?? "./templates")

// Garante que o diretório existe ao carregar o módulo
mkdirSync(TEMPLATES_DIR, { recursive: true })

const VALID_NAME = /^[\w\-.]{1,100}\.(png|jpg|jpeg|bmp)$/i
const MAX_SIZE   = 2 * 1024 * 1024  // 2 MB

// ── Rotas de licença — download de templates pelo agent ───────────────────────

export const templateRoutes = new Hono()
templateRoutes.use("*", authMiddleware)

// GET /templates — listagem (somente sysadmin, via licença — o editor não tem o JWT admin em escopo)
templateRoutes.get("/", (c) => {
  const { isSysAdmin } = c.get("auth")
  if (!isSysAdmin) return c.json({ error: "Sem permissão." }, 403)

  const files = readdirSync(TEMPLATES_DIR).filter((f) => VALID_NAME.test(f))
  return c.json(files)
})

templateRoutes.get("/:name", (c) => {
  const name = basename(c.req.param("name"))
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome inválido." }, 400)

  const filePath = join(TEMPLATES_DIR, name)
  if (!existsSync(filePath)) return c.json({ error: "Template não encontrado." }, 404)

  const buf  = readFileSync(filePath)
  const mime = name.match(/\.(jpg|jpeg)$/i) ? "image/jpeg" : "image/png"
  return new Response(buf, {
    headers: {
      "Content-Type":  mime,
      "Cache-Control": "public, max-age=3600",
    },
  })
})

// POST /templates — upload (somente sysadmin, via licença)
templateRoutes.post("/", async (c) => {
  const { isSysAdmin } = c.get("auth")
  if (!isSysAdmin) return c.json({ error: "Sem permissão." }, 403)

  const body = await c.req.parseBody()
  const file = body["file"] as File | undefined
  if (!file || typeof file === "string") return c.json({ error: "Nenhum arquivo enviado." }, 400)

  const name = basename(file.name)
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome ou extensão inválidos." }, 400)
  if (file.size > MAX_SIZE)   return c.json({ error: "Arquivo muito grande (máx 2 MB)." }, 400)

  const buf = Buffer.from(await file.arrayBuffer())
  writeFileSync(join(TEMPLATES_DIR, name), buf)
  return c.json({ ok: true, name }, 201)
})

// DELETE /templates/:name — exclusão permanente (somente sysadmin, via licença)
templateRoutes.delete("/:name", (c) => {
  const { isSysAdmin } = c.get("auth")
  if (!isSysAdmin) return c.json({ error: "Sem permissão." }, 403)

  const name = basename(c.req.param("name"))
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome inválido." }, 400)

  const filePath = join(TEMPLATES_DIR, name)
  if (!existsSync(filePath)) return c.json({ error: "Template não encontrado." }, 404)

  unlinkSync(filePath)
  return c.json({ ok: true })
})

// ── Rotas admin — listagem e exclusão ─────────────────────────────────────────

export const adminTemplateRoutes = new Hono()
adminTemplateRoutes.use("*", adminAuthMiddleware)

// GET /admin/templates
adminTemplateRoutes.get("/", (c) => {
  const files = readdirSync(TEMPLATES_DIR).filter((f) => VALID_NAME.test(f))
  return c.json(files)
})

// DELETE /admin/templates/:name
adminTemplateRoutes.delete("/:name", (c) => {
  const name = basename(c.req.param("name"))
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome inválido." }, 400)

  const filePath = join(TEMPLATES_DIR, name)
  if (!existsSync(filePath)) return c.json({ error: "Template não encontrado." }, 404)

  unlinkSync(filePath)
  return c.json({ ok: true })
})
