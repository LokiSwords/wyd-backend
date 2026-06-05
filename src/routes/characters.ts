import { Hono }       from "hono"
import { eq, and }   from "drizzle-orm"
import { db }        from "../db"
import { characters, macroConfigs } from "../db/schema"
import { authMiddleware }           from "../middleware/auth"

const app = new Hono()

app.use("*", authMiddleware)

// PUT /characters/:name/memory-config
app.put("/:name/memory-config", async (c) => {
  const { license } = c.get("auth")
  const name = c.req.param("name")
  const { addrX, addrY } = await c.req.json<{ addrX: string; addrY: string }>()

  const hexPattern = /^(0x)?[0-9a-fA-F]+$/
  const isEmpty    = (v: string) => v === "" || v === null || v === undefined
  if (!isEmpty(addrX) && !hexPattern.test(addrX)) {
    return c.json({ error: "Endereço inválido. Cole o valor hexadecimal do Cheat Engine." }, 400)
  }
  if (!isEmpty(addrY) && !hexPattern.test(addrY)) {
    return c.json({ error: "Endereço inválido. Cole o valor hexadecimal do Cheat Engine." }, 400)
  }

  const normalize = (addr: string) =>
    isEmpty(addr) ? null : (addr.startsWith("0x") || addr.startsWith("0X") ? addr : `0x${addr}`)

  const updated = await db
    .update(characters)
    .set({ addrX: normalize(addrX), addrY: normalize(addrY) })
    .where(and(
      eq(characters.nickname, name),
      eq(characters.licenseId, license.id),
      eq(characters.active, true),
    ))
    .returning()

  if (updated.length === 0) return c.json({ error: "Personagem não encontrado." }, 404)
  return c.json({ ok: true })
})

// GET /characters/:name/dragon-field-config
app.get("/:name/dragon-field-config", async (c) => {
  const { character } = c.get("auth")
  const name = c.req.param("name")

  if (character.nickname !== name) {
    return c.json({ error: "Personagem não corresponde ao token." }, 403)
  }

  const configRow = await db
    .select()
    .from(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, character.id),
      eq(macroConfigs.macroType, "DRAGON_FIELD"),
    ))
    .limit(1)

  return c.json({
    addrX: character.addrX ?? "",
    addrY: character.addrY ?? "",
    ...(configRow[0]?.config as object ?? {}),
  })
})

// PUT /characters/:name/dragon-field-config
// Usuário final: salva endereços de memória + coordenadas do spot final
app.put("/:name/dragon-field-config", async (c) => {
  const { license, character } = c.get("auth")
  const name = c.req.param("name")

  if (character.nickname !== name) {
    return c.json({ error: "Personagem não corresponde ao token." }, 403)
  }

  const body = await c.req.json<{
    addrX: string
    addrY: string
    destX: number
    destY: number
  }>()

  const hexPattern = /^(0x)?[0-9a-fA-F]+$/
  if (!hexPattern.test(body.addrX) || !hexPattern.test(body.addrY)) {
    return c.json({ error: "Endereço inválido. Cole o valor hexadecimal do Cheat Engine." }, 400)
  }

  const normalize = (addr: string) => addr.startsWith("0x") || addr.startsWith("0X")
    ? addr
    : `0x${addr}`

  await db
    .update(characters)
    .set({ addrX: normalize(body.addrX), addrY: normalize(body.addrY) })
    .where(and(
      eq(characters.nickname, name),
      eq(characters.licenseId, license.id),
      eq(characters.active, true),
    ))

  await upsertMacroConfig(character.id, "DRAGON_FIELD", {
    destX: body.destX,
    destY: body.destY,
  })

  return c.json({ ok: true })
})

// GET /characters/:name/dragon-field-route
app.get("/:name/dragon-field-route", async (c) => {
  const { character } = c.get("auth")
  const name = c.req.param("name")

  if (character.nickname !== name) {
    return c.json({ error: "Personagem não corresponde ao token." }, 403)
  }

  const routeRow = await db
    .select()
    .from(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, character.id),
      eq(macroConfigs.macroType, "DRAGON_FIELD_ROUTE"),
    ))
    .limit(1)

  return c.json(routeRow[0]?.config ?? { waypoints: [] })
})

// PUT /characters/:name/dragon-field-route
// Admin: salva os waypoints de clique (pixel coords) da rota de retorno
app.put("/:name/dragon-field-route", async (c) => {
  const { character } = c.get("auth")
  const name = c.req.param("name")

  if (character.nickname !== name) {
    return c.json({ error: "Personagem não corresponde ao token." }, 403)
  }

  const body = await c.req.json<{
    directionalClicks:  Record<string, { x: number; y: number }>
    directionalActions: Record<string, object[]>
    waypoints:          object[]
    ligarMacro?:        object[]
    desligarMacro?:     object[]
    startupActions?:    object[]
  }>()

  await upsertMacroConfig(character.id, "DRAGON_FIELD_ROUTE", {
    directionalClicks:  body.directionalClicks,
    directionalActions: body.directionalActions ?? {},
    waypoints:          body.waypoints ?? [],
    ligarMacro:         body.ligarMacro     ?? [],
    desligarMacro:      body.desligarMacro  ?? [],
    startupActions:     body.startupActions ?? [],
  })

  return c.json({ ok: true })
})

async function upsertMacroConfig(
  characterId: string,
  macroType:   string,
  config:      Record<string, unknown>,
): Promise<void> {
  const existing = await db
    .select()
    .from(macroConfigs)
    .where(and(
      eq(macroConfigs.characterId, characterId),
      eq(macroConfigs.macroType, macroType),
    ))
    .limit(1)

  if (existing.length > 0) {
    await db
      .update(macroConfigs)
      .set({ config, updatedAt: new Date() })
      .where(eq(macroConfigs.id, existing[0].id))
  } else {
    await db.insert(macroConfigs).values({ characterId, macroType, config })
  }
}

export default app
