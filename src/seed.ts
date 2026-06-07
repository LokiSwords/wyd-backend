import "dotenv/config"
import { db } from "./db"
import { licenses, characters, macroConfigs } from "./db/schema"
import { DRAGON_FIELD_CONFIG, DRAGON_FIELD_ROUTE_CONFIG } from "./seed-data"

async function seed(): Promise<void> {
  console.log("Seeding banco de dados...")

  const [license] = await db
    .insert(licenses)
    .values({
      token:         "dev-token-123",
      maxCharacters: 3,
      active:        true,
    })
    .onConflictDoNothing()
    .returning()

  if (!license) {
    console.log("Licença dev-token-123 já existe, pulando.")
    process.exit(0)
  }

  const [character] = await db.insert(characters).values({
    licenseId: license.id,
    nickname:  "TestChar",
    active:    true,
  }).returning()

  await db.insert(macroConfigs).values([
    { characterId: character.id, macroType: "DRAGON_FIELD",       config: DRAGON_FIELD_CONFIG },
    { characterId: character.id, macroType: "DRAGON_FIELD_ROUTE", config: DRAGON_FIELD_ROUTE_CONFIG },
  ])

  console.log("Seed concluído.")
  console.log("  Token:      dev-token-123")
  console.log("  Personagem: TestChar")
  console.log("  Macros:     DRAGON_FIELD + DRAGON_FIELD_ROUTE (rota e direcionais de exemplo)")
  process.exit(0)
}

seed().catch((err) => {
  console.error(err)
  process.exit(1)
})
