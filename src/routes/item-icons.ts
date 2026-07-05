import { Hono }                        from "hono"
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "fs"
import { basename, join, resolve }     from "path"
import { authMiddleware }              from "../middleware/auth"
import { adminAuthMiddleware }         from "../middleware/adminAuth"

export const ITEM_ICONS_DIR = resolve(process.env.ITEM_ICONS_DIR ?? "./item-icons")

mkdirSync(ITEM_ICONS_DIR, { recursive: true })

const VALID_NAME = /^[\w\-.]{1,150}\.(png|jpg|jpeg)$/i
const MAX_SIZE   = 512 * 1024  // 512 KB (alinhado ao bodyLimit global)

// ── Rotas de licença ───────────────────────────────────────────────────────────

export const itemIconRoutes = new Hono()
itemIconRoutes.use("*", authMiddleware)

// GET /item-icons — listagem (somente sysadmin)
itemIconRoutes.get("/", (c) => {
  const { isSysAdmin } = c.get("auth")
  if (!isSysAdmin) return c.json({ error: "Sem permissão." }, 403)

  const files = readdirSync(ITEM_ICONS_DIR).filter((f) => VALID_NAME.test(f))
  return c.json(files)
})

// GET /item-icons/:name — download individual (qualquer licença)
itemIconRoutes.get("/:name", (c) => {
  const name = basename(c.req.param("name"))
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome inválido." }, 400)

  const filePath = join(ITEM_ICONS_DIR, name)
  if (!existsSync(filePath)) return c.json({ error: "Ícone não encontrado." }, 404)

  const buf  = readFileSync(filePath)
  const mime = name.match(/\.(jpg|jpeg)$/i) ? "image/jpeg" : "image/png"
  return new Response(buf, {
    headers: {
      "Content-Type":  mime,
      "Cache-Control": "public, max-age=86400",
    },
  })
})

// POST /item-icons — upload (somente sysadmin)
itemIconRoutes.post("/", async (c) => {
  const { isSysAdmin } = c.get("auth")
  if (!isSysAdmin) return c.json({ error: "Sem permissão." }, 403)

  const body = await c.req.parseBody()
  const file = body["file"] as File | undefined
  if (!file || typeof file === "string") return c.json({ error: "Nenhum arquivo enviado." }, 400)

  const name = basename(file.name)
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome ou extensão inválidos." }, 400)
  if (file.size > MAX_SIZE)   return c.json({ error: "Arquivo muito grande (máx 512 KB)." }, 400)

  const buf = Buffer.from(await file.arrayBuffer())
  writeFileSync(join(ITEM_ICONS_DIR, name), buf)
  return c.json({ ok: true, name }, 201)
})

// ── Rotas admin — listagem e exclusão ─────────────────────────────────────────

export const adminItemIconRoutes = new Hono()
adminItemIconRoutes.use("*", adminAuthMiddleware)

// GET /admin/item-icons
adminItemIconRoutes.get("/", (c) => {
  const files = readdirSync(ITEM_ICONS_DIR).filter((f) => VALID_NAME.test(f))
  return c.json(files)
})

// DELETE /admin/item-icons/:name
adminItemIconRoutes.delete("/:name", (c) => {
  const name = basename(c.req.param("name"))
  if (!VALID_NAME.test(name)) return c.json({ error: "Nome inválido." }, 400)

  const filePath = join(ITEM_ICONS_DIR, name)
  if (!existsSync(filePath)) return c.json({ error: "Ícone não encontrado." }, 404)

  unlinkSync(filePath)
  return c.json({ ok: true })
})
