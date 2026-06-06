import { Hono }                 from "hono"
import { eq, and, like }        from "drizzle-orm"
import { randomUUID }           from "crypto"
import { db }                   from "../db"
import { macroConfigs }         from "../db/schema"
import { authMiddleware }       from "../middleware/auth"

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
  nextBlockId:   string | null  // null = parar o macro
}

export interface ParallelBlock {
  id:          string
  name:        string
  trigger:     { type: ExitConditionType; templateName?: string; region?: { x: number; y: number; w: number; h: number } }
  sections:    object[]
  onComplete?: { clearMainFlow?: boolean; startBlockId?: string }
}

export interface MacroBlock {
  id:             string
  name:           string
  actions:        object[]
  waypoints:      object[]
  exitConditions: ExitCondition[]
}

export interface DirectionalConfig {
  xPlus:  { clickPoint: { x: number; y: number }; actions: object[] }
  xMinus: { clickPoint: { x: number; y: number }; actions: object[] }
  yPlus:  { clickPoint: { x: number; y: number }; actions: object[] }
  yMinus: { clickPoint: { x: number; y: number }; actions: object[] }
}

export type MacroCategory = "DRAGON_FIELD" | "CUSTOM"

export interface CustomMacro {
  id:                 string
  name:               string
  macroCategory?:     MacroCategory
  // novo modelo (blocos tipados)
  globalBlocks?:      object[]
  execBlocks?:        object[]
  parallelBlocks?:    ParallelBlock[]
  // modelo legado
  blocks?:            MacroBlock[]
  directionalClicks?:  { xPlus: { x: number; y: number }; xMinus: { x: number; y: number }; yPlus: { x: number; y: number }; yMinus: { x: number; y: number } }
  directionalActions?: { xPlus: object[]; xMinus: object[]; yPlus: object[]; yMinus: object[] }
  startupActions?:    object[]
  ligarMacro?:        object[]
  desligarMacro?:     object[]
}

const MACRO_TYPE_PREFIX = "CUSTOM:"

// ── Helpers ──────────────────────────────────────────────────────────────────

async function getMacro(characterId: string, macroId: string): Promise<CustomMacro | null> {
  const rows = await db
    .select()
    .from(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, characterId),
      eq(macroConfigs.macroType, `${MACRO_TYPE_PREFIX}${macroId}`),
    ))
    .limit(1)
  if (!rows[0]) return null
  return rows[0].config as CustomMacro
}

// ── Rotas ────────────────────────────────────────────────────────────────────

// GET /macros — lista todos os macros do personagem
app.get("/", async (c) => {
  const { character } = c.get("auth")
  const rows = await db
    .select()
    .from(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, character.id),
      like(macroConfigs.macroType, `${MACRO_TYPE_PREFIX}%`),
    ))
  const macros = rows.map((r) => {
    const cfg = r.config as CustomMacro
    return { id: cfg.id, name: cfg.name, macroCategory: cfg.macroCategory ?? "CUSTOM", blockCount: cfg.execBlocks?.length ?? cfg.blocks?.length ?? 0, updatedAt: r.updatedAt }
  })
  return c.json(macros)
})

// GET /macros/:id — retorna macro completo
app.get("/:id", async (c) => {
  const { character } = c.get("auth")
  const macro = await getMacro(character.id, c.req.param("id"))
  if (!macro) return c.json({ error: "Macro não encontrado." }, 404)
  return c.json(macro)
})

// POST /macros — cria novo macro
app.post("/", async (c) => {
  const { character } = c.get("auth")
  const { name, macroCategory } = await c.req.json<{ name: string; macroCategory?: MacroCategory }>()
  if (!name?.trim()) return c.json({ error: "Nome obrigatório." }, 400)

  const id: string = randomUUID()
  const macro: CustomMacro = {
    id,
    name:          name.trim(),
    macroCategory: macroCategory ?? "CUSTOM",
    blocks:        [],
    globalBlocks:  [],
    execBlocks:    [],
  } as unknown as CustomMacro

  await db.insert(macroConfigs).values({
    characterId: character.id,
    macroType:   `${MACRO_TYPE_PREFIX}${id}`,
    config:      macro as object,
  })
  return c.json(macro, 201)
})

// PUT /macros/:id — atualiza macro completo
app.put("/:id", async (c) => {
  const { character } = c.get("auth")
  const id   = c.req.param("id")
  const body = await c.req.json<{
    name?:           string
    macroCategory?:  string
    globalBlocks?:   object[]
    execBlocks?:     object[]
    parallelBlocks?: object[]
    blocks?:         object[]   // campo legado, ignorado
  }>()

  const existing = await getMacro(character.id, id)
  if (!existing) return c.json({ error: "Macro não encontrado." }, 404)

  const updated = {
    ...existing,
    name:           body.name                                                              ?? existing.name,
    macroCategory:  (body.macroCategory ?? existing.macroCategory ?? "CUSTOM") as MacroCategory,
    globalBlocks:   body.globalBlocks   ?? (existing as any).globalBlocks   ?? [],
    execBlocks:     body.execBlocks     ?? (existing as any).execBlocks     ?? [],
    parallelBlocks: body.parallelBlocks ?? (existing as any).parallelBlocks ?? [],
  }

  await db
    .update(macroConfigs)
    .set({ config: updated as object, updatedAt: new Date() })
    .where(and(
      eq(macroConfigs.characterId, character.id),
      eq(macroConfigs.macroType, `${MACRO_TYPE_PREFIX}${id}`),
    ))
  return c.json(updated)
})

// DELETE /macros/:id — remove macro
app.delete("/:id", async (c) => {
  const { character } = c.get("auth")
  const id = c.req.param("id")
  await db
    .delete(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, character.id),
      eq(macroConfigs.macroType, `${MACRO_TYPE_PREFIX}${id}`),
    ))
  return c.json({ ok: true })
})

export default app
export { getMacro, MACRO_TYPE_PREFIX }
