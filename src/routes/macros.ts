import { Hono }           from "hono"
import { eq, isNull, notInArray, or } from "drizzle-orm"
import { randomUUID }     from "crypto"
import { z }              from "zod"
import { db }             from "../db"
import { macros }         from "../db/schema"
import { authMiddleware } from "../middleware/auth"

const app = new Hono()
app.use("*", authMiddleware)

// ── Tipos ────────────────────────────────────────────────────────────────────

export type ExitConditionType =
  | "NONE"
  | "SPOT_FINAL"
  | "COORDINATES_EXACT"
  | "COORDINATES_TOLERANCE"
  | "TEMPLATE_FOUND"
  | "TEMPLATE_NOT_FOUND"

export interface ExitCondition {
  id:            string
  type:          ExitConditionType
  x?:            number
  y?:            number
  tolerance?:    number
  templateName?: string
  region?:       { x: number; y: number; w: number; h: number }
  nextBlockId:   string | null
}

export interface ParallelBlock {
  id:          string
  name:        string
  trigger:     { type: ExitConditionType; templateName?: string; region?: { x: number; y: number; w: number; h: number } }
  sections:    object[]
  onComplete?: { clearMainFlow?: boolean; startBlockId?: string }
}

export interface CustomMacro {
  id:              string
  name:            string
  macroCategory?:  string
  globalBlocks?:   object[]
  execBlocks?:     object[]
  parallelBlocks?: ParallelBlock[]
  blocks?:         object[]
}

// Telas de sistema — não aparecem na listagem de macros
const SYSTEM_SCREENS = ["DRAGON_FIELD_CONFIG", "DRAGON_FIELD_ROUTE"]

// ── GET /macros — lista macros (exclui configs de sistema) ────────────────────

app.get("/", async (c) => {
  const rows = await db
    .select()
    .from(macros)
    .where(or(isNull(macros.screen), notInArray(macros.screen, SYSTEM_SCREENS)))
    .orderBy(macros.createdAt)

  const list = rows.map((r) => {
    const cfg = r.config as CustomMacro
    return {
      id:            r.id,
      name:          r.name,
      screen:        r.screen,
      macroCategory: cfg.macroCategory ?? "CUSTOM",
      blockCount:    cfg.execBlocks?.length ?? cfg.blocks?.length ?? 0,
      updatedAt:     r.updatedAt,
    }
  })
  return c.json(list)
})

// ── GET /macros/screen/:screen — busca macro pelo campo screen (inclui system screens) ──

app.get("/screen/:screen", async (c) => {
  const row = await db.query.macros.findFirst({ where: eq(macros.screen, c.req.param("screen")) })
  if (!row) return c.json({ error: "Macro não encontrado para esta tela." }, 404)
  return c.json({ id: row.id, name: row.name, screen: row.screen, config: row.config, updatedAt: row.updatedAt })
})

// ── GET /macros/:id ───────────────────────────────────────────────────────────

app.get("/:id", async (c) => {
  const row = await db.query.macros.findFirst({ where: eq(macros.id, c.req.param("id")) })
  if (!row) return c.json({ error: "Macro não encontrado." }, 404)
  return c.json({ ...row.config as object, _screen: row.screen })
})

// ── POST /macros — cria novo macro ────────────────────────────────────────────

app.post("/", async (c) => {
  if (!c.get("auth").isSysAdmin) return c.json({ error: "Sem permissão." }, 403)
  const { name, macroCategory } = await c.req.json<{ name: string; macroCategory?: string }>()
  if (!name?.trim()) return c.json({ error: "Nome obrigatório." }, 400)

  const id = randomUUID()
  const macro: CustomMacro = {
    id,
    name:          name.trim(),
    macroCategory: macroCategory ?? "CUSTOM",
    globalBlocks:  [],
    execBlocks:    [],
    parallelBlocks: [],
  }

  const [row] = await db.insert(macros).values({
    name:   name.trim(),
    screen: null,
    config: macro as object,
  }).returning()

  return c.json({ ...macro, _id: row.id }, 201)
})

// ── PUT /macros/:id — atualiza config do macro ────────────────────────────────

app.put("/:id", async (c) => {
  if (!c.get("auth").isSysAdmin) return c.json({ error: "Sem permissão." }, 403)
  const row = await db.query.macros.findFirst({ where: eq(macros.id, c.req.param("id")) })
  if (!row) return c.json({ error: "Macro não encontrado." }, 404)

  const body = await c.req.json<{
    name?:           string
    macroCategory?:  string
    globalBlocks?:   object[]
    execBlocks?:     object[]
    parallelBlocks?: object[]
    blocks?:         object[]
  }>()

  const existing = row.config as CustomMacro
  const updated  = {
    ...existing,
    name:           body.name           ?? existing.name,
    macroCategory:  body.macroCategory  ?? existing.macroCategory ?? "CUSTOM",
    globalBlocks:   body.globalBlocks   ?? existing.globalBlocks  ?? [],
    execBlocks:     body.execBlocks     ?? existing.execBlocks    ?? [],
    parallelBlocks: body.parallelBlocks ?? existing.parallelBlocks ?? [],
  }

  const [saved] = await db.update(macros)
    .set({ name: updated.name, config: updated as object, updatedAt: new Date() })
    .where(eq(macros.id, c.req.param("id")))
    .returning()

  return c.json({ ...updated, _screen: saved.screen })
})

// ── PUT /macros/:id/screen — vincula macro a uma tela (swap automático) ───────

app.put("/:id/screen", async (c) => {
  if (!c.get("auth").isSysAdmin) return c.json({ error: "Sem permissão." }, 403)
  const { screen } = await c.req.json<{ screen: string | null }>()
  const id = c.req.param("id")

  const row = await db.query.macros.findFirst({ where: eq(macros.id, id) })
  if (!row) return c.json({ error: "Macro não encontrado." }, 404)

  await db.transaction(async (tx) => {
    // Remove vínculo de qualquer outro macro que já tenha esta tela
    if (screen) {
      await tx.update(macros).set({ screen: null }).where(eq(macros.screen, screen))
    }
    await tx.update(macros).set({ screen: screen ?? null, updatedAt: new Date() }).where(eq(macros.id, id))
  })

  return c.json({ ok: true, id, screen })
})

// ── PATCH /macros/:id/config — merge parcial no campo config (sem validar shape) ──

app.patch("/:id/config", async (c) => {
  if (!c.get("auth").isSysAdmin) return c.json({ error: "Sem permissão." }, 403)
  const row = await db.query.macros.findFirst({ where: eq(macros.id, c.req.param("id")) })
  if (!row) return c.json({ error: "Macro não encontrado." }, 404)

  const patch   = await c.req.json<Record<string, unknown>>()
  const updated = { ...(row.config as Record<string, unknown>), ...patch }

  await db.update(macros).set({ config: updated, updatedAt: new Date() }).where(eq(macros.id, c.req.param("id")))
  return c.json({ ok: true })
})

// ── DELETE /macros/:id ────────────────────────────────────────────────────────

app.delete("/:id", async (c) => {
  if (!c.get("auth").isSysAdmin) return c.json({ error: "Sem permissão." }, 403)
  await db.delete(macros).where(eq(macros.id, c.req.param("id")))
  return c.json({ ok: true })
})

export default app
export { SYSTEM_SCREENS }
